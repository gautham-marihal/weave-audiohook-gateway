import { randomBytes, randomUUID } from 'crypto';
import { describe, expect, test } from 'vitest';
import { verifyRequest } from '../src/verify';
import { makeConnection, signedHeaders, storeOf } from './helpers';

const PATH = '/api/v1/audiohook/ws';

describe('verifyRequest', () => {
    const conn = makeConnection();
    const store = storeOf(conn);
    const now = () => Date.now() / 1000;

    test('accepts a correctly signed request and returns its connection and ids', async () => {
        const headers = signedHeaders({ apiKey: conn.apiKey, clientSecret: conn.clientSecret });
        const out = await verifyRequest({ headers, url: PATH }, { store, now });
        expect(out.ok).toBe(true);
        if (out.ok) {
            expect(out.connection.id).toBe(conn.id);
            expect(out.ids.sessionId).toBe(headers['audiohook-session-id']);
            expect(out.ids.organizationId).toBe(headers['audiohook-organization-id']);
        }
    });

    test('refuses a wrong client secret', async () => {
        const headers = signedHeaders({ apiKey: conn.apiKey, clientSecret: randomBytes(32).toString('base64') });
        const out = await verifyRequest({ headers, url: PATH }, { store, now });
        expect(out).toMatchObject({ ok: false, code: 'FAILED' });
    });

    test('refuses an unknown API key, even when it is signed consistently', async () => {
        const stranger = makeConnection();
        const headers = signedHeaders({ apiKey: stranger.apiKey, clientSecret: stranger.clientSecret });
        const out = await verifyRequest({ headers, url: PATH }, { store, now });
        expect(out).toMatchObject({ ok: false, code: 'FAILED' });
    });

    test('refuses a request signed for another path', async () => {
        const headers = signedHeaders({ apiKey: conn.apiKey, clientSecret: conn.clientSecret, path: '/other' });
        const out = await verifyRequest({ headers, url: PATH }, { store, now });
        expect(out).toMatchObject({ ok: false, code: 'FAILED' });
    });

    test('refuses a request whose Host differs from the one signed', async () => {
        const headers = { ...signedHeaders({ apiKey: conn.apiKey, clientSecret: conn.clientSecret }), host: 'evil.test' };
        const out = await verifyRequest({ headers, url: PATH }, { store, now });
        expect(out).toMatchObject({ ok: false, code: 'FAILED' });
    });

    test('refuses when a required component is not covered', async () => {
        const headers = signedHeaders({ apiKey: conn.apiKey, clientSecret: conn.clientSecret, omit: 'audiohook-correlation-id' });
        const out = await verifyRequest({ headers, url: PATH }, { store, now });
        expect(out).toMatchObject({ ok: false, code: 'PRECONDITION' });
    });

    test('refuses an unsigned request', async () => {
        const headers = signedHeaders({ apiKey: conn.apiKey, clientSecret: conn.clientSecret });
        delete (headers as Record<string, string | undefined>)['signature'];
        delete (headers as Record<string, string | undefined>)['signature-input'];
        const out = await verifyRequest({ headers, url: PATH }, { store, now });
        expect(out).toMatchObject({ ok: false, code: 'UNSIGNED' });
    });

    test('refuses a malformed signature instead of throwing', async () => {
        // A signature that is not 32 bytes long made Genesys's verifier throw
        for (const key of [conn.apiKey, 'an-unknown-key-of-a-plausible-length-0000000']) {
            const headers = signedHeaders({ apiKey: key, clientSecret: conn.clientSecret });
            headers['signature'] = 'sig1=:AAAA:';
            const out = await verifyRequest({ headers, url: PATH }, { store, now });
            expect(out).toMatchObject({ ok: false, code: 'INVALID' });
        }
    });

    test('refuses a nonce shorter than 22 characters', async () => {
        const headers = signedHeaders({ apiKey: conn.apiKey, clientSecret: conn.clientSecret, nonce: 'short-nonce' });
        const out = await verifyRequest({ headers, url: PATH }, { store, now });
        expect(out).toMatchObject({ ok: false, code: 'PRECONDITION' });
    });

    test('refuses a keyid that differs from X-API-KEY', async () => {
        const headers = signedHeaders({ apiKey: conn.apiKey, clientSecret: conn.clientSecret, keyid: 'someone-else' });
        const out = await verifyRequest({ headers, url: PATH }, { store, now });
        expect(out).toMatchObject({ ok: false, code: 'PRECONDITION' });
    });

    describe('time window', () => {
        const t0 = 1_900_000_000;
        const signedAt = (created: number) =>
            signedHeaders({ apiKey: conn.apiKey, clientSecret: conn.clientSecret, created, expires: created + 30 });

        test('accepts a signature 10 seconds old', async () => {
            const out = await verifyRequest({ headers: signedAt(t0 - 10), url: PATH }, { store, now: () => t0 });
            expect(out.ok).toBe(true);
        });

        test('refuses a signature 11 seconds old', async () => {
            const out = await verifyRequest({ headers: signedAt(t0 - 11), url: PATH }, { store, now: () => t0 });
            expect(out).toMatchObject({ ok: false, code: 'EXPIRED' });
        });

        test('accepts created 3 seconds ahead (clock skew)', async () => {
            const out = await verifyRequest({ headers: signedAt(t0 + 3), url: PATH }, { store, now: () => t0 });
            expect(out.ok).toBe(true);
        });

        test('refuses created more than 3 seconds ahead', async () => {
            const out = await verifyRequest({ headers: signedAt(t0 + 4), url: PATH }, { store, now: () => t0 });
            expect(out.ok).toBe(false);
        });

        test('refuses an expires that has passed', async () => {
            const headers = signedHeaders({ apiKey: conn.apiKey, clientSecret: conn.clientSecret, created: t0 - 5, expires: t0 - 1 });
            const out = await verifyRequest({ headers, url: PATH }, { store, now: () => t0 });
            expect(out).toMatchObject({ ok: false, code: 'EXPIRED' });
        });
    });

    test('refuses missing or invalid ids before checking the signature', async () => {
        const headers = {
            ...signedHeaders({ apiKey: conn.apiKey, clientSecret: conn.clientSecret }),
            'audiohook-session-id': 'not-a-uuid',
        };
        const out = await verifyRequest({ headers, url: PATH }, { store, now });
        expect(out).toMatchObject({ ok: false, code: 'PRECONDITION' });
    });

    test('refuses a different Genesys organization once one is recorded', async () => {
        const org = randomUUID();
        const pinned = makeConnection({ genesysOrganizationId: org });
        const pinnedStore = storeOf(pinned);
        const ok = await verifyRequest(
            { headers: signedHeaders({ apiKey: pinned.apiKey, clientSecret: pinned.clientSecret, organizationId: org }), url: PATH },
            { store: pinnedStore, now },
        );
        expect(ok.ok).toBe(true);
        const other = await verifyRequest(
            {
                headers: signedHeaders({ apiKey: pinned.apiKey, clientSecret: pinned.clientSecret, organizationId: randomUUID() }),
                url: PATH,
            },
            { store: pinnedStore, now },
        );
        expect(other).toMatchObject({ ok: false, code: 'FAILED' });
    });
});
