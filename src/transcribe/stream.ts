// Transcribes one speaker of one call with a streaming speech-to-text service: the call audio goes over one WebSocket
// as it arrives, and the service sends each sentence back when it is finished. Used instead of OpenAI when
// STT_STREAM_URL is set.
//
// The wire format follows the IntelliCall STT service's Developers page (read 2026-12-17) and was checked against it:
//   - connect to wss://<host>/stt/api/v1/streams/audio (no credentials)
//   - first a JSON text message: { callId, audioFormat: 'l16', sampleRate, language, model, transcripts: true }
//   - then the audio: 16-bit little-endian PCM in binary messages, at the speed it is spoken
//   - answers: { accepted: true, sessionId, model, provider } or { accepted: false, error }, then
//     { type: 'transcript', text, final, startUtc, endUtc, ... } per sentence
//   - at the end send { type: 'end' }; the service sends the last sentences, { type: 'completed' }, then closes
//
// Sentence times: startUtc is the service's clock when the session started plus the sentence's position in the audio
// received (checked: it follows the audio sent, not the time it arrived). The stream notes its own clock when it sent
// the first audio, and where each stretch of audio sits in the call, to turn that position back into call time. This
// assumes the gateway's and the service's clocks agree (both kept by NTP); if they do not, times shift by the
// difference, the same for both speakers, so the order of lines is kept.
//
// If the connection drops, it reconnects with a growing delay; the audio meanwhile is not transcribed and is reported
// as lost. A refused session stops the stream for the rest of the call. Nothing here can affect the Genesys call.
// Transcript text is passed to `onEvent` only: it is never logged.

import { randomUUID } from 'crypto';
import { WebSocket } from 'ws';
import type { StreamEvent, StreamLog, StreamSummary } from './openai';

export type SttStreamSettings = {
    url: string;
    // The service's model id; null: its default
    model: string | null;
};

export type SttStreamOptions = {
    settings: SttStreamSettings;
    languages: readonly string[];
    // Sample rate of the call audio (Genesys: 8000)
    rate: number;
    // Prefix of line ids, for example "customer"
    linePrefix: string;
    onEvent: (event: StreamEvent) => void;
    log: StreamLog;
    // Waits between reconnect attempts; the stream stops after the last one fails
    retryDelaysMs?: readonly number[];
    // Longest wait for the connection and the service's answer to the first message
    setupTimeoutMs?: number;
};

const DEFAULT_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000];
const SETUP_TIMEOUT_MS = 10_000;
// Audio held while (re)connecting: 15 seconds; older audio is dropped
const MAX_QUEUED_SECONDS = 15;

// Where a stretch of sent audio sits: `pos` seconds into this connection's audio is call time `at`
type Anchor = { pos: number; at: number };

type Message = {
    accepted?: unknown;
    error?: unknown;
    type?: unknown;
    text?: unknown;
    final?: unknown;
    startUtc?: unknown;
    state?: unknown;
    failureReason?: unknown;
};

export class SttStream {
    private ws: WebSocket | null = null;
    private open = false;
    private stopped = false;
    private ending = false;
    private attempt = 0;
    private seq = 0;
    private drops = 0;
    // Audio waiting for the connection, with the call time of its first sample
    private queue: { pcm: Buffer; at: number }[] = [];
    private queuedSeconds = 0;
    // Queued audio was dropped while this (re)connection waited
    private overflowed = false;
    // This connection: seconds of audio sent, our clock when the first was sent, and where its stretches sit
    private sent = 0;
    private firstSentAt: number | null = null;
    private anchors: Anchor[] = [];
    // Call time just after the last audio given
    private clock = 0;
    private retryTimer: NodeJS.Timeout | null = null;
    private completed: (() => void) | null = null;

    readonly summary: StreamSummary = { turns: 0, lines: 0, lostTurns: 0, problem: null };

    constructor(private readonly opts: SttStreamOptions) {
        this.connect();
    }

