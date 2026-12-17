// End to end: a real gateway on a random local port, and Genesys's reference client acting as Genesys Cloud.

import { randomBytes, randomUUID } from 'crypto';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { CALLS_PATH } from '../src/agentpage';
import { CallStore, type CallView } from '../src/calls';
import { createClientSession, StreamDuration, type ClientSession, type JsonObject, type Logger } from '../src/audiohook';
import type { SessionRecord } from '../src/record';
import { AUDIOHOOK_PATH, buildServer, HEALTH_PATH, type Gateway } from '../src/server';
import type { TranscriptEvent } from '../src/transcribe/call';
import { makeConnection, readEvents, signedHeaders, storeOf, type TestConnection } from './helpers';
import { createClientWebSocket } from './support/clientwebsocket';
import { startFakeOpenAI, wordsFor, type FakeOpenAI } from './support/fake-openai';
import { createToneMediaSource } from './support/mediasource-tone';

const silent: Logger = { fatal: () => {}, error: () => {}, warn: () => {}, info: () => {}, debug: () => {}, trace: () => {} };

const pinnedOrg = randomUUID();
const stereo = makeConnection({ name: 'Stereo test connection' });
const customerOnly = makeConnection({ name: 'Customer-only test connection', speakers: 'customer' });
const pinned = makeConnection({ name: 'Pinned test connection', genesysOrganizationId: pinnedOrg });

let gateway: Gateway;
let base: string;
const records: SessionRecord[] = [];

// A second gateway with transcription on, against a local stand-in for OpenAI
let transcribing: Gateway;
let transcribingBase: string;
let openai: FakeOpenAI;
const transcript: TranscriptEvent[] = [];
// and with the agent's page on, its notes written by a stand-in
const pageKey = randomBytes(32).toString('base64url');
const calls = new CallStore({
    writeNotes: async (lines) => ({ headline: `${lines.length} lines`, summary: '', reason: null, nextSteps: [], promises: [] }),
    retentionMs: 60_000,
    log: { warn: () => {}, error: () => {} },
});

beforeAll(async () => {
    gateway = await buildServer({
        store: storeOf(stereo, customerOnly, pinned),
        emit: (r) => records.push(r),
        logger: false,
        minFailureMs: 50,
    });
    await gateway.app.listen({ host: '127.0.0.1', port: 0 });
    base = `127.0.0.1:${(gateway.app.server.address() as AddressInfo).port}`;

    openai = await startFakeOpenAI();
    transcribing = await buildServer({
        store: storeOf(stereo, customerOnly),
        emit: (r) => records.push(r),
        transcription: {
            settings: {
                openai: { url: openai.url, apiKey: 'test-key-not-real', model: 'gpt-live-transcribe' },
                languages: [],
                finishTimeoutMs: 2000,
            },
            sink: (e) => {
                transcript.push(e);
                calls.add(e);
            },
        },
        agentPage: { settings: { key: pageKey, frameAncestors: [] }, calls, transcriptionOn: true, notesOn: true },
        logger: false,
        minFailureMs: 50,
    });
    await transcribing.app.listen({ host: '127.0.0.1', port: 0 });
    transcribingBase = `127.0.0.1:${(transcribing.app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await gateway.app.close();
    await transcribing.app.close();
    await openai.close();
});

type RunOptions = {
    conn: TestConnection;
    clientSecret?: string;
    organizationId?: string;
    customConfig?: JsonObject;
    seconds?: number;
    host?: string;
    conversationId?: string;
};

// Streams a 1 kHz tone for `seconds`, then lets the client close as Genesys would. Resolves with the record.
const run = async ({
    conn,
    clientSecret,
    organizationId,
    customConfig,
    seconds = 1,
    host,
    conversationId,
}: RunOptions): Promise<SessionRecord> => {
    const sessionId = randomUUID();
    const session: ClientSession = createClientSession({
        uri: `ws://${host ?? base}${AUDIOHOOK_PATH}`,
        mediaSource: createToneMediaSource(StreamDuration.fromSeconds(seconds)),
        organizationId: organizationId ?? randomUUID(),
        sessionId,
        conversationId: conversationId ?? randomUUID(),
        participant: { id: randomUUID(), ani: '', aniName: '', dnis: '' },
        customConfigParam: customConfig,
        languageParam: 'en-US',
        createWebSocket: createClientWebSocket,
        logger: silent,
        authInfo: { apiKey: conn.apiKey, clientSecret: new Uint8Array(Buffer.from(clientSecret ?? conn.clientSecret, 'base64')) },
    });
    await new Promise<void>((resolve) => session.once('disconnected', () => resolve()));
    // The record is written when the server side finishes, just after the client disconnects
    for (let i = 0; i < 100; i += 1) {
        const rec = records.find((r) => r.sessionId === sessionId);
        if (rec) return rec;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('no session record');
};

