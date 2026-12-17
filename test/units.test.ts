import { randomBytes, randomUUID } from 'crypto';
import { describe, expect, test } from 'vitest';
import type { MediaParameters } from '../src/audiohook';
import { ConfigError, loadConfig } from '../src/config';
import { ConnectionsError, hashApiKey, isConnectionName, parseConnections } from '../src/connections';
import { chooseMedia } from '../src/media';
import { durationSeconds, SessionRecorder } from '../src/record';
import { connectionsDoc, makeConnection } from './helpers';

describe('loadConfig', () => {
    const base = { CONNECTIONS_FILE: 'connections.json' };

    test('reads a complete configuration with safe defaults', () => {
        const c = loadConfig(base);
        expect(c).toEqual({
            host: '127.0.0.1',
            port: 8080,
            logLevel: 'info',
            connections: { kind: 'file', path: 'connections.json' },
            recordsFile: null,
            shutdownGraceSeconds: 25,
            transcription: null,
            transcriptsFile: null,
            notes: null,
            agentPage: null,
            callRetentionMinutes: 60,
        });
    });

    test('reports every problem at once', () => {
        try {
            loadConfig({ PORT: '0', LOG_LEVEL: 'loud', SHUTDOWN_GRACE_SECONDS: '-1' });
            expect.unreachable();
        } catch (err) {
            expect(err).toBeInstanceOf(ConfigError);
            const problems = (err as ConfigError).problems.join('\n');
            expect(problems).toContain('PORT');
            expect(problems).toContain('LOG_LEVEL');
            expect(problems).toContain('SHUTDOWN_GRACE_SECONDS');
            expect(problems).toContain('CONNECTIONS_SECRET_ID');
        }
    });

    test('takes exactly one connections source', () => {
        expect(() => loadConfig({ ...base, CONNECTIONS_SECRET_ID: 'x' })).toThrow(/only one/);
        expect(loadConfig({ CONNECTIONS_SECRET_ID: 'audiohook/connections' }).connections).toEqual({
            kind: 'aws-secrets-manager',
            secretId: 'audiohook/connections',
            refreshSeconds: 60,
        });
    });

    test('transcription is off without an OpenAI key, and on with documented defaults with one', () => {
        expect(loadConfig(base).transcription).toBeNull();
        expect(loadConfig({ ...base, OPENAI_API_KEY: 'k', TRANSCRIPTS_FILE: 'transcripts.jsonl' })).toMatchObject({
            transcription: {
                openai: { url: 'wss://api.openai.com/v1/realtime?intent=transcription', apiKey: 'k', model: 'gpt-live-transcribe' },
                languages: [],
                finishTimeoutMs: 10000,
            },
            transcriptsFile: 'transcripts.jsonl',
        });
    });

    test('reads transcription languages as OpenAI codes', () => {
        const c = loadConfig({ ...base, OPENAI_API_KEY: 'k', TRANSCRIPTION_LANGUAGES: ' EN, es ,zh-hk,en' });
        expect(c.transcription?.languages).toEqual(['en', 'es', 'zh-hk']);
        expect(() => loadConfig({ ...base, TRANSCRIPTION_LANGUAGES: 'en-US,english' })).toThrow(/TRANSCRIPTION_LANGUAGES.*en-us, english/);
    });

    test('takes OpenAI only over wss://, except a stand-in on this machine', () => {
        expect(() => loadConfig({ ...base, OPENAI_REALTIME_URL: 'ws://example.com/x' })).toThrow(/OPENAI_REALTIME_URL/);
        expect(() => loadConfig({ ...base, OPENAI_REALTIME_URL: 'not a url' })).toThrow(/OPENAI_REALTIME_URL/);
        const local = loadConfig({ ...base, OPENAI_API_KEY: 'k', OPENAI_REALTIME_URL: 'ws://127.0.0.1:9000/v1/realtime' });
        expect(local.transcription?.openai?.url).toBe('ws://127.0.0.1:9000/v1/realtime');
    });

    test('a streaming speech-to-text service is used when set, ahead of OpenAI, over wss:// or to this machine', () => {
        const stt = 'wss://stt.example.com/stt/api/v1/streams/audio';
        expect(loadConfig({ ...base, STT_STREAM_URL: stt, TRANSCRIPTION_LANGUAGES: 'en' }).transcription).toEqual({
            stream: { url: stt, model: null },
            languages: ['en'],
            finishTimeoutMs: 10000,
        });
        const both = loadConfig({ ...base, STT_STREAM_URL: stt, STT_MODEL: 'whisper', OPENAI_API_KEY: 'k' });
        expect(both.transcription?.stream?.model).toBe('whisper');
        expect(both.transcription?.openai).toBeUndefined();
        expect(() => loadConfig({ ...base, STT_STREAM_URL: 'ws://stt.example.com/x' })).toThrow(/STT_STREAM_URL/);
        expect(() => loadConfig({ ...base, STT_STREAM_URL: 'https://stt.example.com/x' })).toThrow(/STT_STREAM_URL/);
        expect(() => loadConfig({ ...base, STT_STREAM_URL: 'not a url' })).toThrow(/STT_STREAM_URL/);
        expect(loadConfig({ ...base, STT_STREAM_URL: 'ws://localhost:9002/stt' }).transcription?.stream?.url).toBe(
            'ws://localhost:9002/stt',
        );
    });

    test('notes use the same key, with documented defaults', () => {
        expect(loadConfig(base).notes).toBeNull();
        expect(loadConfig({ ...base, OPENAI_API_KEY: 'k' }).notes).toEqual({
            apiUrl: 'https://api.openai.com/v1',
            apiKey: 'k',
            model: 'gpt-6-luna',
            timeoutMs: 60000,
        });
        expect(loadConfig({ ...base, OPENAI_API_KEY: 'k', NOTES_MODEL: 'other-model' }).notes?.model).toBe('other-model');
        expect(() => loadConfig({ ...base, OPENAI_API_URL: 'http://example.com/v1' })).toThrow(/OPENAI_API_URL/);
        expect(loadConfig({ ...base, OPENAI_API_KEY: 'k', OPENAI_API_URL: 'http://localhost:9001/v1' }).notes?.apiUrl).toBe(
            'http://localhost:9001/v1',
        );
    });

    test("the agent's page is off without its key; the key must be long and frame origins https", () => {
        expect(loadConfig(base)).toMatchObject({ agentPage: null, callRetentionMinutes: 60 });
        const key = 'k'.repeat(32);
        expect(
            loadConfig({
                ...base,
                AGENT_PAGE_KEY: key,
                AGENT_PAGE_FRAME_ANCESTORS: ' https://apps.mypurecloud.com  https://apps.mypurecloud.ie ',
            }).agentPage,
        ).toEqual({
            key,
            frameAncestors: ['https://apps.mypurecloud.com', 'https://apps.mypurecloud.ie'],
        });
        expect(() => loadConfig({ ...base, AGENT_PAGE_KEY: 'short' })).toThrow(/AGENT_PAGE_KEY must be at least 32/);
        expect(() => loadConfig({ ...base, AGENT_PAGE_KEY: key, AGENT_PAGE_FRAME_ANCESTORS: 'http://apps.example.com' })).toThrow(
            /AGENT_PAGE_FRAME_ANCESTORS/,
        );
        expect(() => loadConfig({ ...base, AGENT_PAGE_KEY: key, AGENT_PAGE_FRAME_ANCESTORS: 'https://apps.example.com/path' })).toThrow(
            /AGENT_PAGE_FRAME_ANCESTORS/,
        );
        expect(loadConfig({ ...base, CALL_RETENTION_MINUTES: '5' }).callRetentionMinutes).toBe(5);
        expect(() => loadConfig({ ...base, CALL_RETENTION_MINUTES: '0' })).toThrow(/CALL_RETENTION_MINUTES/);
        expect(() => loadConfig({ ...base, CALL_RETENTION_MINUTES: '1441' })).toThrow(/CALL_RETENTION_MINUTES/);
    });
});

