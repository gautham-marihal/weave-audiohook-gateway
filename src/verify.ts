// Checks the signed HTTP request Genesys sends to open each session, before any audio is accepted.
//
// The signature is an HTTP Message Signature with HMAC-SHA256, keyed with the connection's client secret. Genesys's
// verifier (src/audiohook/httpsignature) rebuilds the signature base and compares in constant time; this file decides
// which components are required, which key to use, and the time window.
//
// Time window (Weave's rule): `created` is required and must be at most SIGNATURE_MAX_AGE_SECONDS old. The verifier
// itself also refuses a `created` more than 3 seconds in the future, and an `expires` less than 3 seconds away.

import { randomBytes } from 'crypto';
import { isUuid } from './audiohook/protocol';
import { queryCanonicalizedHeaderField, verifySignature, type HeaderFields } from './audiohook/httpsignature';
import type { Connection, ConnectionStore } from './connections';

const REQUIRED_COMPONENTS = [
    '@request-target',
    '@authority',
    'audiohook-organization-id',
    'audiohook-session-id',
    'audiohook-correlation-id',
    'x-api-key',
] as const;

const SIGNATURE_MAX_AGE_SECONDS = 10;
const MIN_NONCE_LENGTH = 22;
// Every refusal takes at least this long from the start of the check, so timing says nothing about why it failed
const MIN_FAILURE_MS = 500;

export type RequestIds = {
    sessionId: string;
    correlationId: string;
    organizationId: string;
};

export type VerifyOutcome =
    { ok: true; connection: Connection; ids: RequestIds } | { ok: false; code: string; reason: string; ids: Partial<RequestIds> };

export type VerifyInput = {
    headers: HeaderFields;
    // The request's path and query exactly as received, for "@request-target"
    url: string;
};

export type VerifyOptions = {
    store: ConnectionStore;
    // Seconds since the epoch; injectable for tests
    now?: () => number;
};

const fail = (code: string, reason: string, ids: Partial<RequestIds>): VerifyOutcome => ({ ok: false, code, reason, ids });

export const verifyRequest = async (
    { headers, url }: VerifyInput,
    { store, now = () => Date.now() / 1000 }: VerifyOptions,
): Promise<VerifyOutcome> => {
    const header = (name: string) => queryCanonicalizedHeaderField(headers, name) ?? undefined;
    const ids: Partial<RequestIds> = {
        sessionId: header('audiohook-session-id'),
        correlationId: header('audiohook-correlation-id'),
        organizationId: header('audiohook-organization-id')?.toLowerCase(),
    };
    for (const [name, value] of Object.entries(ids)) {
        if (!value || !isUuid(value)) return fail('PRECONDITION', `missing or invalid ${name}`, ids);
    }

    const apiKey = header('x-api-key');
    if (!apiKey) return fail('PRECONDITION', 'missing X-API-KEY', ids);
    const connection = store.findByApiKey(apiKey);

    let created: number | undefined;
    // The verifier throws on some malformed signatures (for example one that is not 32 bytes long); that is a refusal,
    // never an error that could stop the process
    const result: { code: string; reason?: string } = await verifySignature({
        headerFields: headers,
        requiredComponents: [...REQUIRED_COMPONENTS],
        // The age limit is applied below; passing none here keeps the verifier's own 3-second skew from shortening it
        maxSignatureAge: undefined,
        expirationTimeProvider: () => now(),
        derivedComponentLookup: (name) => (name === '@request-target' ? url : null),
        keyResolver: (parameters) => {
            if (!parameters.nonce || parameters.nonce.length < MIN_NONCE_LENGTH) {
                return { code: 'PRECONDITION', reason: `nonce missing or shorter than ${MIN_NONCE_LENGTH} characters` };
            }
            if (parameters.keyid !== apiKey) return { code: 'PRECONDITION', reason: 'keyid does not match X-API-KEY' };
            created = parameters.created;
            // An unknown key is checked against a random one, so it fails in the same time as a wrong signature
            return connection
                ? { code: 'GOODKEY', key: connection.clientSecret }
                : { code: 'BADKEY', key: new Uint8Array(randomBytes(32)) };
        },
    }).catch(() => ({ code: 'INVALID', reason: 'malformed signature' }));

    if (result.code !== 'VERIFIED') return fail(result.code, result.reason ?? result.code, ids);
    if (!connection) return fail('FAILED', 'unknown API key', ids);
    if (created === undefined) return fail('PRECONDITION', 'signature has no created time', ids);
    if (now() - created > SIGNATURE_MAX_AGE_SECONDS)
        return fail('EXPIRED', `signature older than ${SIGNATURE_MAX_AGE_SECONDS} seconds`, ids);

    const verified = ids as RequestIds;
    if (connection.genesysOrganizationId && connection.genesysOrganizationId !== verified.organizationId) {
        return fail('FAILED', 'Genesys organization does not match this connection', ids);
    }
    return { ok: true, connection, ids: verified };
};

// Waits until at least MIN_FAILURE_MS have passed since `startedAt`
export const holdFailure = async (startedAt: number, minMs = MIN_FAILURE_MS): Promise<void> => {
    const wait = startedAt + minMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
};
