// Connections: one per AudioHook Monitor integration in Genesys, for example one customer's Genesys organization.
// A connection holds the API key (stored only as a SHA-256 hash), the client secret (base64), a readable name and which
// speakers to accept.
//
// Stored as one JSON document, in AWS Secrets Manager (encrypted at rest) or, for local runs, a file:
//   { "connections": [ { "id", "name", "apiKeySha256", "clientSecret", "genesysOrganizationId", "speakers", "createdAt" } ] }
// scripts/new-connection.ts makes an entry.

import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { ConnectionsSource } from './config';

// Which sides of the call to accept: the customer, the human agent, or both (stereo)
export type Speakers = 'both' | 'customer' | 'agent';
export const SPEAKERS: readonly Speakers[] = ['both', 'customer', 'agent'];

export type Connection = {
    id: string;
    // Readable label, for example "Acme bank, Genesys production". Shown in records and logs.
    name: string;
    clientSecret: Uint8Array;
    // When set, sessions from any other Genesys organization are refused
    genesysOrganizationId: string | null;
    speakers: Speakers;
};

export interface ConnectionStore {
    findByApiKey(apiKey: string): Connection | null;
    readonly size: number;
    close(): void;
}

const MIN_SECRET_BYTES = 32;
const MAX_NAME_LENGTH = 128;

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const BASE64 = /^(?:[A-Za-z\d+/]{4})*(?:[A-Za-z\d+/]{3}=|[A-Za-z\d+/]{2}==)?$/;
const HEX64 = /^[0-9a-f]{64}$/;
// eslint-disable-next-line no-control-regex -- control characters are exactly what this rejects
const CONTROL = /[\u0000-\u001f\u007f]/;

export const hashApiKey = (apiKey: string): string => createHash('sha256').update(apiKey, 'utf8').digest('hex');

// A name is 1 to 128 characters, with no line breaks or other control characters, and no space at either end
export const isConnectionName = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME_LENGTH && value === value.trim() && !CONTROL.test(value);

export class ConnectionsError extends Error {
    constructor(readonly problems: string[]) {
        super(`Invalid connections:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
        this.name = 'ConnectionsError';
    }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Parses and checks the whole document. One bad entry fails it all, so a typo never silently drops a customer.
export const parseConnections = (doc: unknown): Map<string, Connection> => {
    const problems: string[] = [];
    const byHash = new Map<string, Connection>();
    const names = new Set<string>();
    if (!isObject(doc) || !Array.isArray(doc['connections'])) {
        throw new ConnectionsError(['The document must be an object with a "connections" list']);
    }
    doc['connections'].forEach((entry: unknown, i: number) => {
        const at = `connections[${i}]`;
        if (!isObject(entry)) {
            problems.push(`${at} must be an object`);
            return;
        }
        const id = entry['id'];
        const name = entry['name'];
        const hash = entry['apiKeySha256'];
        const secret = entry['clientSecret'];
        const org = entry['genesysOrganizationId'] ?? null;
        const speakers = entry['speakers'] ?? 'both';
        const before = problems.length;
        if (typeof id !== 'string' || !id) problems.push(`${at}.id must be a non-empty string`);
        if (!isConnectionName(name)) {
            problems.push(`${at}.name must be 1 to ${MAX_NAME_LENGTH} characters, without line breaks or spaces at either end`);
        }
        if (typeof hash !== 'string' || !HEX64.test(hash)) problems.push(`${at}.apiKeySha256 must be 64 lowercase hex characters`);
        if (typeof secret !== 'string' || !BASE64.test(secret)) {
            problems.push(`${at}.clientSecret must be base64`);
        } else if (Buffer.from(secret, 'base64').length < MIN_SECRET_BYTES) {
            problems.push(`${at}.clientSecret must decode to at least ${MIN_SECRET_BYTES} bytes`);
        }
        if (org !== null && (typeof org !== 'string' || !UUID.test(org))) {
            problems.push(`${at}.genesysOrganizationId must be a UUID or null`);
        }
        if (typeof speakers !== 'string' || !(SPEAKERS as readonly string[]).includes(speakers)) {
            problems.push(`${at}.speakers must be one of ${SPEAKERS.join(', ')}`);
        }
        if (problems.length > before) return;
        const h = hash as string;
        const key = (name as string).toLowerCase();
        if (byHash.has(h)) problems.push(`${at} repeats an API key already used by another connection`);
        if (names.has(key)) problems.push(`${at} repeats the name "${name as string}"`);
        names.add(key);
        byHash.set(h, {
            id: id as string,
            name: name as string,
            clientSecret: new Uint8Array(Buffer.from(secret as string, 'base64')),
            genesysOrganizationId: (org as string | null)?.toLowerCase() ?? null,
            speakers: speakers as Speakers,
        });
    });
    if (problems.length) throw new ConnectionsError(problems);
    return byHash;
};

class MapStore implements ConnectionStore {
    constructor(protected byHash: Map<string, Connection>) {}
    findByApiKey(apiKey: string): Connection | null {
        return this.byHash.get(hashApiKey(apiKey)) ?? null;
    }
    get size(): number {
        return this.byHash.size;
    }
    close(): void {}
}

export const createStaticStore = (byHash: Map<string, Connection>): ConnectionStore => new MapStore(byHash);

type StoreLogger = { info(o: object, msg: string): void; error(o: object, msg: string): void };

// AWS Secrets Manager: read at start, then again every refreshSeconds. A failed or invalid refresh keeps the last good
// list and logs the problem, so a bad edit never takes every customer offline.
class SecretsManagerStore extends MapStore {
    private timer: NodeJS.Timeout;
    constructor(
        byHash: Map<string, Connection>,
        private readonly client: SecretsManagerClient,
        private readonly secretId: string,
        refreshSeconds: number,
        private readonly log: StoreLogger,
    ) {
        super(byHash);
        this.timer = setInterval(() => void this.refresh(), refreshSeconds * 1000);
        this.timer.unref();
    }
    private async refresh(): Promise<void> {
        try {
            this.byHash = await readSecret(this.client, this.secretId);
            this.log.info({ connections: this.byHash.size }, 'connections refreshed');
        } catch (err) {
            this.log.error(
                { err: err instanceof Error ? err.message : String(err) },
                'connections refresh failed; keeping the last good list',
            );
        }
    }
    override close(): void {
        clearInterval(this.timer);
    }
}

const readSecret = async (client: SecretsManagerClient, secretId: string): Promise<Map<string, Connection>> => {
    const out = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
    if (!out.SecretString) throw new ConnectionsError(['The secret has no string value']);
    return parseConnections(JSON.parse(out.SecretString));
};

export const openConnectionStore = async (source: ConnectionsSource, log: StoreLogger): Promise<ConnectionStore> => {
    if (source.kind === 'file') {
        const text = await readFile(source.path, 'utf8');
        return createStaticStore(parseConnections(JSON.parse(text)));
    }
    // Region and credentials come from the standard AWS environment (task role, AWS_REGION)
    const client = new SecretsManagerClient({});
    return new SecretsManagerStore(await readSecret(client, source.secretId), client, source.secretId, source.refreshSeconds, log);
};