describe('parseConnections', () => {
    test('indexes connections by the hash of their API key, never the key itself', () => {
        const c = makeConnection({ name: 'Acme bank, Genesys production' });
        const map = parseConnections(connectionsDoc([c]));
        expect(map.get(hashApiKey(c.apiKey))?.name).toBe('Acme bank, Genesys production');
        expect([...map.keys()]).not.toContain(c.apiKey);
    });

    test('rejects the whole document when any entry is wrong', () => {
        const good = connectionsDoc([makeConnection()]).connections[0];
        const bad = [
            { ...good, apiKeySha256: 'abc' },
            { ...good, clientSecret: randomBytes(16).toString('base64') },
            { ...good, clientSecret: 'not base64!' },
            { ...good, name: '' },
            { ...good, speakers: 'everyone' },
            { ...good, genesysOrganizationId: 'org' },
        ];
        for (const entry of bad) {
            expect(() => parseConnections({ connections: [good, entry] })).toThrow(ConnectionsError);
        }
    });

    test('rejects a repeated API key or a repeated name (whatever its letter case)', () => {
        const a = makeConnection({ name: 'Acme' });
        const sameKey = makeConnection({ apiKey: a.apiKey });
        expect(() => parseConnections(connectionsDoc([a, sameKey]))).toThrow(/repeats an API key/);
        const sameName = makeConnection({ name: 'ACME' });
        expect(() => parseConnections(connectionsDoc([a, sameName]))).toThrow(/repeats the name/);
    });

    test('rejects a document without a connections list', () => {
        expect(() => parseConnections({})).toThrow(ConnectionsError);
    });
});