describe('gateway', () => {
    test('health check answers while accepting sessions', async () => {
        const res = await fetch(`http://${base}${HEALTH_PATH}`);
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ status: 'ok' });
    });

    test('a signed session streams stereo audio and closes cleanly', async () => {
        const rec = await run({ conn: stereo, seconds: 1 });
        expect(rec).toMatchObject({
            connectionId: stereo.id,
            connectionName: 'Stereo test connection',
            closeReason: 'end',
            refusedBecause: null,
            media: { format: 'PCMU', rate: 8000, channels: ['external', 'internal'] },
            languages: ['en-US'],
        });
        expect(rec.audioSeconds).toBeCloseTo(1, 1);
        expect(rec.openedAt).not.toBeNull();
    }, 15000);

    test('the Advanced settings are not checked: any customConfig is accepted', async () => {
        const rec = await run({ conn: stereo, seconds: 0.4, customConfig: { anything: 'here' } });
        expect(rec.closeReason).toBe('end');
        expect(rec.refusedBecause).toBeNull();
    }, 15000);

    test('a customer-only connection gets the one external channel', async () => {
        const rec = await run({ conn: customerOnly, seconds: 0.4 });
        expect(rec.media).toEqual({ format: 'PCMU', rate: 8000, channels: ['external'] });
        expect(rec.closeReason).toBe('end');
    }, 15000);

    test('a wrong client secret is refused before any audio', async () => {
        const rec = await run({ conn: stereo, clientSecret: Buffer.alloc(32, 7).toString('base64') });
        expect(rec.closeReason).toBe('refused');
        expect(rec.refusedBecause).toMatch(/FAILED/);
        expect(rec.audioSeconds).toBe(0);
        expect(rec.connectionId).toBeNull();
    }, 15000);

    test('a malformed signature is refused and the gateway keeps running', async () => {
        const headers = signedHeaders({ apiKey: stereo.apiKey, clientSecret: stereo.clientSecret, host: base });
        headers['signature'] = 'sig1=:AAAA:';
        const sessionId = headers['audiohook-session-id']!;
        const said = await new Promise<string>((resolve, reject) => {
            const ws = new WebSocket(`ws://${base}${AUDIOHOOK_PATH}`, { headers });
            ws.once('message', (m) => {
                resolve(String(m));
                ws.close();
            });
            ws.once('error', reject);
        });
        expect(JSON.parse(said)).toMatchObject({ type: 'disconnect', parameters: { reason: 'unauthorized' } });
        expect((await fetch(`http://${base}${HEALTH_PATH}`)).status).toBe(200);
        for (let i = 0; i < 100 && !records.some((r) => r.sessionId === sessionId); i += 1) await new Promise((r) => setTimeout(r, 20));
        expect(records.find((r) => r.sessionId === sessionId)).toMatchObject({
            closeReason: 'refused',
            refusedBecause: expect.stringMatching(/INVALID/),
        });
    }, 15000);

    test('a refused client that ignores the refusal is disconnected', async () => {
        const own = await buildServer({ store: storeOf(stereo), emit: () => {}, logger: false, minFailureMs: 50, refusedCloseMs: 200 });
        await own.app.listen({ host: '127.0.0.1', port: 0 });
        try {
            const started = Date.now();
            const ws = new WebSocket(`ws://127.0.0.1:${(own.app.server.address() as AddressInfo).port}${AUDIOHOOK_PATH}`);
            // Hears the refusal and does nothing
            await new Promise<void>((resolve) => ws.once('close', () => resolve()));
            expect(Date.now() - started).toBeLessThan(3000);
            for (let i = 0; i < 50 && own.sessions.size > 0; i += 1) await new Promise((r) => setTimeout(r, 20));
            expect(own.sessions.size).toBe(0);
        } finally {
            await own.app.close();
        }
    }, 15000);

    test('a connection cut without a close is recorded as dropped', async () => {
        const sessionId = randomUUID();
        let socket: WebSocket | undefined;
        createClientSession({
            uri: `ws://${base}${AUDIOHOOK_PATH}`,
            mediaSource: createToneMediaSource(StreamDuration.fromSeconds(10)),
            organizationId: randomUUID(),
            sessionId,
            conversationId: randomUUID(),
            participant: { id: randomUUID(), ani: '', aniName: '', dnis: '' },
            languageParam: 'en-US',
            createWebSocket: (o) => (socket = createClientWebSocket(o) as WebSocket),
            logger: silent,
            authInfo: { apiKey: stereo.apiKey, clientSecret: new Uint8Array(Buffer.from(stereo.clientSecret, 'base64')) },
        });
        await new Promise((resolve) => setTimeout(resolve, 800));
        socket?.terminate();
        let rec: SessionRecord | undefined;
        for (let i = 0; i < 100 && !(rec = records.find((r) => r.sessionId === sessionId)); i += 1)
            await new Promise((r) => setTimeout(r, 20));
        expect(rec).toMatchObject({ closeReason: 'dropped', connectionId: stereo.id });
        expect(rec?.audioSeconds).toBeGreaterThan(0);
    }, 15000);

    test('a connection pinned to one Genesys organization refuses any other', async () => {
        const ok = await run({ conn: pinned, organizationId: pinnedOrg, seconds: 0.4 });
        expect(ok.closeReason).toBe('end');
        const other = await run({ conn: pinned, organizationId: randomUUID() });
        expect(other.closeReason).toBe('refused');
        expect(other.refusedBecause).toMatch(/organization/);
        expect(other.audioSeconds).toBe(0);
    }, 15000);

    test('with transcription on, each speaker is transcribed and the record counts the lines', async () => {
        const rec = await run({ conn: stereo, seconds: 1, host: transcribingBase });
        expect(rec.transcription).toEqual({
            status: 'ok',
            speakers: ['customer', 'agent'],
            languages: ['en'],
            turns: 2,
            lines: 2,
            lostTurns: 0,
            problems: [],
        });
        const mine = transcript.filter((e) => e.sessionId === rec.sessionId);
        const finals = mine.filter((e) => e.kind === 'line' && e.final);
        expect(finals.map((e) => (e.kind === 'line' ? e.speaker : '')).sort()).toEqual(['agent', 'customer']);
        expect(finals.every((e) => e.conversationId === rec.conversationId && e.kind === 'line' && e.at === 0)).toBe(true);
        expect(finals.map((e) => (e.kind === 'line' ? e.text : '')).sort()).toEqual(openai.commits.slice(-2).map(wordsFor).sort());
        expect(mine.at(-1)).toMatchObject({ kind: 'ended' });
        // The call's audio is sent once per speaker: about 1 second each at 24 kHz
        for (const c of openai.commits.slice(-2)) expect(c.samples).toBeGreaterThan(22000);
        // The words never go into the session record
        expect(JSON.stringify(rec)).not.toContain('samples');
    }, 15000);

    test('with transcription on, a customer-only connection opens one OpenAI stream', async () => {
        const before = openai.connections.length;
        const rec = await run({ conn: customerOnly, seconds: 0.6, host: transcribingBase });
        expect(rec.transcription).toMatchObject({ status: 'ok', speakers: ['customer'], lines: 1 });
        expect(openai.connections.length - before).toBe(1);
    }, 15000);

    test("the agent's page follows a call live and gets the notes when it ends", async () => {
        const conversationId = randomUUID();
        const url = `http://${transcribingBase}${CALLS_PATH}/${conversationId}/events`;
        const page = readEvents(url, pageKey, (events) =>
            events.some((e) => e.type === 'notes' && (e.data as { notes: { status: string } }).notes.status === 'ready'),
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        const rec = await run({ conn: stereo, seconds: 1, host: transcribingBase, conversationId });
        const events = await page;

        expect(events[0]).toMatchObject({ type: 'snapshot', data: { transcription: 'on', call: null } });
        const finals = events.flatMap((e) =>
            e.type === 'line' && (e.data as { line: { final: boolean } }).line.final
                ? [(e.data as { line: { text: string; speaker: string } }).line]
                : [],
        );
        expect(finals.map((l) => l.speaker).sort()).toEqual(['agent', 'customer']);
        expect(finals.map((l) => l.text).sort()).toEqual(openai.commits.slice(-2).map(wordsFor).sort());
        expect(events.at(-1)?.data).toMatchObject({ notes: { status: 'ready', notes: { headline: '2 lines' } } });

        const res = await fetch(`http://${transcribingBase}${CALLS_PATH}/${conversationId}`, {
            headers: { Authorization: `Bearer ${pageKey}` },
        });
        const { call } = (await res.json()) as { call: CallView };
        expect(call).toMatchObject({ conversationId: rec.conversationId, status: 'ended', speakers: ['customer', 'agent'] });
        expect(call.lines).toHaveLength(2);
    }, 15000);

    test('while stopping, the health check says so and new sessions are refused', async () => {
        gateway.stopAccepting();
        const res = await fetch(`http://${base}${HEALTH_PATH}`);
        expect(res.status).toBe(503);
        const status = await new Promise<number>((resolve, reject) => {
            const ws = new WebSocket(`ws://${base}${AUDIOHOOK_PATH}`);
            ws.on('unexpected-response', (_req, response) => resolve(response.statusCode ?? 0));
            ws.on('open', () => reject(new Error('upgrade was accepted while stopping')));
            ws.on('error', () => {});
        });
        expect(status).toBe(503);
    });
});
