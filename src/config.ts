// The gateway's settings, read once from environment variables at start. Every problem is reported at once, and the
// process does not start with a half-valid configuration. Nothing that matters in production has a made-up default:
// the connection list must be given, and transcription is off until an OpenAI API key is set.

import type { NotesSettings } from './notes';
import type { SttStreamSettings } from './transcribe/stream';
import type { TranscriptionSettings } from './transcribe/call';

export type ConnectionsSource = { kind: 'file'; path: string } | { kind: 'aws-secrets-manager'; secretId: string; refreshSeconds: number };

export type Config = {
    host: string;
    port: number;
    logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
    connections: ConnectionsSource;
    // Optional extra copy of each session record, one JSON object per line. Records always go to the log too.
    recordsFile: string | null;
    // How long a stopping instance waits for open sessions before it ends them
    shutdownGraceSeconds: number;
    // Live transcription with OpenAI; null when OPENAI_API_KEY is not set
    transcription: TranscriptionSettings | null;
    // Optional copy of every transcript line, one JSON object per line. Transcript text never goes to the log.
    transcriptsFile: string | null;
    // Notes when a call ends; on with transcription (same OpenAI key)
    notes: NotesSettings | null;
    // The agent's page and its API; null (off) when AGENT_PAGE_KEY is not set
    agentPage: AgentPageSettings | null;
    // How long an ended call stays available to the page
    callRetentionMinutes: number;
};

export type AgentPageSettings = {
    // Shared access key until Genesys sign-in is confirmed: the page sends it as a Bearer token
    key: string;
    // Origins allowed to show the page in a frame (the customer's Genesys Cloud desktop); empty: none
    frameAncestors: string[];
};

// From OpenAI's realtime transcription guide (read 2026-12-15)
export const OPENAI_TRANSCRIPTION_URL = 'wss://api.openai.com/v1/realtime?intent=transcription';
export const OPENAI_TRANSCRIPTION_MODEL = 'gpt-live-transcribe';
// From OpenAI's API reference and models pages (read 2026-12-15); gpt-4.1-mini shuts down on 2027-01-14
export const OPENAI_API_URL = 'https://api.openai.com/v1';
export const NOTES_MODEL = 'gpt-6-luna';
const NOTES_TIMEOUT_MS = 60000;
const MIN_PAGE_KEY_LENGTH = 32;
const FINISH_TIMEOUT_MS = 10000;

// ISO 639-1 or 639-3 codes, or OpenAI's zh-cn, zh-tw and zh-hk
const LANGUAGE = /^(?:[a-z]{2,3}|zh-(?:cn|tw|hk))$/;

// The secure scheme anywhere; the plain one only to this machine (a local stand-in for OpenAI)
const isAllowedUrl = (raw: string, secure: 'wss:' | 'https:'): boolean => {
    try {
        const url = new URL(raw);
        if (url.protocol === secure) return true;
        const plain = secure === 'wss:' ? 'ws:' : 'http:';
        return url.protocol === plain && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    } catch {
        return false;
    }
};

// An https origin with nothing after the host, for example https://apps.mypurecloud.com
const isOrigin = (raw: string): boolean => {
    try {
        const url = new URL(raw);
        return url.protocol === 'https:' && url.origin === raw;
    } catch {
        return false;
    }
};

