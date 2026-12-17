// One OpenAI realtime transcription session for one speaker of one call.
//
// The wire format follows OpenAI's realtime transcription guide (read 2026-12-15):
//   - connect to wss://api.openai.com/v1/realtime?intent=transcription with "Authorization: Bearer <key>"
//   - wait for session.created, send session.update (type "transcription", 24 kHz PCM, the model, turn_detection
//     null), wait for session.updated
//   - send input_audio_buffer.append (base64 PCM) for each turn, then input_audio_buffer.commit
//   - input_audio_buffer.committed gives the turn's item_id; ...transcription.delta carries words as they form and
//     ...transcription.completed the final text. Completions of different turns may arrive in any order, so they are
//     matched by item_id. Commits are acknowledged in the order they were sent.
//
// If the connection drops, it reconnects with a growing delay. Turns that were in flight are reported as lost. A
// refused key or rejected settings stop the stream for the rest of the call. Nothing here can affect the Genesys call.
// Transcript text is passed to `onEvent` only: it is never logged.

import { WebSocket } from 'ws';
import { OPENAI_RATE, pcmBase64 } from './audio';

export type OpenAISettings = {
    url: string;
    apiKey: string;
    model: string;
};

export type LostReason = 'openai-error' | 'connection-lost' | 'not-finished-in-time' | 'transcription-stopped';

export type StreamEvent =
    | { kind: 'partial'; lineId: string; at: number; text: string }
    | { kind: 'final'; lineId: string; at: number; text: string }
    | { kind: 'lost'; lineId: string; at: number; reason: LostReason };

export type StreamLog = {
    info(obj: object, msg: string): void;
    warn(obj: object, msg: string): void;
    error(obj: object, msg: string): void;
};

export type StreamSummary = {
    // Turns sent to OpenAI for transcription
    turns: number;
    // Turns that came back with words
    lines: number;
    lostTurns: number;
    // Why the stream stopped early, if it did
    problem: string | null;
};

export type StreamOptions = {
    settings: OpenAISettings;
    languages: readonly string[];
    // Prefix of line ids, for example "customer"
    linePrefix: string;
    onEvent: (event: StreamEvent) => void;
    log: StreamLog;
    // Waits between reconnect attempts; the stream stops after the last one fails
    retryDelaysMs?: readonly number[];
    setupTimeoutMs?: number;
};

type Turn = { lineId: string; at: number; samples: number; itemId: string | null; text: string; dropped: boolean };

// 200 ms of audio per append message, as in OpenAI's samples
const APPEND_SAMPLES = OPENAI_RATE / 5;
// OpenAI refuses to commit less than 100 ms of audio
const MIN_COMMIT_SAMPLES = OPENAI_RATE / 10;
// Audio held while (re)connecting before the turn is given up: 30 seconds
const MAX_QUEUED_SAMPLES = OPENAI_RATE * 30;
const DEFAULT_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000];

