// One record per session: what was streamed, on which connection, how much, and how it ended. No audio is kept anywhere.
// The caller's number and name from "open" are personal data and are not recorded.

import type { MediaParameter, OpenParameters } from './audiohook/protocol';
import type { Connection } from './connections';
import type { TranscriptionSummary } from './transcribe/call';
import type { RequestIds } from './verify';

export type CloseReason = 'end' | 'error' | 'disconnect' | 'reconnect' | 'dropped' | 'refused';

export type SessionRecord = {
    kind: 'audiohook-session';
    sessionId: string;
    correlationId: string;
    genesysOrganizationId: string;
    connectionId: string | null;
    connectionName: string | null;
    conversationId: string | null;
    participantId: string | null;
    media: { format: string; rate: number; channels: string[] } | null;
    languages: string[];
    startedAt: string;
    openedAt: string | null;
    endedAt: string | null;
    audioSeconds: number;
    skippedSeconds: number;
    pauses: number;
    closeReason: CloseReason | null;
    refusedBecause: string | null;
    genesysErrors: { code: number; message: string }[];
    // Counts and problems only: the words themselves are never in the record
    transcription: TranscriptionSummary;
};

// "PT12.48S" -> 12.48. The protocol only uses seconds; anything else counts as 0.
export const durationSeconds = (value: string | undefined): number => {
    const match = /^PT(\d+(?:\.\d+)?)S$/.exec(value ?? '');
    return match ? Number(match[1]) : 0;
};

// The summary of a session that was not transcribed
export const transcriptionOff = (): TranscriptionSummary => ({
    status: 'off',
    speakers: [],
    languages: [],
    turns: 0,
    lines: 0,
    lostTurns: 0,
    problems: [],
});

const round = (n: number): number => Math.round(n * 1000) / 1000;

export class SessionRecorder {
    readonly record: SessionRecord;
    private samples = 0;
    private rate = 8000;

    constructor(
        ids: RequestIds,
        connection: Connection | null,
        private readonly now: () => Date = () => new Date(),
    ) {
        this.record = {
            kind: 'audiohook-session',
            sessionId: ids.sessionId,
            correlationId: ids.correlationId,
            genesysOrganizationId: ids.organizationId,
            connectionId: connection?.id ?? null,
            connectionName: connection?.name ?? null,
            conversationId: null,
            participantId: null,
            media: null,
            languages: [],
            startedAt: now().toISOString(),
            openedAt: null,
            endedAt: null,
            audioSeconds: 0,
            skippedSeconds: 0,
            pauses: 0,
            closeReason: null,
            refusedBecause: null,
            genesysErrors: [],
            transcription: transcriptionOff(),
        };
    }

    opened(open: OpenParameters, media: MediaParameter | null): void {
        this.record.conversationId = open.conversationId;
        this.record.participantId = open.participant.id;
        if (open.language) this.record.languages.push(open.language);
        if (media) {
            this.record.media = { format: media.format, rate: media.rate, channels: [...media.channels] };
            this.rate = media.rate;
        }
        this.record.openedAt = this.now().toISOString();
    }

    audio(sampleCount: number): void {
        this.samples += sampleCount;
    }

    paused(): void {
        this.record.pauses += 1;
    }

    skipped(discarded: string): void {
        this.record.skippedSeconds = round(this.record.skippedSeconds + durationSeconds(discarded));
    }

    language(language: string): void {
        this.record.languages.push(language);
    }

    genesysError(code: number, message: string): void {
        this.record.genesysErrors.push({ code, message });
    }

    transcribed(summary: TranscriptionSummary): void {
        this.record.transcription = summary;
    }

    refused(reason: string): void {
        this.record.refusedBecause = reason;
        this.record.closeReason = 'refused';
    }

    closing(reason: CloseReason): void {
        if (!this.record.closeReason) this.record.closeReason = reason;
    }

    finish(): SessionRecord {
        if (!this.record.closeReason) this.record.closeReason = 'dropped';
        this.record.audioSeconds = round(this.samples / this.rate);
        this.record.endedAt = this.now().toISOString();
        return this.record;
    }
}
