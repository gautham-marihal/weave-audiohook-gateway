// Live transcription: audio conversion, the pause detector, one OpenAI stream (against a local stand-in), and a whole
// call. Nothing here talks to OpenAI.

import { afterEach, describe, expect, test } from 'vitest';
import { mediaDataFrameFromMessage, ulawFromL16, type MediaChannel, type MediaParameter } from '../src/audiohook';
import { levelDbfs, OPENAI_RATE, pcmBase64, Resampler } from '../src/transcribe/audio';
import { CallTranscriber, primaryLanguage, type TranscriptEvent } from '../src/transcribe/call';
import { TranscriptionStream, type StreamEvent, type StreamLog } from '../src/transcribe/openai';
import { DEFAULT_TURNS, TurnGate, type TurnAction } from '../src/transcribe/turns';
import { startFakeOpenAI, wordsFor, type FakeOpenAI } from './support/fake-openai';

const WINDOW = (OPENAI_RATE * DEFAULT_TURNS.windowMs) / 1000;

// A 300 Hz tone at about -15 dBFS stands in for speech; zeros for silence
const tone = (samples: number, rate: number, startSample = 0): Int16Array =>
    Int16Array.from({ length: samples }, (_, i) => Math.round(6000 * Math.sin((2 * Math.PI * 300 * (startSample + i)) / rate)));
const quiet = (samples: number): Int16Array => new Int16Array(samples);

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) throw new Error('timed out waiting');
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
};

type LogCall = { level: string; obj: object; msg: string };
const capture = (): { log: StreamLog; calls: LogCall[] } => {
    const calls: LogCall[] = [];
    const at = (level: string) => (obj: object, msg: string) => calls.push({ level, obj, msg });
    return { log: { info: at('info'), warn: at('warn'), error: at('error') }, calls };
};

describe('audio', () => {
    test('8 kHz becomes 24 kHz by interpolation, one input sample behind', () => {
        const r = new Resampler(8000);
        expect(Array.from(r.push(Int16Array.from([0, 300, 600])))).toEqual([0, 0, 0, 0, 100, 200, 300, 400, 500]);
    });

    test('frames of any size give the same continuous stream', () => {
        const input = tone(1000, 8000);
        const whole = new Resampler(8000).push(input);
        const split = new Resampler(8000);
        const parts = [split.push(input.subarray(0, 1)), split.push(input.subarray(1, 333)), split.push(input.subarray(333))];
        expect(Array.from(parts.flatMap((p) => Array.from(p)))).toEqual(Array.from(whole));
        expect(whole.length).toBe(3000);
    });

    test('loudness in dBFS', () => {
        expect(levelDbfs(quiet(480))).toBe(-Infinity);
        expect(levelDbfs(Int16Array.from({ length: 480 }, (_, i) => (i % 2 ? 32767 : -32768)))).toBeCloseTo(0, 1);
        expect(levelDbfs(tone(4800, 24000))).toBeCloseTo(-17.7, 0);
    });

    test('PCM goes out as little-endian base64', () => {
        expect(pcmBase64(Int16Array.from([1, -2]))).toBe(Buffer.from([1, 0, 0xfe, 0xff]).toString('base64'));
    });
});

