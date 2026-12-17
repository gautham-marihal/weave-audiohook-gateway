// The agent's page and its API: files and security headers, the access key, the call as it is now, the live event
// stream, writing the notes again, and feedback. The calls are fed straight into the store.

import { randomBytes, randomUUID } from 'crypto';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { CALLS_PATH, PAGE_PATH } from '../src/agentpage';
import { CallStore } from '../src/calls';
import type { Notes } from '../src/notes';
import { buildServer, type Gateway } from '../src/server';
import type { TranscriptBody } from '../src/transcribe/call';
import { readEvents, storeOf } from './helpers';

const key = randomBytes(32).toString('base64url');
const notes: Notes = { headline: 'h', summary: 's', reason: null, nextSteps: [], promises: [] };
const writeNotes = vi.fn(async () => notes);
const calls = new CallStore({ writeNotes, retentionMs: 60_000, log: { warn: () => {}, error: () => {} } });
const frameAncestor = 'https://apps.mypurecloud.test';

let gateway: Gateway;
let base: string;

beforeAll(async () => {
    gateway = await buildServer({
        store: storeOf(),
        emit: () => {},
        agentPage: { settings: { key, frameAncestors: [frameAncestor] }, calls, transcriptionOn: true, notesOn: true },
        logger: false,
    });
    await gateway.app.listen({ host: '127.0.0.1', port: 0 });
    base = `http://127.0.0.1:${(gateway.app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await gateway.app.close();
});

const auth = { authorization: `Bearer ${key}` };
const feed =
    (conversationId: string, sessionId = randomUUID()) =>
    (body: TranscriptBody) =>
        calls.add({ sessionId, conversationId, ...body } as never);

describe('agent page', () => {
    test('the page and its files are served with a strict content security policy', async () => {
        const res = await gateway.app.inject({ method: 'GET', url: PAGE_PATH });
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toMatch(/text\/html/);
        expect(res.body).toContain('<script src="app.js" defer></script>');
        const csp = String(res.headers['content-security-policy']);
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("script-src 'self'");
        expect(csp).not.toContain('unsafe-inline');
        expect(csp).toContain(`frame-ancestors ${frameAncestor}`);
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['referrer-policy']).toBe('no-referrer');

        for (const [file, type] of [
            ['app.js', /javascript/],
            ['app.css', /text\/css/],
        ] as const) {
            const r = await gateway.app.inject({ method: 'GET', url: `${PAGE_PATH}${file}` });
            expect(r.statusCode).toBe(200);
            expect(r.headers['content-type']).toMatch(type);
        }
        expect((await gateway.app.inject({ method: 'GET', url: `${PAGE_PATH}../package.json` })).statusCode).toBe(404);
        expect((await gateway.app.inject({ method: 'GET', url: `${PAGE_PATH}other.js` })).statusCode).toBe(404);
        const redirect = await gateway.app.inject({ method: 'GET', url: '/agent' });
        expect(redirect.statusCode).toBe(302);
        expect(redirect.headers.location).toBe(PAGE_PATH);
    });

    test('the API needs the key and a conversation id that is a UUID', async () => {
        const id = randomUUID();
        expect((await gateway.app.inject({ method: 'GET', url: `${CALLS_PATH}/${id}` })).statusCode).toBe(401);
        expect(
            (await gateway.app.inject({ method: 'GET', url: `${CALLS_PATH}/${id}`, headers: { authorization: 'Bearer wrong' } }))
                .statusCode,
        ).toBe(401);
        expect((await gateway.app.inject({ method: 'GET', url: `${CALLS_PATH}/${id}`, headers: { authorization: key } })).statusCode).toBe(
            401,
        );
        expect((await gateway.app.inject({ method: 'GET', url: `${CALLS_PATH}/${id}/events` })).statusCode).toBe(401);
        expect((await gateway.app.inject({ method: 'GET', url: `${CALLS_PATH}/not-a-call`, headers: auth })).statusCode).toBe(400);
        const ok = await gateway.app.inject({ method: 'GET', url: `${CALLS_PATH}/${id}`, headers: auth });
        expect(ok.statusCode).toBe(200);
        expect(ok.json()).toEqual({ transcription: 'on', notes: 'on', call: null });
    });

    test('the call as it is now', async () => {
        const id = randomUUID();
        const s = feed(id);
        s({ kind: 'started', at: 0, speakers: ['customer', 'agent'] });
        s({ kind: 'line', lineId: '0', speaker: 'customer', at: 1.5, text: 'Hello there', final: true });
        // Upper case ids find the same call
        const res = await gateway.app.inject({ method: 'GET', url: `${CALLS_PATH}/${id.toUpperCase()}`, headers: auth });
        expect(res.json()).toMatchObject({
            transcription: 'on',
            call: {
                conversationId: id,
                status: 'live',
                speakers: ['customer', 'agent'],
                lines: [{ speaker: 'customer', at: 1.5, text: 'Hello there', final: true }],
            },
        });
    });

    test('the event stream sends the call now, then every change, up to the notes', async () => {
        const id = randomUUID();
        const stream = readEvents(`${base}${CALLS_PATH}/${id}/events`, key, (events) =>
            events.some((e) => e.type === 'notes' && (e.data as { notes: { status: string } }).notes.status === 'ready'),
        );
        // Let the page connect before the call starts
        await new Promise((resolve) => setTimeout(resolve, 100));
        const s = feed(id);
        s({ kind: 'started', at: 0, speakers: ['customer', 'agent'] });
        s({ kind: 'line', lineId: '0', speaker: 'agent', at: 2, text: 'Thanks for', final: false });
        s({ kind: 'line', lineId: '0', speaker: 'agent', at: 2, text: 'Thanks for calling.', final: true });
        s({ kind: 'paused', at: 4 });
        s({ kind: 'resumed', at: 4, skippedSeconds: 20 });
        s({ kind: 'ended', at: 30 });

        const events = await stream;
        expect(events[0]).toMatchObject({ type: 'snapshot', data: { transcription: 'on', notes: 'on', call: null } });
        expect(typeof (events[0]?.data as { now: number }).now).toBe('number');
        expect(events.slice(1).map((e) => e.type)).toEqual([
            'state',
            'notes',
            'line',
            'line',
            'mark',
            'state',
            'mark',
            'state',
            'state',
            'notes',
            'notes',
        ]);
        expect(events.at(-1)?.data).toEqual({ type: 'notes', notes: { status: 'ready', notes } });
    });

    test('a page that connects after the call ended gets it all in the first event', async () => {
        const id = randomUUID();
        const s = feed(id);
        s({ kind: 'started', at: 0, speakers: ['customer'] });
        s({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: 'Bye', final: true });
        s({ kind: 'ended', at: 2 });
        await new Promise((resolve) => setTimeout(resolve, 0));
        const [snapshot] = await readEvents(`${base}${CALLS_PATH}/${id}/events`, key, (events) => events.length >= 1);
        expect(snapshot?.data).toMatchObject({ call: { status: 'ended', lines: [{ text: 'Bye' }], notes: { status: 'ready' } } });
    });

    test('the notes can be written again only after they failed', async () => {
        const id = randomUUID();
        writeNotes.mockRejectedValueOnce(new Error('OpenAI refused the notes request (HTTP 500)'));
        const s = feed(id);
        s({ kind: 'started', at: 0, speakers: ['customer'] });
        s({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: 'Hello', final: true });
        const early = await gateway.app.inject({ method: 'POST', url: `${CALLS_PATH}/${id}/notes`, headers: auth });
        expect(early.statusCode).toBe(409);
        s({ kind: 'ended', at: 2 });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls.view(id)?.notes).toMatchObject({ status: 'failed' });
        const again = await gateway.app.inject({ method: 'POST', url: `${CALLS_PATH}/${id}/notes`, headers: auth });
        expect(again.statusCode).toBe(202);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(calls.view(id)?.notes).toEqual({ status: 'ready', notes });
    });

    test('feedback takes true or false only', async () => {
        const url = `${CALLS_PATH}/${randomUUID()}/feedback`;
        expect((await gateway.app.inject({ method: 'POST', url, headers: auth, payload: { right: true } })).statusCode).toBe(204);
        expect((await gateway.app.inject({ method: 'POST', url, headers: auth, payload: { right: 'yes' } })).statusCode).toBe(400);
        expect((await gateway.app.inject({ method: 'POST', url, payload: { right: false } })).statusCode).toBe(401);
    });
});

describe('agent page while stopping', () => {
    test('closing the gateway ends open event streams instead of waiting for them', async () => {
        const own = await buildServer({
            store: storeOf(),
            emit: () => {},
            agentPage: { settings: { key, frameAncestors: [] }, calls, transcriptionOn: true, notesOn: true },
            logger: false,
        });
        await own.app.listen({ host: '127.0.0.1', port: 0 });
        const res = await fetch(`http://127.0.0.1:${(own.app.server.address() as AddressInfo).port}${CALLS_PATH}/${randomUUID()}/events`, {
            headers: auth,
        });
        const reader = res.body!.getReader();
        await reader.read();
        const started = Date.now();
        await own.app.close();
        expect(Date.now() - started).toBeLessThan(2000);
        // The page sees its stream end, and reconnects
        for (;;) if ((await reader.read()).done) break;
    });
});

describe('agent page off', () => {
    test('without the page there are no page or call routes', async () => {
        const off = await buildServer({ store: storeOf(), emit: () => {}, logger: false });
        expect((await off.app.inject({ method: 'GET', url: PAGE_PATH })).statusCode).toBe(404);
        expect((await off.app.inject({ method: 'GET', url: `${CALLS_PATH}/${randomUUID()}`, headers: auth })).statusCode).toBe(404);
        await off.app.close();
    });

    test('without frame origins the page cannot be framed at all', async () => {
        const solo = await buildServer({
            store: storeOf(),
            emit: () => {},
            agentPage: { settings: { key, frameAncestors: [] }, calls, transcriptionOn: false, notesOn: false },
            logger: false,
        });
        const res = await solo.app.inject({ method: 'GET', url: PAGE_PATH });
        expect(String(res.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
        const call = await solo.app.inject({ method: 'GET', url: `${CALLS_PATH}/${randomUUID()}`, headers: auth });
        expect(call.json()).toEqual({ transcription: 'off', notes: 'off', call: null });
        await solo.app.close();
    });
});
