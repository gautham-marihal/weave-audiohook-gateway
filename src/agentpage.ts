// The agent's page and the API behind it. Registered only when AGENT_PAGE_KEY is set.
//
// GET  /agent/                                   the page (web/index.html, app.css, app.js)
// GET  /api/v1/calls/:conversationId             the call as it is now
// GET  /api/v1/calls/:conversationId/events      the call as it is now, then every change (server-sent events)
// POST /api/v1/calls/:conversationId/notes       write the notes again after a failure
// POST /api/v1/calls/:conversationId/feedback    { "right": true | false } for the notes
//
// Access, for now: one shared key, sent by the page as "Authorization: Bearer <key>". The page takes it from its own
// address after "#", which browsers never send to a server, so it never reaches a log. This stands in until Genesys
// sign-in for the page is confirmed; a key holder can read any call kept here.

import { createHash, timingSafeEqual } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import type { ServerResponse } from 'http';
import { join, resolve } from 'path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isUuid } from './audiohook/protocol';
import type { CallStore, CallUpdate } from './calls';
import type { AgentPageSettings } from './config';

export const PAGE_PATH = '/agent/';
export const CALLS_PATH = '/api/v1/calls';

const KEEPALIVE_MS = 15000;

const FILES: Record<string, string> = {
    'index.html': 'text/html; charset=utf-8',
    'app.css': 'text/css; charset=utf-8',
    'app.js': 'text/javascript; charset=utf-8',
};

// web/ sits next to src/ when run from source, and two levels up from dist/src when built
const webDir = (): string => {
    const found = [resolve(__dirname, '../web'), resolve(__dirname, '../../web')].find((d) => existsSync(join(d, 'index.html')));
    if (!found) throw new Error('The agent page files (web/) were not found');
    return found;
};

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

export type AgentPageDeps = {
    settings: AgentPageSettings;
    calls: CallStore;
    // Whether calls are transcribed at all, so the page can say so
    transcriptionOn: boolean;
    // Whether notes are written when a call ends; without them the page shows the transcript only
    notesOn: boolean;
};

export const registerAgentPage = (app: FastifyInstance, deps: AgentPageDeps): void => {
    const dir = webDir();
    const files = new Map(Object.entries(FILES).map(([name, type]) => [name, { type, body: readFileSync(join(dir, name)) }]));
    const keyDigest = digest(deps.settings.key);
    // Open event streams. They never end on their own, so they are ended when the gateway closes; otherwise closing
    // would wait for every open page. Pages reconnect by themselves.
    // Each is ended with its keepalive and store listener stopped first, so nothing writes to an ended stream.
    const streams = new Map<ServerResponse, () => void>();
    app.addHook('preClose', async () => {
        for (const [res, stop] of streams) {
            stop();
            res.end();
        }
    });
    const frameAncestors = deps.settings.frameAncestors.length ? deps.settings.frameAncestors.join(' ') : "'none'";
    const csp = [
        "default-src 'none'",
        "script-src 'self'",
        "style-src 'self' https://fonts.googleapis.com",
        'font-src https://fonts.gstatic.com',
        "connect-src 'self'",
        "img-src 'self' data:",
        "base-uri 'none'",
        "form-action 'none'",
        `frame-ancestors ${frameAncestors}`,
    ].join('; ');

    const secure = (reply: FastifyReply): FastifyReply =>
        reply
            .header('Content-Security-Policy', csp)
            .header('X-Content-Type-Options', 'nosniff')
            .header('Referrer-Policy', 'no-referrer')
            .header('Cache-Control', 'no-store');

    const allowed = (req: FastifyRequest): boolean => {
        const header = req.headers.authorization ?? '';
        const match = /^Bearer (.+)$/.exec(header);
        return !!match?.[1] && timingSafeEqual(digest(match[1]), keyDigest);
    };

    // Checks the key and the conversation id; answers and returns null when either is wrong
    const guard = (req: FastifyRequest<{ Params: { conversationId: string } }>, reply: FastifyReply): string | null => {
        secure(reply);
        if (!allowed(req)) {
            void reply.code(401).send({ error: 'unauthorized' });
            return null;
        }
        const id = req.params.conversationId.toLowerCase();
        if (!isUuid(id)) {
            void reply.code(400).send({ error: 'conversationId must be a UUID' });
            return null;
        }
        return id;
    };

    const serve = (name: string, reply: FastifyReply) => {
        const file = files.get(name);
        if (!file) return secure(reply).code(404).send({ error: 'not found' });
        return secure(reply).type(file.type).send(file.body);
    };
    // Relative file names in the page resolve under /agent/, so /agent is sent there
    app.get('/agent', async (_req, reply) => secure(reply).redirect(PAGE_PATH));
    app.get(PAGE_PATH, async (_req, reply) => serve('index.html', reply));
    app.get<{ Params: { file: string } }>(`${PAGE_PATH}:file`, async (req, reply) => serve(req.params.file, reply));

    app.get<{ Params: { conversationId: string } }>(`${CALLS_PATH}/:conversationId`, async (req, reply) => {
        const id = guard(req, reply);
        if (!id) return reply;
        return { transcription: deps.transcriptionOn ? 'on' : 'off', notes: deps.notesOn ? 'on' : 'off', call: deps.calls.view(id) };
    });

    app.get<{ Params: { conversationId: string } }>(`${CALLS_PATH}/:conversationId/events`, (req, reply) => {
        const id = guard(req, reply);
        if (!id) return;

        reply.hijack();
        const res = reply.raw;
        res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive',
            'X-Content-Type-Options': 'nosniff',
            // Ask proxies not to hold the stream back
            'X-Accel-Buffering': 'no',
        });
        const write = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        write('snapshot', {
            transcription: deps.transcriptionOn ? 'on' : 'off',
            notes: deps.notesOn ? 'on' : 'off',
            now: Date.now(),
            call: deps.calls.view(id),
        });
        const unsubscribe = deps.calls.subscribe(id, (update: CallUpdate) => write(update.type, update));
        const keepalive = setInterval(() => res.write(': keepalive\n\n'), KEEPALIVE_MS);
        const stop = () => {
            clearInterval(keepalive);
            unsubscribe();
            streams.delete(res);
        };
        streams.set(res, stop);
        req.raw.once('close', stop);
        res.once('close', stop);
    });

    app.post<{ Params: { conversationId: string } }>(`${CALLS_PATH}/:conversationId/notes`, async (req, reply) => {
        const id = guard(req, reply);
        if (!id) return reply;
        if (!deps.calls.retryNotes(id)) return reply.code(409).send({ error: 'the notes can be written again only after they failed' });
        return reply.code(202).send({ status: 'writing' });
    });

    app.post<{ Params: { conversationId: string }; Body: { right?: unknown } }>(
        `${CALLS_PATH}/:conversationId/feedback`,
        async (req, reply) => {
            const id = guard(req, reply);
            if (!id) return reply;
            if (typeof req.body?.right !== 'boolean') return reply.code(400).send({ error: 'right must be true or false' });
            // Counts only: which call and the answer, never call content
            req.log.info({ conversationId: id, notesRight: req.body.right }, 'notes feedback');
            return reply.code(204).send();
        },
    );
};
