// What the agent's page shows, per call: the transcript as it forms, pauses and gaps, and the notes once the call
// ends. Kept in this process's memory only, for CALL_RETENTION_MINUTES after the call ends, then forgotten.
//
// A call is a Genesys conversation. It can have more than one AudioHook session (each has its own line ids, so lines
// are keyed by session). Each session counts time from its own start, so its times are moved onto the call's timeline:
// seconds since the call's first session started. The call is live while any of its sessions is open; when the last
// one ends, the notes are written. Pages subscribe by conversation id, before or after the call starts, and get every change as an update.
//
// Note: with more than one gateway instance, a page must reach the instance that has the call (single instance or
// sticky routing) until the store is shared.

import type { Notes, TranscriptLine } from './notes';
import type { Speaker, TranscriptEvent } from './transcribe/call';

export type CallLine = TranscriptLine & { final: boolean };

export type CallMark =
    | { kind: 'paused'; at: number }
    | { kind: 'resumed'; at: number; skippedSeconds: number }
    | { kind: 'gap'; at: number; seconds: number }
    // A turn whose words could not be had
    | { kind: 'lost'; at: number; speaker: Speaker };

export type NotesState =
    // The call is still live
    | { status: 'waiting' }
    | { status: 'writing' }
    | { status: 'ready'; notes: Notes }
    | { status: 'failed'; problem: string }
    // Nothing was said that could be transcribed
    | { status: 'none' }
    // This gateway writes no notes (no notes engine set up)
    | { status: 'off' };

export type CallView = {
    conversationId: string;
    status: 'live' | 'ended';
    speakers: Speaker[];
    // When the call started (epoch ms, this server's clock), for the page's live clock
    startedAtMs: number;
    // Call time of the latest event, and whether the stream is paused now
    at: number;
    paused: boolean;
    lines: CallLine[];
    marks: CallMark[];
    notes: NotesState;
};

export type CallUpdate =
    | { type: 'line'; line: CallLine }
    | { type: 'unline'; id: string }
    | { type: 'mark'; mark: CallMark }
    | { type: 'state'; status: CallView['status']; at: number; paused: boolean; speakers: Speaker[] }
    | { type: 'notes'; notes: NotesState };

export type Listener = (update: CallUpdate) => void;

export type CallStoreOptions = {
    // Writes the notes; absent when notes are off
    writeNotes?: (lines: TranscriptLine[]) => Promise<Notes>;
    retentionMs: number;
    log: { warn(obj: object, msg: string): void; error(obj: object, msg: string): void };
};

type Call = {
    view: CallView;
    lines: Map<string, CallLine>;
    openSessions: Set<string>;
    pausedSessions: Set<string>;
    // Seconds from the call's start to each session's start
    offsets: Map<string, number>;
    // Bumped whenever the notes are started or the call starts again, so a late answer for older notes is dropped
    notesRun: number;
    forget: NodeJS.Timeout | null;
};

const byTime = (a: { at: number }, b: { at: number }) => a.at - b.at;

export class CallStore {
    private readonly calls = new Map<string, Call>();
    private readonly listeners = new Map<string, Set<Listener>>();

    constructor(private readonly opts: CallStoreOptions) {}

    get size(): number {
        return this.calls.size;
    }

    // The transcript sink: every event of every call comes through here
    readonly add = (event: TranscriptEvent): void => {
        const call = this.callFor(event.conversationId.toLowerCase());
        const v = call.view;
        const key = (lineId: string) => `${event.sessionId}/${lineId}`;
        if (event.kind === 'started' && !call.offsets.has(event.sessionId)) {
            call.offsets.set(event.sessionId, Math.round(Date.now() - v.startedAtMs) / 1000);
        }
        const offset = call.offsets.get(event.sessionId) ?? 0;
        const at = Math.round((event.at + offset) * 1000) / 1000;
        switch (event.kind) {
            case 'started':
                if (call.forget) clearTimeout(call.forget);
                call.forget = null;
                call.notesRun += 1;
                call.openSessions.add(event.sessionId);
                v.status = 'live';
                v.notes = { status: 'waiting' };
                v.speakers = [...new Set([...v.speakers, ...event.speakers])];
                this.state(call);
                this.send(v.conversationId, { type: 'notes', notes: v.notes });
                return;
            case 'line': {
                const id = key(event.lineId);
                if (event.final && !event.text) {
                    if (call.lines.delete(id)) this.send(v.conversationId, { type: 'unline', id });
                    return;
                }
                const line: CallLine = { id, speaker: event.speaker, at, text: event.text, final: event.final };
                call.lines.set(id, line);
                this.send(v.conversationId, { type: 'line', line });
                return;
            }
            case 'lost': {
                const id = key(event.lineId);
                if (call.lines.delete(id)) this.send(v.conversationId, { type: 'unline', id });
                this.mark(call, { kind: 'lost', at, speaker: event.speaker });
                return;
            }
            // Paused while any session is paused
            case 'paused':
                call.pausedSessions.add(event.sessionId);
                v.paused = true;
                v.at = Math.max(v.at, at);
                this.mark(call, { kind: 'paused', at });
                this.state(call);
                return;
            case 'resumed':
                call.pausedSessions.delete(event.sessionId);
                v.paused = call.pausedSessions.size > 0;
                v.at = Math.max(v.at, at + event.skippedSeconds);
                this.mark(call, { kind: 'resumed', at, skippedSeconds: event.skippedSeconds });
                this.state(call);
                return;
            case 'gap':
                v.at = Math.max(v.at, at + event.seconds);
                this.mark(call, { kind: 'gap', at, seconds: event.seconds });
                return;
            case 'ended':
                v.at = Math.max(v.at, at);
                call.openSessions.delete(event.sessionId);
                if (call.pausedSessions.delete(event.sessionId)) {
                    v.paused = call.pausedSessions.size > 0;
                    this.state(call);
                }
                if (call.openSessions.size > 0) return;
                v.status = 'ended';
                v.paused = false;
                this.state(call);
                this.startNotes(call);
                call.forget = setTimeout(() => this.calls.delete(v.conversationId), this.opts.retentionMs);
                call.forget.unref();
                return;
        }
    };