    // Audio of this speaker starting at call time `at` (seconds)
    audio(samples: Int16Array, at: number): void {
        if (this.stopped || this.ending || samples.length === 0) return;
        // A copy: the frame's buffer is not ours, and ws may hold it until it is written
        const pcm = Buffer.from(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
        this.clock = at + samples.length / this.opts.rate;
        if (this.open) {
            this.send(pcm, at);
            return;
        }
        this.queue.push({ pcm, at });
        this.queuedSeconds += samples.length / this.opts.rate;
        while (this.queuedSeconds > MAX_QUEUED_SECONDS && this.queue.length) {
            const old = this.queue.shift();
            if (old) this.queuedSeconds -= old.pcm.length / 2 / this.opts.rate;
            if (!this.overflowed) this.lose('connection-lost');
            this.overflowed = true;
        }
    }

    // Tells the service the audio is over, waits up to `timeoutMs` for its last sentences, then closes
    async finish(timeoutMs: number): Promise<StreamSummary> {
        if (this.ending || this.stopped) return this.summary;
        this.ending = true;
        if (this.retryTimer) clearTimeout(this.retryTimer);
        const ws = this.ws;
        if (ws && this.open) {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(() => {
                    this.opts.log.warn({ timeoutMs }, 'speech-to-text did not finish in time');
                    resolve();
                }, timeoutMs);
                this.completed = () => {
                    clearTimeout(timer);
                    resolve();
                };
                ws.send(JSON.stringify({ type: 'end' }));
            });
        } else if (this.queue.length) {
            // Never connected, or still reconnecting: that audio was not transcribed
            this.lose('not-finished-in-time');
        }
        this.stop();
        return this.summary;
    }

    private connect(): void {
        const ws = new WebSocket(this.opts.settings.url, { handshakeTimeout: this.opts.setupTimeoutMs ?? SETUP_TIMEOUT_MS });
        this.ws = ws;
        this.open = false;
        this.sent = 0;
        this.firstSentAt = null;
        this.anchors = [];
        let accepted = false;
        const setup = setTimeout(() => {
            if (!accepted) ws.terminate();
        }, this.opts.setupTimeoutMs ?? SETUP_TIMEOUT_MS);

        ws.on('open', () => {
            const language = this.opts.languages[0];
            ws.send(
                JSON.stringify({
                    callId: `weave-${randomUUID()}`,
                    audioFormat: 'l16',
                    sampleRate: this.opts.rate,
                    ...(language ? { language } : {}),
                    ...(this.opts.settings.model ? { model: this.opts.settings.model } : {}),
                    transcripts: true,
                }),
            );
            this.open = true;
            for (const { pcm, at } of this.queue) this.send(pcm, at);
            this.queue = [];
            this.queuedSeconds = 0;
            this.overflowed = false;
        });

        ws.on('message', (raw, isBinary) => {
            if (isBinary) return;
            let m: Message;
            try {
                m = JSON.parse(raw.toString()) as Message;
            } catch {
                return;
            }
            if (m.accepted === true) {
                accepted = true;
                clearTimeout(setup);
                this.attempt = 0;
                return;
            }
            if (m.accepted === false) {
                // The service's own reason (for example a model it cannot run): never call content
                const reason = typeof m.error === 'string' ? m.error : 'refused';
                this.opts.log.error({ reason }, 'speech-to-text refused the stream');
                this.summary.problem = `speech-to-text refused the stream: ${reason}`;
                this.stop();
                return;
            }
            if (m.type === 'transcript') this.sentence(m);
            else if (m.type === 'completed') {
                if (m.state !== 'Completed') {
                    this.opts.log.warn(
                        { state: m.state, reason: typeof m.failureReason === 'string' ? m.failureReason : undefined },
                        'speech-to-text ended with a problem',
                    );
                }
                this.completed?.();
            }
        });

        ws.on('error', (err) => this.opts.log.warn({ error: err.message }, 'speech-to-text connection error'));
        ws.on('close', () => {
            clearTimeout(setup);
            if (this.ws !== ws) return;
            this.open = false;
            if (this.ending) {
                this.completed?.();
                return;
            }
            if (this.stopped) return;
            this.retry();
        });
    }

    private send(pcm: Buffer, at: number): void {
        const ws = this.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        if (this.firstSentAt === null) this.firstSentAt = Date.now();
        const last = this.anchors.at(-1);
        // A new stretch after a pause or a gap: the call time does not follow on from the audio before it
        if (!last || Math.abs(last.at + (this.sent - last.pos) - at) > 0.001) this.anchors.push({ pos: this.sent, at });
        ws.send(pcm);
        this.sent += pcm.length / 2 / this.opts.rate;
    }

    private sentence(m: Message): void {
        // Whole sentences only; the service has not been seen to send partial ones
        if (m.final === false) return;
        const text = typeof m.text === 'string' ? m.text.trim() : '';
        if (!text) return;
        this.summary.turns += 1;
        this.summary.lines += 1;
        this.seq += 1;
        this.opts.onEvent({ kind: 'final', lineId: `${this.opts.linePrefix}-${this.seq}`, at: this.callTime(m.startUtc), text });
    }

    // The call time of a position the service gives as a time on its clock
    private callTime(startUtc: unknown): number {
        const ms = typeof startUtc === 'string' ? Date.parse(startUtc) : NaN;
        if (this.firstSentAt === null || Number.isNaN(ms)) return this.clock;
        const pos = Math.min(Math.max((ms - this.firstSentAt) / 1000, 0), this.sent);
        let anchor = this.anchors[0] ?? { pos: 0, at: this.clock };
        for (const a of this.anchors) if (a.pos <= pos) anchor = a;
        return Math.min(anchor.at + (pos - anchor.pos), this.clock);
    }

    private retry(): void {
        const delays = this.opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
        const delay = delays[this.attempt];
        // Audio sent on the dropped connection may hold sentences that will not come back; queued audio waits
        if (this.sent > 0) this.lose('connection-lost');
        if (delay === undefined) {
            this.opts.log.error({ attempts: this.attempt }, 'speech-to-text connection lost; giving up for this call');
            this.summary.problem = 'speech-to-text connection lost';
            this.stop();
            return;
        }
        this.attempt += 1;
        this.opts.log.warn({ attempt: this.attempt, delayMs: delay }, 'speech-to-text connection lost; reconnecting');
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (!this.stopped && !this.ending) this.connect();
        }, delay);
    }

    private lose(reason: 'connection-lost' | 'not-finished-in-time'): void {
        this.drops += 1;
        this.summary.lostTurns += 1;
        this.opts.onEvent({ kind: 'lost', lineId: `${this.opts.linePrefix}-lost-${this.drops}`, at: this.clock, reason });
    }

    private stop(): void {
        this.stopped = true;
        this.queue = [];
        if (this.retryTimer) clearTimeout(this.retryTimer);
        const ws = this.ws;
        this.ws = null;
        if (ws && ws.readyState !== WebSocket.CLOSED) ws.close();
    }
}
