// Transcribes one call: one OpenAI stream per speaker the connection listens to (external = the customer,
// internal = the agent), each with its own pause detector.
//
// Line times are call times in seconds: audio received plus audio Genesys skipped (pauses for secure steps and
// discarded audio). After a pause or a gap the clock is set from Genesys's own position, so times stay exact.

import type { MediaChannel, MediaParameter } from '../audiohook/protocol';
import type { MediaDataFrame } from '../audiohook/server';
import type { Speakers } from '../connections';
import { CHANNELS_FOR } from '../media';
import { durationSeconds } from '../record';
import { OPENAI_RATE, Resampler } from './audio';
import { TranscriptionStream, type LostReason, type OpenAISettings, type StreamLog } from './openai';
import { DEFAULT_TURNS, TurnGate, type TurnAction, type TurnSettings } from './turns';

export type Speaker = 'customer' | 'agent';

const SPEAKER_OF: Record<MediaChannel, Speaker> = { external: 'customer', internal: 'agent' };

type CallIds = { sessionId: string; conversationId: string };

// What happened in the call, in order. Partial lines grow and are replaced by the final line with the same lineId; a
// final line with empty text means the turn held no words.
export type TranscriptBody =
    // The call opened and is being transcribed
    | { kind: 'started'; at: number; speakers: Speaker[] }
    | { kind: 'line'; lineId: string; speaker: Speaker; at: number; text: string; final: boolean }
    // A turn whose words could not be had
    | { kind: 'lost'; lineId: string; speaker: Speaker; at: number; reason: LostReason }
    // Genesys paused the stream (for example while card details are taken) and resumed it
    | { kind: 'paused'; at: number }
    | { kind: 'resumed'; at: number; skippedSeconds: number }
    // Genesys dropped some audio
    | { kind: 'gap'; at: number; seconds: number }
    | { kind: 'ended'; at: number };

export type TranscriptEvent = CallIds & TranscriptBody;

export type TranscriptSink = (event: TranscriptEvent) => void;

export type TranscriptionSettings = {
    openai: OpenAISettings;
    // Languages for every call. Empty: use the call's language from Genesys, if it gives one.
    languages: readonly string[];
    // How long to wait for the last words after the call ends
    finishTimeoutMs: number;
};

export type TranscriptionSummary = {
    status: 'off' | 'ok' | 'partial' | 'failed';
    speakers: Speaker[];
    languages: string[];
    turns: number;
    lines: number;
    lostTurns: number;
    problems: string[];
};

// "en-US" -> "en". Anything that is not a plain language tag gives nothing.
export const primaryLanguage = (tag: string | null | undefined): string | null => {
    const match = /^([a-z]{2,3})(?:-[a-z0-9]{2,8})*$/i.exec(tag ?? '');
    return match?.[1]?.toLowerCase() ?? null;
};

type Channel = {
    channel: MediaChannel;
    speaker: Speaker;
    resampler: Resampler;
    gate: TurnGate;
    stream: TranscriptionStream;
    // Resampled audio not yet a whole window, and the call time of its first sample
    carry: Int16Array;
    carryAt: number;
};

export type CallOptions = {
    ids: CallIds;
    media: MediaParameter;
    speakers: Speakers;
    callLanguage: string | null;
    settings: TranscriptionSettings;
    sink: TranscriptSink;
    log: StreamLog;
    turns?: TurnSettings;
    retryDelaysMs?: readonly number[];
};

export class CallTranscriber {
    private clock = 0;
    private readonly channels: Channel[];
    private readonly windowSamples: number;
    private readonly languages: string[];
    private finished: Promise<TranscriptionSummary> | null = null;

    constructor(private readonly opts: CallOptions) {
        const turns = opts.turns ?? DEFAULT_TURNS;
        this.windowSamples = Math.round((OPENAI_RATE * turns.windowMs) / 1000);
        const fromCall = primaryLanguage(opts.callLanguage);
        this.languages = opts.settings.languages.length ? [...opts.settings.languages] : fromCall ? [fromCall] : [];

        const wanted = CHANNELS_FOR[opts.speakers];
        this.channels = opts.media.channels
            .filter((c) => wanted.includes(c))
            .map((channel) => {
                const speaker = SPEAKER_OF[channel];
                return {
                    channel,
                    speaker,
                    resampler: new Resampler(opts.media.rate),
                    gate: new TurnGate(turns),
                    carry: new Int16Array(0),
                    carryAt: 0,
                    stream: new TranscriptionStream({
                        settings: opts.settings.openai,
                        languages: this.languages,
                        linePrefix: speaker,
                        log: opts.log,
                        retryDelaysMs: opts.retryDelaysMs,
                        onEvent: (e) =>
                            e.kind === 'lost'
                                ? this.emit({ kind: 'lost', lineId: e.lineId, speaker, at: e.at, reason: e.reason })
                                : this.emit({ kind: 'line', lineId: e.lineId, speaker, at: e.at, text: e.text, final: e.kind === 'final' }),
                    }),
                };
            });
        this.emit({ kind: 'started', at: 0, speakers: this.channels.map((ch) => ch.speaker) });
    }