    // The call as it is now, or null if this process has nothing for it
    view(conversationId: string): CallView | null {
        const call = this.calls.get(conversationId);
        if (!call) return null;
        return { ...call.view, lines: [...call.lines.values()].sort(byTime), marks: [...call.view.marks] };
    }

    subscribe(conversationId: string, listener: Listener): () => void {
        let set = this.listeners.get(conversationId);
        if (!set) this.listeners.set(conversationId, (set = new Set()));
        set.add(listener);
        return () => {
            set.delete(listener);
            if (set.size === 0 && this.listeners.get(conversationId) === set) this.listeners.delete(conversationId);
        };
    }

    // Writes the notes again after a failure. False when there is nothing to retry.
    retryNotes(conversationId: string): boolean {
        const call = this.calls.get(conversationId);
        if (!call || call.view.notes.status !== 'failed') return false;
        this.startNotes(call);
        return true;
    }

    private callFor(conversationId: string): Call {
        let call = this.calls.get(conversationId);
        if (!call) {
            call = {
                view: {
                    conversationId,
                    status: 'live',
                    speakers: [],
                    startedAtMs: Date.now(),
                    at: 0,
                    paused: false,
                    lines: [],
                    marks: [],
                    notes: { status: 'waiting' },
                },
                lines: new Map(),
                openSessions: new Set(),
                pausedSessions: new Set(),
                offsets: new Map(),
                notesRun: 0,
                forget: null,
            };
            this.calls.set(conversationId, call);
        }
        return call;
    }

    private startNotes(call: Call): void {
        const v = call.view;
        const lines = [...call.lines.values()].filter((l) => l.final && l.text).sort(byTime);
        const write = this.opts.writeNotes;
        if (!write) {
            this.setNotes(call, { status: 'off' });
            return;
        }
        if (!lines.length) {
            this.setNotes(call, { status: 'none' });
            return;
        }
        this.setNotes(call, { status: 'writing' });
        const run = ++call.notesRun;
        write(lines.map(({ id, speaker, at, text }) => ({ id, speaker, at, text })))
            .then((notes) => {
                if (run === call.notesRun) this.setNotes(call, { status: 'ready', notes });
            })
            .catch((err: unknown) => {
                if (run !== call.notesRun) return;
                const message = err instanceof Error ? err.message : 'The notes could not be written';
                const detail = err && typeof err === 'object' && 'detail' in err ? String((err as { detail: unknown }).detail) : undefined;
                this.opts.log.warn({ conversationId: v.conversationId, problem: message, detail }, 'notes could not be written');
                this.setNotes(call, { status: 'failed', problem: message });
            });
    }

    private setNotes(call: Call, notes: NotesState): void {
        // A call that started again (a new session) while notes were being written keeps waiting
        if (call.view.status === 'live' && notes.status !== 'waiting') return;
        call.view.notes = notes;
        this.send(call.view.conversationId, { type: 'notes', notes });
    }

    private mark(call: Call, mark: CallMark): void {
        call.view.marks.push(mark);
        this.send(call.view.conversationId, { type: 'mark', mark });
    }

    private state(call: Call): void {
        const v = call.view;
        this.send(v.conversationId, { type: 'state', status: v.status, at: v.at, paused: v.paused, speakers: v.speakers });
    }

    private send(conversationId: string, update: CallUpdate): void {
        for (const listener of this.listeners.get(conversationId) ?? []) {
            try {
                listener(update);
            } catch (err) {
                this.opts.log.error({ err: err instanceof Error ? err.message : String(err) }, 'a page listener failed');
            }
        }
    }
}
