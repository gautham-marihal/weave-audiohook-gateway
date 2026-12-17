// Transcription with a streaming speech-to-text service: the first message, the audio, sentence times on the call
// timeline, refusals, dropped connections and the end of the call. The service is replaced by a local stand-in that
// follows the message flow on its Developers page; its words are made up.

import type { AddressInfo } from 'net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import type { StreamEvent } from '../src/transcribe/openai';
import { SttStream } from '../src/transcribe/stream';

type Conn = { socket: WebSocket; start: Record<string, unknown> | null; startedAt: number; bytes: Buffer[]; ended: boolean };

type Behaviour = {
    refuse?: string;
    // Answer {type:'end'} with "completed" and close (default), or not at all
    hangOnEnd?: boolean;
    // Sentences sent after {type:'end'}, before "completed": the end of the last sentence
    lastWords?: string[];
};

const servers: WebSocketServer[] = [];
afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

const startService = async (behaviour: Behaviour = {}) => {
    const conns: Conn[] = [];
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(wss);
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    wss.on('connection', (socket) => {
        const c: Conn = { socket, start: null, startedAt: 0, bytes: [], ended: false };
        conns.push(c);
        socket.on('message', (raw, isBinary) => {
            if (isBinary) {
                c.bytes.push(Buffer.from(raw as Buffer));
                return;
            }
            const m = JSON.parse(raw.toString()) as Record<string, unknown>;
            if (!c.start) {
                c.start = m;
                c.startedAt = Date.now();
                socket.send(
                    JSON.stringify(behaviour.refuse ? { accepted: false, error: behaviour.refuse } : { accepted: true, sessionId: 's1' }),
                );
                if (behaviour.refuse) socket.close();
            } else if (m['type'] === 'end') {
                c.ended = true;
                for (const text of behaviour.lastWords ?? []) {
                    socket.send(
                        JSON.stringify({ type: 'transcript', text, final: true, startUtc: new Date(c.startedAt + 400).toISOString() }),
                    );
                }
                if (!behaviour.hangOnEnd) {
                    socket.send(JSON.stringify({ type: 'completed', sentences: 1, state: 'Completed' }));
                    socket.close();
                }
            }
        });
    });
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/stt/api/v1/streams/audio`;
    // A sentence that starts `pos` seconds into the audio this connection received, as the service times it
    const say = (c: Conn, pos: number, text: string, extra: object = {}) =>
        c.socket.send(
            JSON.stringify({ type: 'transcript', text, final: true, startUtc: new Date(c.startedAt + pos * 1000).toISOString(), ...extra }),
        );
    return { url, conns, say };
};

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

const open = (url: string, more: Partial<ConstructorParameters<typeof SttStream>[0]> = {}) => {
    const events: StreamEvent[] = [];
    const s = new SttStream({
        settings: { url, model: 'whisper' },
        languages: ['en'],
        rate: 8000,
        linePrefix: 'customer',
        onEvent: (e) => events.push(e),
        log,
        retryDelaysMs: [10],
        ...more,
    });
    return { s, events };
};

const until = async (ok: () => boolean, ms = 2000) => {
    const by = Date.now() + ms;
    while (!ok()) {
        if (Date.now() > by) throw new Error('timed out waiting');
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
};
// `seconds` of 8 kHz audio where sample i is i % 100
const tone = (seconds: number) => Int16Array.from({ length: Math.round(seconds * 8000) }, (_, i) => i % 100);

describe('streaming speech-to-text', () => {
    test('opens with the documented first message, then sends the audio as 16-bit little-endian PCM, held until connected', async () => {
        const svc = await startService();
        const { s } = open(svc.url);
        s.audio(tone(0.2), 0);
        await until(() => svc.conns[0]?.bytes.length === 1);
        const c = svc.conns[0]!;
        expect(c.start).toMatchObject({ audioFormat: 'l16', sampleRate: 8000, language: 'en', model: 'whisper', transcripts: true });
        expect(String(c.start?.['callId'])).toMatch(/^weave-/);
        const bytes = c.bytes[0]!;
        expect(bytes.length).toBe(3200);
        expect([bytes.readInt16LE(0), bytes.readInt16LE(2), bytes.readInt16LE(200)]).toEqual([0, 1, 0]);
        await s.finish(1000);
    });

    test('without a language or model, those are left out for the service to choose', async () => {
        const svc = await startService();
        const { s } = open(svc.url, { languages: [], settings: { url: svc.url, model: null } });
        await until(() => !!svc.conns[0]?.start);
        expect(svc.conns[0]?.start).not.toHaveProperty('language');
        expect(svc.conns[0]?.start).not.toHaveProperty('model');
        await s.finish(1000);
    });

    test('each sentence becomes a final line at its call time, also after a pause in the call', async () => {
        const svc = await startService();
        const { s, events } = open(svc.url);
        s.audio(tone(1), 0);
        await until(() => svc.conns[0]?.bytes.length === 1);
        // Genesys paused for 8 seconds: the next audio is at call time 9
        s.audio(tone(1), 9);
        await until(() => svc.conns[0]?.bytes.length === 2);
        const c = svc.conns[0]!;
        svc.say(c, 0.25, ' Hello there. ');
        svc.say(c, 1.5, 'After the pause.');
        await until(() => events.length === 2);
        expect(events.map((e) => [e.kind, e.lineId, e.kind === 'lost' ? '' : e.text])).toEqual([
            ['final', 'customer-1', 'Hello there.'],
            ['final', 'customer-2', 'After the pause.'],
        ]);
        expect(events[0]?.at).toBeCloseTo(0.25, 1);
        expect(events[1]?.at).toBeCloseTo(9.5, 1);
        expect(await s.finish(1000)).toEqual({ turns: 2, lines: 2, lostTurns: 0, problem: null });
    });

    test('partial and empty sentences are not shown', async () => {
        const svc = await startService();
        const { s, events } = open(svc.url);
        s.audio(tone(1), 0);
        await until(() => svc.conns[0]?.bytes.length === 1);
        const c = svc.conns[0]!;
        svc.say(c, 0.1, 'still forming', { final: false });
        svc.say(c, 0.2, '   ');
        svc.say(c, 0.3, 'Done.');
        await until(() => events.length === 1);
        expect(await s.finish(1000)).toMatchObject({ lines: 1 });
        expect(events).toHaveLength(1);
    });

    test('a refused stream stops for this call, with the reason and no retry', async () => {
        const svc = await startService({ refuse: 'model whisper is not available on this node' });
        const { s } = open(svc.url);
        s.audio(tone(0.2), 0);
        await until(() => s.summary.problem !== null);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(svc.conns).toHaveLength(1);
        expect(await s.finish(1000)).toMatchObject({
            problem: 'speech-to-text refused the stream: model whisper is not available on this node',
        });
    });

    test('a dropped connection marks the audio lost and reconnects with a new session', async () => {
        const svc = await startService();
        const { s, events } = open(svc.url);
        s.audio(tone(1), 0);
        await until(() => svc.conns[0]?.bytes.length === 1);
        svc.conns[0]!.socket.terminate();
        await until(() => svc.conns.length === 2 && !!svc.conns[1]?.start);
        expect(events).toEqual([{ kind: 'lost', lineId: 'customer-lost-1', at: 1, reason: 'connection-lost' }]);
        // Times on the new connection count from its own start
        s.audio(tone(1), 5);
        await until(() => svc.conns[1]?.bytes.length === 1);
        svc.say(svc.conns[1]!, 0.5, 'Back again.');
        await until(() => events.length === 2);
        expect(events[1]?.at).toBeCloseTo(5.5, 1);
        expect(await s.finish(1000)).toEqual({ turns: 1, lines: 1, lostTurns: 1, problem: null });
    });

    test('it gives up after the last retry', async () => {
        const svc = await startService();
        const { s } = open(svc.url, { retryDelaysMs: [] });
        s.audio(tone(0.2), 0);
        await until(() => svc.conns[0]?.bytes.length === 1);
        svc.conns[0]!.socket.terminate();
        await until(() => s.summary.problem !== null);
        expect(s.summary).toMatchObject({ problem: 'speech-to-text connection lost', lostTurns: 1 });
    });

    test('at the end it sends "end" and waits for the last sentences, but only so long', async () => {
        const svc = await startService({ lastWords: ['Last words.'] });
        const { s, events } = open(svc.url);
        s.audio(tone(1), 0);
        await until(() => svc.conns[0]?.bytes.length === 1);
        expect(await s.finish(2000)).toMatchObject({ lines: 1 });
        expect(svc.conns[0]?.ended).toBe(true);
        expect(events.map((e) => e.kind)).toEqual(['final']);

        const slow = await startService({ hangOnEnd: true });
        const late = open(slow.url);
        late.s.audio(tone(0.2), 0);
        await until(() => slow.conns[0]?.bytes.length === 1);
        const started = Date.now();
        await late.s.finish(100);
        expect(Date.now() - started).toBeLessThan(1000);
    });
});
