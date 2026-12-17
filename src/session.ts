// Wires one Genesys session: waits for the signature check, checks "open" against the signed request, chooses the
// media, transcribes the call when transcription is on, and keeps the session record. The protocol itself (sequence
// numbers, opened, pong, updated, closed) is run by Genesys's server session in src/audiohook/server.
//
// On "open" the server session calls, in order: authenticators, media selectors, open handlers, then sends "opened".

import type { ServerSession } from './audiohook/server';
import type { Connection } from './connections';
import { chooseMedia } from './media';
import { SessionRecorder, type SessionRecord } from './record';
import { CallTranscriber, type TranscriptionSettings, type TranscriptionSummary, type TranscriptSink } from './transcribe/call';
import type { StreamLog } from './transcribe/openai';
import type { RequestIds, VerifyOutcome } from './verify';

export type TranscriptionDeps = {
    settings: TranscriptionSettings;
    sink: TranscriptSink;
    // Injectable for tests: quicker reconnects
    retryDelaysMs?: readonly number[];
};

export type SessionDeps = {
    emit: (record: SessionRecord) => void;
    // Null or absent: calls are not transcribed
    transcription?: TranscriptionDeps | null;
    log: StreamLog;
};

const hasAllIds = (ids: Partial<RequestIds>): ids is RequestIds => !!(ids.sessionId && ids.correlationId && ids.organizationId);

// Resolves once the session has ended and its record is emitted (after the last transcript words, if any)
export const attachSession = (session: ServerSession, verification: Promise<VerifyOutcome>, deps: SessionDeps): Promise<void> => {
    let recorded: () => void = () => {};
    const done = new Promise<void>((resolve) => {
        recorded = resolve;
    });

    // Set once the signature has passed
    let connection: Connection | null = null;
    let recorder: SessionRecorder | null = null;
    // Set once the session opens with transcription on
    let transcriber: CallTranscriber | null = null;
    let transcribed: Promise<TranscriptionSummary> | null = null;

    session.addAuthenticator(async (_s, open) => {
        // 1. The signature, checked since the upgrade, must have passed
        const outcome = await verification;
        if (!outcome.ok) return 'unauthorized';
        connection = outcome.connection;
        recorder = new SessionRecorder(outcome.ids, connection);

        // 2. "open" must come from the organization that signed the request
        if (open.organizationId.toLowerCase() !== outcome.ids.organizationId) {
            recorder.refused('organizationId in open does not match the request header');
            return 'unauthorized';
        }
        return true;
    });

    // 3. Media: the format this connection listens to, first
    session.addMediaSelector((_s, offered) => (connection ? chooseMedia(offered, connection.speakers) : offered));

    session.addOpenHandler(({ openParams, selectedMedia }) => {
        recorder?.opened(openParams, selectedMedia);
        const t = deps.transcription;
        if (t && connection && selectedMedia) {
            transcriber = new CallTranscriber({
                ids: { sessionId: session.id, conversationId: openParams.conversationId },
                media: selectedMedia,
                speakers: connection.speakers,
                callLanguage: openParams.language ?? null,
                settings: t.settings,
                sink: t.sink,
                log: deps.log,
                retryDelaysMs: t.retryDelaysMs,
            });
        }
    });

    session.on('audio', (frame) => {
        recorder?.audio(frame.sampleCount);
        transcriber?.audio(frame);
    });
    session.on('paused', () => {
        recorder?.paused();
        transcriber?.paused();
    });
    session.on('resumed', (p) => {
        recorder?.skipped(p.discarded);
        transcriber?.skipped('resumed', p.start, p.discarded);
    });
    session.on('discarded', (p) => {
        recorder?.skipped(p.discarded);
        transcriber?.skipped('discarded', p.start, p.discarded);
    });
    session.on('update', (p) => recorder?.language(p.language));
    session.on('error', (e) => recorder?.genesysError(e.code, e.message));

    session.addCloseHandler((_s, closeParams) => {
        // No close parameters: the connection was cut without Genesys's "close" message
        recorder?.closing(closeParams?.reason ?? 'dropped');
        // Start collecting the last words now, without holding up "closed"
        transcribed = transcriber?.finish() ?? null;
    });

    // Runs however the session ends, including a dropped connection
    session.addFiniHandler(() => finish().finally(recorded));

    const finish = async (): Promise<void> => {
        if (recorder) {
            const summary = await (transcribed ?? transcriber?.finish());
            if (summary) recorder.transcribed(summary);
            deps.emit(recorder.finish());
            return;
        }
        // The signature check failed (or "open" never came): record what is known
        const outcome = await verification;
        if (!hasAllIds(outcome.ids)) return;
        const early = new SessionRecorder(outcome.ids, outcome.ok ? outcome.connection : null);
        if (outcome.ok) early.closing('dropped');
        else early.refused(`${outcome.code}: ${outcome.reason}`);
        deps.emit(early.finish());
    };

    return done;
};