describe('turn detection', () => {
    const run = (gate: TurnGate, pattern: boolean[]): { actions: TurnAction[]; at: number[] } => {
        const actions: TurnAction[] = [];
        pattern.forEach((loud, i) => actions.push(...gate.push(loud ? tone(WINDOW, OPENAI_RATE, i * WINDOW) : quiet(WINDOW), i * 0.02)));
        return { actions, at: actions.flatMap((a) => (a.kind === 'start' ? [a.at] : [])) };
    };
    const windows = (n: number, loud: boolean) => Array<boolean>(n).fill(loud);

    test('a turn starts with 300 ms from before the speech and ends after 700 ms of quiet', () => {
        const { actions, at } = run(new TurnGate(), [...windows(30, false), ...windows(30, true), ...windows(40, false)]);
        expect(at).toEqual([0.3]);
        expect(actions.filter((a) => a.kind === 'end')).toHaveLength(1);
        // 18 windows held before the start (15 of pre-roll and the 3 loud ones), then each window to the end
        const endIndex = actions.findIndex((a) => a.kind === 'end');
        expect(actions.slice(0, endIndex).filter((a) => a.kind === 'audio')).toHaveLength(18 + 27 + 35);
    });

    test('a short click does not start a turn', () => {
        const { actions } = run(new TurnGate(), [...windows(10, false), ...windows(2, true), ...windows(50, false)]);
        expect(actions).toEqual([]);
    });

    test('a long turn is committed at the limit and goes straight on', () => {
        const gate = new TurnGate({ ...DEFAULT_TURNS, maxTurnMs: 1000 });
        const { actions, at } = run(gate, windows(130, true));
        expect(at.map((a) => Math.round(a * 100) / 100)).toEqual([0, 1, 2]);
        expect(actions.filter((a) => a.kind === 'end')).toHaveLength(2);
        expect(gate.inTurn).toBe(true);
        expect(gate.flush()).toEqual([{ kind: 'end' }]);
        expect(gate.flush()).toEqual([]);
    });
});