describe('isConnectionName', () => {
    test('accepts a readable one-line name up to 128 characters', () => {
        expect(isConnectionName('Acme bank, Genesys production')).toBe(true);
        expect(isConnectionName('a'.repeat(128))).toBe(true);
    });
    test('refuses empty, too long, padded or multi-line names', () => {
        for (const v of ['', 'a'.repeat(129), ' Acme', 'Acme ', 'Acme\nbank', 'Acme\tbank', 42, null]) {
            expect(isConnectionName(v)).toBe(false);
        }
    });
});

describe('chooseMedia', () => {
    const offer = (channels: ('external' | 'internal')[], format: 'PCMU' | 'L16' = 'PCMU') => ({
        type: 'audio' as const,
        format,
        channels,
        rate: 8000 as const,
    });
    const all: MediaParameters = [
        offer(['external']),
        offer(['external', 'internal'], 'L16'),
        offer(['internal', 'external']),
        offer(['internal']),
    ];

    test("puts PCMU with this connection's channels first, in either order", () => {
        expect(chooseMedia(all, 'both')[0]).toEqual(offer(['internal', 'external']));
        expect(chooseMedia(all, 'customer')[0]).toEqual(offer(['external']));
        expect(chooseMedia(all, 'agent')[0]).toEqual(offer(['internal']));
    });

    test('falls back to other PCMU, then to the offers unchanged', () => {
        expect(chooseMedia([offer(['external'])], 'both')).toEqual([offer(['external'])]);
        const onlyL16 = [offer(['external', 'internal'], 'L16')];
        expect(chooseMedia(onlyL16, 'both')).toBe(onlyL16);
    });
});

describe('session record', () => {
    test('reads protocol durations in seconds', () => {
        expect(durationSeconds('PT12.48S')).toBe(12.48);
        expect(durationSeconds('PT0S')).toBe(0);
        expect(durationSeconds('P1D')).toBe(0);
        expect(durationSeconds(undefined)).toBe(0);
    });

    test('adds up audio, skipped time and pauses, and keeps no caller details', () => {
        const ids = { sessionId: randomUUID(), correlationId: randomUUID(), organizationId: randomUUID() };
        const r = new SessionRecorder(ids, null, () => new Date('2026-12-15T10:00:00Z'));
        r.opened(
            {
                organizationId: ids.organizationId,
                conversationId: randomUUID(),
                participant: { id: randomUUID(), ani: '+0000000000', aniName: 'Caller Name', dnis: '+0000000001' },
                media: [],
                language: 'en-US',
            },
            { type: 'audio', format: 'PCMU', channels: ['external', 'internal'], rate: 8000 },
        );
        r.audio(8000);
        r.audio(4000);
        r.paused();
        r.skipped('PT1.5S');
        r.language('es-US');
        r.closing('end');
        const rec = r.finish();
        expect(rec).toMatchObject({ audioSeconds: 1.5, skippedSeconds: 1.5, pauses: 1, closeReason: 'end', languages: ['en-US', 'es-US'] });
        const text = JSON.stringify(rec);
        expect(text).not.toContain('Caller Name');
        expect(text).not.toContain('+0000000000');
        expect(text).not.toContain('+0000000001');
    });

    test('marks a session that ends without close as dropped', () => {
        const r = new SessionRecorder({ sessionId: randomUUID(), correlationId: randomUUID(), organizationId: randomUUID() }, null);
        expect(r.finish().closeReason).toBe('dropped');
    });

    test('says transcription was off unless a summary is given', () => {
        const ids = { sessionId: randomUUID(), correlationId: randomUUID(), organizationId: randomUUID() };
        expect(new SessionRecorder(ids, null).finish().transcription).toMatchObject({ status: 'off', lines: 0, problems: [] });
        const r = new SessionRecorder(ids, null);
        const summary = {
            status: 'ok' as const,
            speakers: ['customer' as const],
            languages: ['en'],
            turns: 3,
            lines: 3,
            lostTurns: 0,
            problems: [],
        };
        r.transcribed(summary);
        expect(r.finish().transcription).toEqual(summary);
    });
});