type ServerEvent = {
    type?: unknown;
    item_id?: unknown;
    delta?: unknown;
    transcript?: unknown;
    error?: { type?: unknown; code?: unknown; message?: unknown; param?: unknown; event_id?: unknown } | null;
};

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export class TranscriptionStream {
    private ws: WebSocket | null = null;
    private ready = false;
    private stopped = false;
    private finishing = false;
    private failures = 0;
    private retryTimer: NodeJS.Timeout | null = null;
    private setupTimer: NodeJS.Timeout | null = null;
    private refusedStatus = 0;

    private seq = 0;
    private current: Turn | null = null;
    private chunk: Int16Array[] = [];
    private chunkSamples = 0;
    // Messages waiting for the session to be ready, and how much audio they hold
    private outbox: string[] = [];
    private queuedSamples = 0;
    private readonly awaitingCommit: Turn[] = [];
    private readonly byItem = new Map<string, Turn>();
    private drained: (() => void) | null = null;

    readonly summary: StreamSummary = { turns: 0, lines: 0, lostTurns: 0, problem: null };

    constructor(private readonly opts: StreamOptions) {
        this.connect();
    }

    // A turn starts at call time `at` (seconds)
    turnStart(at: number): void {
        if (this.stopped || this.finishing) return;
        if (this.current) this.turnEnd();
        this.seq += 1;
        this.current = { lineId: `${this.opts.linePrefix}-${this.seq}`, at, samples: 0, itemId: null, text: '', dropped: false };
    }

    audio(samples: Int16Array): void {
        const turn = this.current;
        if (!turn || turn.dropped || this.stopped) return;
        turn.samples += samples.length;
        this.chunk.push(samples);
        this.chunkSamples += samples.length;
        if (this.chunkSamples >= APPEND_SAMPLES) this.flushChunk(turn);
    }

    turnEnd(): void {
        const turn = this.current;
        if (!turn) return;
        this.current = null;
        if (turn.dropped || this.stopped) {
            this.chunk = [];
            this.chunkSamples = 0;
            return;
        }
        if (turn.samples < MIN_COMMIT_SAMPLES) {
            // Too short to hold words: throw the audio away rather than commit it
            this.chunk = [];
            this.chunkSamples = 0;
            this.send({ type: 'input_audio_buffer.clear' });
            return;
        }
        this.flushChunk(turn);
        if (turn.dropped) return;
        this.summary.turns += 1;
        this.awaitingCommit.push(turn);
        this.send({ type: 'input_audio_buffer.commit', event_id: `commit_${turn.lineId}` });
    }

    // Ends the current turn, waits up to `timeoutMs` for the last words, then closes
    async finish(timeoutMs: number): Promise<StreamSummary> {
        this.turnEnd();
        this.finishing = true;
        if (!this.stopped && this.pending() > 0) {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, timeoutMs);
                this.drained = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
        }
        this.loseAll('not-finished-in-time');
        this.shutdown();
        return this.summary;
    }

    private pending(): number {
        return this.awaitingCommit.length + this.byItem.size;
    }

    private flushChunk(turn: Turn): void {
        if (this.chunkSamples === 0) return;
        const samples = new Int16Array(this.chunkSamples);
        let offset = 0;
        for (const part of this.chunk) {
            samples.set(part, offset);
            offset += part.length;
        }
        this.chunk = [];
        this.chunkSamples = 0;
        if (!this.ready && this.queuedSamples + samples.length > MAX_QUEUED_SAMPLES) {
            // Too long without a connection: give this turn up, and clear what was already queued of it so its audio
            // does not end up in the next turn's line
            this.send({ type: 'input_audio_buffer.clear' });
            this.drop(turn, 'connection-lost');
            return;
        }
        this.send({ type: 'input_audio_buffer.append', audio: pcmBase64(samples) }, samples.length);
    }

    private send(message: object, samples = 0): void {
        if (this.stopped) return;
        const text = JSON.stringify(message);
        if (this.ready && this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(text);
        } else {
            this.outbox.push(text);
            this.queuedSamples += samples;
        }
    }

    private connect(): void {
        if (this.stopped) return;
        this.ready = false;
        this.refusedStatus = 0;
        const ws = new WebSocket(this.opts.settings.url, {
            headers: { Authorization: `Bearer ${this.opts.settings.apiKey}` },
            handshakeTimeout: 10000,
        });
        this.ws = ws;
        this.setupTimer = setTimeout(() => ws.terminate(), this.opts.setupTimeoutMs ?? 15000);

        ws.on('unexpected-response', (_req, res) => {
            this.refusedStatus = res.statusCode ?? 0;
            ws.terminate();
        });
        ws.on('error', (err) => {
            this.opts.log.warn({ err: err.message }, 'transcription connection error');
        });
        ws.on('message', (data, isBinary) => {
            if (isBinary) return;
            let event: ServerEvent;
            try {
                event = JSON.parse(data.toString()) as ServerEvent;
            } catch {
                return;
            }
            this.onServerEvent(ws, event);
        });
        ws.on('close', () => {
            if (this.ws !== ws) return;
            this.ws = null;
            this.clearSetupTimer();
            this.onClosed();
        });
    }

    private onServerEvent(ws: WebSocket, event: ServerEvent): void {
        switch (event.type) {
            case 'session.created': {
                const transcription: Record<string, unknown> = { model: this.opts.settings.model };
                if (this.opts.languages.length) transcription['languages'] = [...this.opts.languages];
                ws.send(
                    JSON.stringify({
                        type: 'session.update',
                        session: {
                            type: 'transcription',
                            audio: {
                                input: {
                                    format: { type: 'audio/pcm', rate: OPENAI_RATE },
                                    transcription,
                                    turn_detection: null,
                                },
                            },
                        },
                    }),
                );
                return;
            }
            case 'session.updated': {
                if (this.ready) return;
                this.ready = true;
                this.failures = 0;
                this.clearSetupTimer();
                const queued = this.outbox;
                this.outbox = [];
                this.queuedSamples = 0;
                for (const text of queued) ws.send(text);
                return;
            }
            case 'input_audio_buffer.committed': {
                const turn = this.awaitingCommit.shift();
                const itemId = str(event.item_id);
                if (turn && itemId) {
                    turn.itemId = itemId;
                    this.byItem.set(itemId, turn);
                }
                return;
            }
            case 'conversation.item.input_audio_transcription.delta': {
                const turn = this.byItem.get(str(event.item_id));
                if (!turn) return;
                turn.text += str(event.delta);
                this.opts.onEvent({ kind: 'partial', lineId: turn.lineId, at: turn.at, text: turn.text });
                return;
            }
            case 'conversation.item.input_audio_transcription.completed': {
                const itemId = str(event.item_id);
                const turn = this.byItem.get(itemId);
                if (!turn) return;
                this.byItem.delete(itemId);
                const text = str(event.transcript).trim();
                if (text) this.summary.lines += 1;
                this.opts.onEvent({ kind: 'final', lineId: turn.lineId, at: turn.at, text });
                this.checkDrained();
                return;
            }
            case 'conversation.item.input_audio_transcription.failed': {
                const itemId = str(event.item_id);
                const turn = this.byItem.get(itemId);
                if (!turn) return;
                this.byItem.delete(itemId);
                this.opts.log.warn({ line: turn.lineId, code: str(event.error?.code) }, 'a turn could not be transcribed');
                this.lose(turn, 'openai-error');
                this.checkDrained();
                return;
            }
            case 'error':
                this.onError(event.error ?? {});
                return;
            default:
                return;
        }
    }

    private onError(error: NonNullable<ServerEvent['error']>): void {
        const details = { type: str(error.type), code: str(error.code), param: str(error.param), message: str(error.message) };
        if (!this.ready) {
            // The session settings were refused (for example the model or a language): retrying will not help
            this.opts.log.error(details, 'OpenAI refused the transcription session');
            this.stop(`OpenAI refused the session settings (${details.code || details.type || 'error'})`);
            return;
        }
        const eventId = str(error.event_id);
        const index = this.awaitingCommit.findIndex((t) => `commit_${t.lineId}` === eventId);
        if (index >= 0) {
            const [turn] = this.awaitingCommit.splice(index, 1);
            if (turn) this.lose(turn, 'openai-error');
            this.checkDrained();
        }
        this.opts.log.warn(details, 'OpenAI reported an error');
    }

    private onClosed(): void {
        this.ready = false;
        // Whatever OpenAI held is gone with the connection
        this.loseAll('connection-lost');
        if (this.current && this.current.samples > 0) this.drop(this.current, 'connection-lost');
        this.outbox = this.outbox.filter((t) => !t.includes('"input_audio_buffer.append"') && !t.includes('"input_audio_buffer.commit"'));
        this.queuedSamples = 0;
        this.checkDrained();
        if (this.stopped || this.finishing) {
            this.stopped = true;
            return;
        }

        const status = this.refusedStatus;
        if (status === 401 || status === 403) {
            this.opts.log.error({ status }, 'OpenAI refused the API key');
            this.stop(`OpenAI refused the API key (HTTP ${status})`);
            return;
        }
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
            this.opts.log.error({ status }, 'OpenAI refused the connection');
            this.stop(`OpenAI refused the connection (HTTP ${status})`);
            return;
        }
        const delays = this.opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
        const delay = delays[this.failures];
        if (delay === undefined) {
            this.opts.log.error({ attempts: this.failures + 1 }, 'OpenAI could not be reached; transcription stopped for this call');
            this.stop('OpenAI could not be reached');
            return;
        }
        this.failures += 1;
        this.opts.log.warn({ status: status || undefined, retryInMs: delay }, 'transcription connection lost; reconnecting');
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.connect();
        }, delay);
    }

    private drop(turn: Turn, reason: LostReason): void {
        turn.dropped = true;
        this.chunk = [];
        this.chunkSamples = 0;
        this.lose(turn, reason);
    }

    private lose(turn: Turn, reason: LostReason): void {
        this.summary.lostTurns += 1;
        this.opts.onEvent({ kind: 'lost', lineId: turn.lineId, at: turn.at, reason });
    }

    private loseAll(reason: LostReason): void {
        for (const turn of this.awaitingCommit.splice(0)) this.lose(turn, reason);
        for (const turn of this.byItem.values()) this.lose(turn, reason);
        this.byItem.clear();
    }

    private checkDrained(): void {
        if (this.pending() === 0 && this.drained) {
            const done = this.drained;
            this.drained = null;
            done();
        }
    }

    // Stops for the rest of the call
    private stop(problem: string): void {
        if (!this.summary.problem) this.summary.problem = problem;
        this.loseAll('transcription-stopped');
        if (this.current) this.drop(this.current, 'transcription-stopped');
        this.checkDrained();
        this.shutdown();
    }

    private shutdown(): void {
        this.stopped = true;
        this.outbox = [];
        this.clearSetupTimer();
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        const ws = this.ws;
        if (!ws) return;
        if (ws.readyState === WebSocket.OPEN) ws.close(1000);
        else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
    }

    private clearSetupTimer(): void {
        if (this.setupTimer) clearTimeout(this.setupTimer);
        this.setupTimer = null;
    }
}