describe('one OpenAI stream', () => {
    let fake: FakeOpenAI;
    afterEach(async () => fake?.close());

    const open = (o: { languages?: string[]; retryDelaysMs?: number[]; log?: StreamLog; url?: string } = {}) => {
        const events: StreamEvent[] = [];
        const stream = new TranscriptionStream({
            settings: { url: o.url ?? fake.url, apiKey: 'test-key-not-real', model: 'gpt-live-transcribe' },
            languages: o.languages ?? [],
            linePrefix: 'customer',
            onEvent: (e) => events.push(e),
            log: o.log ?? capture().log,
            retryDelaysMs: o.retryDelaysMs ?? [20, 20],
        });
        return { stream, events };
    };
    const speak = (stream: TranscriptionStream, at: number, seconds: number) => {
        stream.turnStart(at);
        for (let i = 0; i < seconds * 50; i += 1) stream.audio(tone(WINDOW, OPENAI_RATE, i * WINDOW));
        stream.turnEnd();
    };

    test('sets the session up as OpenAI documents and returns the words of each turn', async () => {
        fake = await startFakeOpenAI();
        const { stream, events } = open({ languages: ['en'] });
        speak(stream, 1.5, 1);
        await until(() => events.some((e) => e.kind === 'final'));

        expect(fake.connections).toEqual([{ authorization: 'Bearer test-key-not-real' }]);
        expect(fake.received[0]).toEqual({
            type: 'session.update',
            session: {
                type: 'transcription',
                audio: {
                    input: {
                        format: { type: 'audio/pcm', rate: 24000 },
                        transcription: { model: 'gpt-live-transcribe', languages: ['en'] },
                        turn_detection: null,
                    },
                },
            },
        });
        // 1 second at 24 kHz, in 200 ms appends, then the commit
        expect(fake.received.slice(1).map((m) => m.type)).toEqual([
            ...Array<string>(5).fill('input_audio_buffer.append'),
            'input_audio_buffer.commit',
        ]);
        expect(fake.commits[0]?.samples).toBe(24000);
        const words = wordsFor(fake.commits[0]!);
        expect(events).toEqual([
            { kind: 'partial', lineId: 'customer-1', at: 1.5, text: 'turn' },
            { kind: 'partial', lineId: 'customer-1', at: 1.5, text: words },
            { kind: 'final', lineId: 'customer-1', at: 1.5, text: words },
        ]);
        expect(await stream.finish(1000)).toEqual({ turns: 1, lines: 1, lostTurns: 0, problem: null });
    });

    test('leaves out languages when none are given', async () => {
        fake = await startFakeOpenAI();
        const { stream } = open();
        await until(() => fake.received.length > 0);
        const update = fake.received[0] as unknown as { session: { audio: { input: { transcription: object } } } };
        expect(update.session.audio.input.transcription).toEqual({ model: 'gpt-live-transcribe' });
        await stream.finish(100);
    });

    test('matches words to turns by item id when they come back out of order', async () => {
        const held: (() => void)[] = [];
        fake = await startFakeOpenAI({ complete: (c, send) => held.push(() => send(wordsFor(c))) });
        const { stream, events } = open();
        speak(stream, 1, 0.5);
        speak(stream, 3, 0.5);
        await until(() => held.length === 2);
        held[1]!();
        held[0]!();
        await until(() => events.filter((e) => e.kind === 'final').length === 2);
        const finals = events.filter((e) => e.kind === 'final');
        expect(finals).toEqual([
            { kind: 'final', lineId: 'customer-2', at: 3, text: wordsFor(fake.commits[1]!) },
            { kind: 'final', lineId: 'customer-1', at: 1, text: wordsFor(fake.commits[0]!) },
        ]);
        await stream.finish(100);
    });

    test('a turn shorter than 100 ms is cleared, not committed', async () => {
        fake = await startFakeOpenAI();
        const { stream, events } = open();
        await until(() => fake.received.length > 0);
        speak(stream, 1, 0.06);
        await until(() => fake.received.some((m) => m.type === 'input_audio_buffer.clear'));
        expect(fake.commits).toHaveLength(0);
        expect(await stream.finish(100)).toMatchObject({ turns: 0, lostTurns: 0 });
        expect(events).toEqual([]);
    });

    test('audio from before the session is ready is held and sent once it is', async () => {
        fake = await startFakeOpenAI({ createdDelayMs: 100 });
        const { stream, events } = open();
        speak(stream, 2, 0.5);
        expect(fake.received).toHaveLength(0);
        await until(() => events.some((e) => e.kind === 'final'));
        expect(fake.received.map((m) => m.type)[0]).toBe('session.update');
        expect(fake.commits[0]?.samples).toBe(12000);
        await stream.finish(100);
    });

    test('a commit OpenAI rejects is reported as lost', async () => {
        fake = await startFakeOpenAI({ failCommit: () => true });
        const { stream, events } = open();
        speak(stream, 4, 0.5);
        await until(() => events.length > 0);
        expect(events).toEqual([{ kind: 'lost', lineId: 'customer-1', at: 4, reason: 'openai-error' }]);
        expect(await stream.finish(1000)).toMatchObject({ turns: 1, lines: 0, lostTurns: 1, problem: null });
    });

    test('a refused API key stops the stream without retrying', async () => {
        fake = await startFakeOpenAI({ refuseWith: 401 });
        const { stream } = open();
        speak(stream, 1, 0.5);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const summary = await stream.finish(100);
        expect(summary.problem).toBe('OpenAI refused the API key (HTTP 401)');
        expect(fake.connections).toHaveLength(0);
    });

    test('refused session settings stop the stream without retrying', async () => {
        fake = await startFakeOpenAI({ rejectSession: true });
        const { stream } = open();
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect((await stream.finish(100)).problem).toBe('OpenAI refused the session settings (invalid_value)');
        expect(fake.connections).toHaveLength(1);
    });

    test('a dropped connection loses the turn in flight, reconnects, and carries on', async () => {
        fake = await startFakeOpenAI({ dropOnCommit: (c) => c.index === 1 });
        const { stream, events } = open();
        speak(stream, 1, 0.5);
        await until(() => events.some((e) => e.kind === 'lost'));
        await until(() => fake.connections.length === 2);
        speak(stream, 5, 0.5);
        await until(() => events.some((e) => e.kind === 'final'));
        expect(events).toEqual([
            { kind: 'lost', lineId: 'customer-1', at: 1, reason: 'connection-lost' },
            { kind: 'partial', lineId: 'customer-2', at: 5, text: 'turn' },
            { kind: 'partial', lineId: 'customer-2', at: 5, text: wordsFor(fake.commits[1]!) },
            { kind: 'final', lineId: 'customer-2', at: 5, text: wordsFor(fake.commits[1]!) },
        ]);
        expect(await stream.finish(1000)).toEqual({ turns: 2, lines: 1, lostTurns: 1, problem: null });
    });

    test('stops after the last reconnect attempt fails', async () => {
        fake = await startFakeOpenAI();
        const url = fake.url;
        await fake.close();
        const { stream } = open({ url, retryDelaysMs: [10, 10] });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect((await stream.finish(100)).problem).toBe('OpenAI could not be reached');
    });

    test('words that do not arrive in time are reported as lost when the call ends', async () => {
        fake = await startFakeOpenAI({ complete: () => {} });
        const { stream, events } = open();
        speak(stream, 2, 0.5);
        await until(() => fake.commits.length === 1);
        const started = Date.now();
        const summary = await stream.finish(150);
        expect(Date.now() - started).toBeGreaterThanOrEqual(140);
        expect(summary).toMatchObject({ turns: 1, lines: 0, lostTurns: 1 });
        expect(events).toEqual([{ kind: 'lost', lineId: 'customer-1', at: 2, reason: 'not-finished-in-time' }]);
    });

    test('never writes transcript text or the API key to the log', async () => {
        fake = await startFakeOpenAI({ dropOnCommit: (c) => c.index === 2, failCommit: (c) => c.index === 3 });
        const { log, calls } = capture();
        const { stream, events } = open({ log });
        speak(stream, 1, 0.5);
        speak(stream, 2, 0.5);
        await until(() => fake.connections.length === 2);
        speak(stream, 3, 0.5);
        await until(() => events.filter((e) => e.kind !== 'partial').length === 3);
        await stream.finish(500);
        const logged = JSON.stringify(calls);
        expect(calls.length).toBeGreaterThan(0);
        expect(logged).not.toContain('samples');
        expect(logged).not.toContain('test-key-not-real');
    });
});

