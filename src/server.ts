// The HTTP server: the AudioHook WebSocket endpoint and a health check.
//
// GET /api/v1/audiohook/ws   Genesys opens one WebSocket per call here. The signed request is checked while the
//                            session starts; a failed check ends the session with a protocol "disconnect"
//                            (reason "unauthorized") after a fixed delay, as Genesys's reference server does.
// GET /health/check          200 while the instance accepts sessions, 503 while it is stopping.
// The agent's page and its API (src/agentpage.ts) are added when AGENT_PAGE_KEY is set.

import { randomUUID } from 'crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { registerAgentPage, type AgentPageDeps } from './agentpage';
import { isUuid } from './audiohook/protocol';
import { createServerSession, type ServerSession } from './audiohook/server';
import type { ConnectionStore } from './connections';
import type { SessionRecord } from './record';
import { attachSession, type TranscriptionDeps } from './session';
import { holdFailure, verifyRequest, type VerifyOutcome } from './verify';

export const AUDIOHOOK_PATH = '/api/v1/audiohook/ws';
export const HEALTH_PATH = '/health/check';
// How long a refused client has to close after the "disconnect" before the gateway closes the connection itself
const REFUSED_CLOSE_MS = 5000;

export type ServerDeps = {
    store: ConnectionStore;
    emit: (record: SessionRecord) => void;
    // Null or absent: calls are not transcribed
    transcription?: TranscriptionDeps | null;
    // Null or absent: no agent page
    agentPage?: AgentPageDeps | null;
    logLevel?: string;
    // Fastify's logger option; tests pass false
    logger?: boolean | object;
    // Injectable for tests
    now?: () => number;
    minFailureMs?: number;
    refusedCloseMs?: number;
};

export type Gateway = {
    app: FastifyInstance;
    // Open sessions, for draining on shutdown
    readonly sessions: ReadonlySet<ServerSession>;
    // Stops new sessions (health check turns 503, new upgrades are refused)
    stopAccepting(): void;
};

export const buildServer = async (deps: ServerDeps): Promise<Gateway> => {
    const app = Fastify({
        logger: deps.logger ?? {
            level: deps.logLevel ?? 'info',
            // Never log keys, secrets or signatures
            redact: {
                paths: ['req.headers["x-api-key"]', 'req.headers.signature', 'req.headers["signature-input"]', 'req.headers.authorization'],
                censor: '[redacted]',
            },
        },
        // AudioHook control messages are small; audio frames are binary WebSocket messages, not HTTP bodies
        bodyLimit: 64 * 1024,
    });
    await app.register(websocket, {
        // Largest single WebSocket message accepted. A 1-second stereo PCMU frame is 16,000 bytes.
        options: { maxPayload: 1024 * 1024 },
    });

    const sessions = new Set<ServerSession>();
    let accepting = true;

    app.get(HEALTH_PATH, async (_req, reply) => {
        if (!accepting) return reply.code(503).send({ status: 'stopping' });
        return { status: 'ok', sessions: sessions.size };
    });

    // Refuse new upgrades while stopping (before the WebSocket handshake completes)
    app.addHook('onRequest', async (req, reply) => {
        if (!accepting && req.url.startsWith(AUDIOHOOK_PATH)) {
            await reply.code(503).send({ status: 'stopping' });
        }
    });

    app.get(AUDIOHOOK_PATH, { websocket: true }, (socket, request) => {
        const startedAt = Date.now();
        const verification: Promise<VerifyOutcome> = verifyRequest(
            { headers: request.headers, url: request.url },
            { store: deps.store, now: deps.now },
        )
            // Never rejects: an unexpected error in the check is a refusal
            .catch((err: unknown): VerifyOutcome => {
                request.log.error({ err: err instanceof Error ? err.message : String(err) }, 'the signature check failed');
                return { ok: false, code: 'INVALID', reason: 'the signature could not be checked', ids: {} };
            })
            .then(async (outcome) => {
                if (!outcome.ok) await holdFailure(startedAt, deps.minFailureMs);
                return outcome;
            });

        const headerId = request.headers['audiohook-session-id'];
        const sessionId = typeof headerId === 'string' && isUuid(headerId) ? headerId : randomUUID();
        const log = request.log.child({ session: sessionId });
        const session = createServerSession({ ws: socket, id: sessionId, logger: log });
        // Counted as open until its record is written, so a stopping instance waits for it
        sessions.add(session);
        void attachSession(session, verification, { emit: deps.emit, transcription: deps.transcription, log }).then(() => {
            sessions.delete(session);
        });

        // A failed check ends the session at once (after the delay), without waiting for "open"
        void verification.then((outcome) => {
            if (!outcome.ok) {
                log.warn({ code: outcome.code, reason: outcome.reason }, 'connection refused');
                session.disconnect('unauthorized');
                // A client that ignores the refusal is not left holding the connection
                const close = setTimeout(() => socket.terminate(), deps.refusedCloseMs ?? REFUSED_CLOSE_MS);
                socket.once('close', () => clearTimeout(close));
            }
        });
    });

    if (deps.agentPage) registerAgentPage(app, deps.agentPage);

    return {
        app,
        sessions,
        stopAccepting: () => {
            accepting = false;
        },
    };
};