export class ConfigError extends Error {
    constructor(readonly problems: string[]) {
        super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
        this.name = 'ConfigError';
    }
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'] as const;

const intIn = (problems: string[], name: string, raw: string | undefined, fallback: number, min: number, max: number): number => {
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
        problems.push(`${name} must be a whole number from ${min} to ${max} (got "${raw}")`);
        return fallback;
    }
    return value;
};

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
    const problems: string[] = [];
    const text = (name: string): string | undefined => {
        const value = env[name];
        return value === undefined || value.trim() === '' ? undefined : value.trim();
    };

    const host = text('HOST') ?? '127.0.0.1';
    const port = intIn(problems, 'PORT', env['PORT'], 8080, 1, 65535);

    const rawLevel = text('LOG_LEVEL') ?? 'info';
    const logLevel = (LOG_LEVELS as readonly string[]).includes(rawLevel) ? (rawLevel as Config['logLevel']) : 'info';
    if (logLevel !== rawLevel) problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')} (got "${rawLevel}")`);

    // Where the connections (API key hash, client secret, name) come from: exactly one source
    const file = text('CONNECTIONS_FILE');
    const secretId = text('CONNECTIONS_SECRET_ID');
    const refreshSeconds = intIn(problems, 'CONNECTIONS_REFRESH_SECONDS', env['CONNECTIONS_REFRESH_SECONDS'], 60, 10, 3600);
    let connections: ConnectionsSource = { kind: 'file', path: '' };
    if (file && secretId) {
        problems.push('Set only one of CONNECTIONS_FILE and CONNECTIONS_SECRET_ID');
    } else if (file) {
        connections = { kind: 'file', path: file };
    } else if (secretId) {
        connections = { kind: 'aws-secrets-manager', secretId, refreshSeconds };
    } else {
        problems.push('Set CONNECTIONS_SECRET_ID (AWS Secrets Manager) or, for local runs, CONNECTIONS_FILE');
    }

    const recordsFile = text('RECORDS_FILE') ?? null;
    const shutdownGraceSeconds = intIn(problems, 'SHUTDOWN_GRACE_SECONDS', env['SHUTDOWN_GRACE_SECONDS'], 25, 0, 3600);

    // Transcription: with a streaming speech-to-text service when STT_STREAM_URL is set, otherwise with OpenAI when its
    // key is set; the other settings are checked either way
    const sttUrl = text('STT_STREAM_URL');
    if (sttUrl !== undefined && (!isAllowedUrl(sttUrl, 'wss:') || !URL.canParse(sttUrl))) {
        problems.push('STT_STREAM_URL must be a wss:// address (ws:// is allowed only to this machine)');
    }
    const stream: SttStreamSettings | null = sttUrl ? { url: sttUrl, model: text('STT_MODEL') ?? null } : null;
    const apiKey = text('OPENAI_API_KEY');
    const url = text('OPENAI_REALTIME_URL') ?? OPENAI_TRANSCRIPTION_URL;
    if (!isAllowedUrl(url, 'wss:')) problems.push('OPENAI_REALTIME_URL must be a wss:// address (ws:// is allowed only to this machine)');
    const model = text('TRANSCRIPTION_MODEL') ?? OPENAI_TRANSCRIPTION_MODEL;
    const languages = (text('TRANSCRIPTION_LANGUAGES') ?? '')
        .split(',')
        .map((l) => l.trim().toLowerCase())
        .filter(Boolean);
    const badLanguages = languages.filter((l) => !LANGUAGE.test(l));
    if (badLanguages.length) {
        problems.push(
            `TRANSCRIPTION_LANGUAGES must be language codes such as en or es, separated by commas (not ${badLanguages.join(', ')})`,
        );
    }
    const common = { languages: [...new Set(languages)], finishTimeoutMs: FINISH_TIMEOUT_MS };
    const transcription: TranscriptionSettings | null = stream
        ? { stream, ...common }
        : apiKey
          ? { openai: { url, apiKey, model }, ...common }
          : null;
    const transcriptsFile = text('TRANSCRIPTS_FILE') ?? null;

    // Notes use the same key
    const apiUrl = text('OPENAI_API_URL') ?? OPENAI_API_URL;
    if (!isAllowedUrl(apiUrl, 'https:'))
        problems.push('OPENAI_API_URL must be an https:// address (http:// is allowed only to this machine)');
    const notesModel = text('NOTES_MODEL') ?? NOTES_MODEL;
    const notes: NotesSettings | null = apiKey ? { apiUrl, apiKey, model: notesModel, timeoutMs: NOTES_TIMEOUT_MS } : null;

    // The agent's page: off without its key
    const pageKey = text('AGENT_PAGE_KEY');
    if (pageKey !== undefined && pageKey.length < MIN_PAGE_KEY_LENGTH) {
        problems.push(`AGENT_PAGE_KEY must be at least ${MIN_PAGE_KEY_LENGTH} characters (make one with: openssl rand -hex 32)`);
    }
    const frameAncestors = (text('AGENT_PAGE_FRAME_ANCESTORS') ?? '').split(/\s+/).filter(Boolean);
    const badOrigins = frameAncestors.filter((o) => !isOrigin(o));
    if (badOrigins.length) {
        problems.push(`AGENT_PAGE_FRAME_ANCESTORS must be https:// origins separated by spaces (not ${badOrigins.join(', ')})`);
    }
    const agentPage: AgentPageSettings | null = pageKey ? { key: pageKey, frameAncestors } : null;
    const callRetentionMinutes = intIn(problems, 'CALL_RETENTION_MINUTES', env['CALL_RETENTION_MINUTES'], 60, 1, 1440);

    if (problems.length) throw new ConfigError(problems);
    return {
        host,
        port,
        logLevel,
        connections,
        recordsFile,
        shutdownGraceSeconds,
        transcription,
        transcriptsFile,
        notes,
        agentPage,
        callRetentionMinutes,
    };
};