describe('a whole call', () => {
    let fake: FakeOpenAI;
    afterEach(async () => fake?.close());

    const STEREO: MediaParameter = { type: 'audio', format: 'PCMU', channels: ['external', 'internal'], rate: 8000 };

    // Builds PCMU frames of 100 ms in which each channel speaks during its [from, to) seconds
    const frames = (media: MediaParameter, seconds: number, talk: Partial<Record<MediaChannel, [number, number]>>) => {
        const out = [];
        const perFrame = 800;
        for (let f = 0; f < (seconds * 8000) / perFrame; f += 1) {
            const channelData = media.channels.map((ch) => {
                const span = talk[ch];
                return Int16Array.from({ length: perFrame }, (_, i) => {
                    const t = (f * perFrame + i) / 8000;
                    return span && t >= span[0] && t < span[1] ? Math.round(6000 * Math.sin(2 * Math.PI * 300 * t)) : 0;
                });
            });
            const interleaved = new Int16Array(perFrame * media.channels.length);
            for (let i = 0; i < perFrame; i += 1) channelData.forEach((d, c) => (interleaved[i * media.channels.length + c] = d[i] ?? 0));
            out.push(mediaDataFrameFromMessage(ulawFromL16(interleaved), media));
        }
        return out;
    };

    const call = (o: {
        media?: MediaParameter;
        speakers?: 'both' | 'customer' | 'agent';
        callLanguage?: string | null;
        languages?: string[];
    }) => {
        const events: TranscriptEvent[] = [];
        const t = new CallTranscriber({
            ids: { sessionId: 's-1', conversationId: 'c-1' },
            media: o.media ?? STEREO,
            speakers: o.speakers ?? 'both',
            callLanguage: o.callLanguage ?? null,
            settings: {
                openai: { url: fake.url, apiKey: 'k', model: 'gpt-live-transcribe' },
                languages: o.languages ?? [],
                finishTimeoutMs: 1000,
            },
            sink: (e) => events.push(e),
            log: capture().log,
            retryDelaysMs: [20],
        });
        return { t, events };
    };
    const finals = (events: TranscriptEvent[]) =>
        events.flatMap((e) => (e.kind === 'line' && e.final ? [{ speaker: e.speaker, at: Math.round(e.at * 100) / 100 }] : []));

    test('each speaker gets their own lines, timed in the call', async () => {
        fake = await startFakeOpenAI();
        const { t, events } = call({ callLanguage: 'en-US' });
        for (const f of frames(STEREO, 4, { external: [0.5, 1.5], internal: [2, 3] })) t.audio(f);
        const summary = await t.finish();

        expect(finals(events)).toEqual([
            { speaker: 'customer', at: 0.2 },
            { speaker: 'agent', at: 1.7 },
        ]);
        expect(events.every((e) => e.sessionId === 's-1' && e.conversationId === 'c-1')).toBe(true);
        expect(events.at(-1)).toEqual({ sessionId: 's-1', conversationId: 'c-1', kind: 'ended', at: 4 });
        expect(summary).toEqual({
            status: 'ok',
            speakers: ['customer', 'agent'],
            languages: ['en'],
            turns: 2,
            lines: 2,
            lostTurns: 0,
            problems: [],
        });
        // Two streams, both told the call's language
        expect(fake.connections).toHaveLength(2);
        const updates = fake.received.filter((m) => m.type === 'session.update') as unknown as {
            session: { audio: { input: { transcription: { languages: string[] } } } };
        }[];
        expect(updates.map((u) => u.session.audio.input.transcription.languages)).toEqual([['en'], ['en']]);
    });

    test("a pause ends the turn, and times after it follow Genesys's position", async () => {
        fake = await startFakeOpenAI();
        const { t, events } = call({ languages: ['es'] });
        const before = frames(STEREO, 2, { external: [0.5, 2] });
        for (const f of before) t.audio(f);
        t.paused();
        t.skipped('resumed', 'PT2S', 'PT10S');
        for (const f of frames(STEREO, 2, { internal: [0.5, 1.5] })) t.audio(f);
        const summary = await t.finish();

        expect(events.filter((e) => e.kind === 'paused' || e.kind === 'resumed').map(({ kind, at }) => ({ kind, at }))).toEqual([
            { kind: 'paused', at: 2 },
            { kind: 'resumed', at: 2 },
        ]);
        expect(events.find((e) => e.kind === 'resumed')).toMatchObject({ skippedSeconds: 10 });
        expect(finals(events)).toEqual([
            { speaker: 'customer', at: 0.2 },
            { speaker: 'agent', at: 12.2 },
        ]);
        expect(summary.languages).toEqual(['es']);
        expect(events.at(-1)).toMatchObject({ kind: 'ended', at: 14 });
    });

    test('a customer-only connection transcribes only the customer', async () => {
        fake = await startFakeOpenAI();
        const { t, events } = call({ speakers: 'customer' });
        for (const f of frames(STEREO, 3, { external: [0.5, 1.5], internal: [1.5, 2.5] })) t.audio(f);
        const summary = await t.finish();
        expect(finals(events)).toEqual([{ speaker: 'customer', at: 0.2 }]);
        expect(summary.speakers).toEqual(['customer']);
        expect(fake.connections).toHaveLength(1);
    });

    test("a refused key fails the call's transcription and says why", async () => {
        fake = await startFakeOpenAI({ refuseWith: 401 });
        const { t, events } = call({});
        for (const f of frames(STEREO, 2, { external: [0.2, 1.5] })) t.audio(f);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const summary = await t.finish();
        expect(summary).toMatchObject({ status: 'failed', lines: 0, problems: ['OpenAI refused the API key (HTTP 401)'] });
        expect(events.at(-1)).toMatchObject({ kind: 'ended' });
    });

    test('the call language becomes the language code OpenAI takes', () => {
        expect(primaryLanguage('en-US')).toBe('en');
        expect(primaryLanguage('yue')).toBe('yue');
        expect(primaryLanguage('not a tag')).toBeNull();
        expect(primaryLanguage(null)).toBeNull();
    });
});
