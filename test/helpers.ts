// Test helpers. Every key, secret and id here is generated per run: nothing is a real credential.

import { randomBytes, randomUUID } from 'crypto';
import { httpsignature } from '../src/audiohook';
import { createStaticStore, hashApiKey, parseConnections, type Speakers } from '../src/connections';

export type TestConnection = {
    apiKey: string;
    clientSecret: string;
    name: string;
    id: string;
    genesysOrganizationId: string | null;
    speakers: Speakers;
};

export const makeConnection = (over: Partial<TestConnection> = {}): TestConnection => ({
    apiKey: randomBytes(32).toString('base64url'),
    clientSecret: randomBytes(32).toString('base64'),
    name: `Test connection ${randomUUID()}`,
    id: `conn-${randomUUID()}`,
    genesysOrganizationId: null,
    speakers: 'both',
    ...over,
});

export const connectionsDoc = (list: TestConnection[]) => ({
    connections: list.map((c) => ({
        id: c.id,
        name: c.name,
        apiKeySha256: hashApiKey(c.apiKey),
        clientSecret: c.clientSecret,
        genesysOrganizationId: c.genesysOrganizationId,
        speakers: c.speakers,
        createdAt: new Date().toISOString(),
    })),
});

export const storeOf = (...list: TestConnection[]) => createStaticStore(parseConnections(connectionsDoc(list)));

export type SignOptions = {
    apiKey: string;
    clientSecret: string;
    host?: string;
    path?: string;
    organizationId?: string;
    sessionId?: string;
    correlationId?: string;
    created?: number;
    expires?: number;
    nonce?: string;
    keyid?: string;
    omit?: string;
};

// Builds the headers Genesys sends, signed as Genesys's reference client signs them
export const signedHeaders = (o: SignOptions): Record<string, string> => {
    const host = o.host ?? 'audiohook.test';
    const path = o.path ?? '/api/v1/audiohook/ws';
    const organizationId = o.organizationId ?? randomUUID();
    const sessionId = o.sessionId ?? randomUUID();
    const correlationId = o.correlationId ?? randomUUID();
    const builder = new httpsignature.SignatureBuilder();
    const components: [string, string][] = [
        ['@request-target', path],
        ['@authority', host],
        ['audiohook-organization-id', organizationId],
        ['audiohook-session-id', sessionId],
        ['audiohook-correlation-id', correlationId],
        ['x-api-key', o.apiKey],
    ];
    for (const [name, value] of components) if (name !== o.omit) builder.addComponent(name, value);
    const created = o.created ?? Math.floor(Date.now() / 1000);
    const sig = builder.createSignature({
        keyid: o.keyid ?? o.apiKey,
        key: new Uint8Array(Buffer.from(o.clientSecret, 'base64')),
        created,
        expires: o.expires === undefined ? 30 : o.expires - created,
        nonce: o.nonce,
    });
    return {
        host,
        'audiohook-organization-id': organizationId,
        'audiohook-session-id': sessionId,
        'audiohook-correlation-id': correlationId,
        'x-api-key': o.apiKey,
        ...sig,
    };
};

export type PageEvent = { type: string; data: unknown };

// Reads the agent page's event stream (server-sent events) until `done` says so, or fails after `timeoutMs`
export const readEvents = async (
    url: string,
    key: string,
    done: (events: PageEvent[]) => boolean,
    timeoutMs = 10000,
): Promise<PageEvent[]> => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    const events: PageEvent[] = [];
    try {
        const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, signal: abort.signal });
        if (res.status !== 200 || !res.body) throw new Error(`event stream answered ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!done(events)) {
            const { value, done: ended } = await reader.read();
            if (ended) break;
            buffer += decoder.decode(value, { stream: true });
            let cut;
            while ((cut = buffer.indexOf('\n\n')) >= 0) {
                const block = buffer.slice(0, cut);
                buffer = buffer.slice(cut + 2);
                const type = /^event: (.*)$/m.exec(block)?.[1];
                const data = /^data: (.*)$/m.exec(block)?.[1];
                if (type && data) events.push({ type, data: JSON.parse(data) });
            }
        }
        return events;
    } finally {
        clearTimeout(timer);
        abort.abort();
    }
};