    audio(frame: MediaDataFrame): void {
        if (this.finished) return;
        const start = this.clock;
        for (const ch of this.channels) {
            const samples = ch.resampler.push(frame.getChannelView(ch.channel, 'L16').data);
            if (ch.carry.length === 0) ch.carryAt = start;
            let all = samples;
            if (ch.carry.length) {
                all = new Int16Array(ch.carry.length + samples.length);
                all.set(ch.carry);
                all.set(samples, ch.carry.length);
            }
            let offset = 0;
            for (; offset + this.windowSamples <= all.length; offset += this.windowSamples) {
                const at = ch.carryAt + offset / OPENAI_RATE;
                this.apply(ch, ch.gate.push(all.subarray(offset, offset + this.windowSamples), at));
            }
            ch.carry = all.slice(offset);
            ch.carryAt += offset / OPENAI_RATE;
        }
        this.clock += frame.sampleCount / frame.rate;
    }

    paused(): void {
        if (this.finished) return;
        this.breakTurns();
        this.emit({ kind: 'paused', at: this.clock });
    }

    // Genesys resumed after a pause, or dropped audio. `start` is where the skipped audio starts in its stream.
    skipped(kind: 'resumed' | 'discarded', start: string, discarded: string): void {
        if (this.finished) return;
        this.breakTurns();
        const from = durationSeconds(start) || this.clock;
        const seconds = durationSeconds(discarded);
        this.clock = from + seconds;
        if (kind === 'resumed') this.emit({ kind: 'resumed', at: from, skippedSeconds: seconds });
        else this.emit({ kind: 'gap', at: from, seconds });
    }

    // Commits the last turns and waits for their words. Safe to call more than once.
    finish(): Promise<TranscriptionSummary> {
        if (!this.finished) this.finished = this.finishNow();
        return this.finished;
    }

    private async finishNow(): Promise<TranscriptionSummary> {
        this.breakTurns();
        const summaries = await Promise.all(this.channels.map((ch) => ch.stream.finish(this.opts.settings.finishTimeoutMs)));
        this.emit({ kind: 'ended', at: this.clock });

        const total = (key: 'turns' | 'lines' | 'lostTurns') => summaries.reduce((n, s) => n + s[key], 0);
        const problems = [...new Set(summaries.map((s) => s.problem).filter((p): p is string => !!p))];
        if (!this.channels.length) problems.push('none of the call audio channels is one this connection listens to');
        const lines = total('lines');
        const lostTurns = total('lostTurns');
        const status: TranscriptionSummary['status'] =
            problems.length && lines === 0 ? 'failed' : problems.length || lostTurns ? 'partial' : 'ok';
        return {
            status,
            speakers: this.channels.map((ch) => ch.speaker),
            languages: [...this.languages],
            turns: total('turns'),
            lines,
            lostTurns,
            problems,
        };
    }

    // A pause, a gap or the end of the call ends every speaker's turn; audio on each side of it is not joined
    private breakTurns(): void {
        for (const ch of this.channels) {
            this.apply(ch, ch.gate.flush());
            ch.carry = new Int16Array(0);
        }
    }

    private apply(ch: Channel, actions: TurnAction[]): void {
        for (const a of actions) {
            if (a.kind === 'start') ch.stream.turnStart(a.at);
            else if (a.kind === 'audio') ch.stream.audio(a.samples);
            else ch.stream.turnEnd();
        }
    }

    private emit(body: TranscriptBody): void {
        try {
            // Times to the millisecond, without the drift of adding up frame lengths
            this.opts.sink({ ...this.opts.ids, ...body, at: Math.round(body.at * 1000) / 1000 });
        } catch (err) {
            this.opts.log.error({ err: err instanceof Error ? err.message : String(err) }, 'the transcript sink failed');
        }
    }
}
