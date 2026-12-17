// Starts the gateway. Stops gracefully on SIGTERM or SIGINT: new sessions are refused at once, open calls get
// SHUTDOWN_GRACE_SECONDS to finish, then any still open are ended with a protocol "disconnect".

import { appendFile, mkdir } from 'fs/promises';
import { dirname } from 'path';
import { CallStore } from './calls';
import { ConfigError, loadConfig } from './config';
import { ConnectionsError, openConnectionStore } from './connections';
import { writeNotes } from './notes';
import type { SessionRecord } from './record';
import { buildServer } from './server';
import type { TranscriptEvent } from './transcribe/call';

// Appends JSON lines to a file, in order, creating its folder first. Write failures are logged and do not stop calls.
const jsonLines = (file: string, onError: (err: unknown) => void) => {
    let ready: Promise<unknown> = mkdir(dirname(file), { recursive: true });
    return {
        write: (value: object) => {
            ready = ready.then(() => appendFile(file, `${JSON.stringify(value)}\n`, 'utf8')).catch(onError);
        },
        flushed: () => ready,
    };
};

const main = async (): Promise<void> => {
    const config = loadConfig();

    let gatewayLog: { info(o: object, m: string): void; warn(o: object, m: string): void; error(o: object, m: string): void } = {
        info: (o, m) => console.log(JSON.stringify({ level: 'info', msg: m, ...o })),
        warn: (o, m) => console.warn(JSON.stringify({ level: 'warn', msg: m, ...o })),
        error: (o, m) => console.error(JSON.stringify({ level: 'error', msg: m, ...o })),
    };
    const store = await openConnectionStore(config.connections, {
        info: (o, m) => gatewayLog.info(o, m),
        error: (o, m) => gatewayLog.error(o, m),
    });

    const records = config.recordsFile
        ? jsonLines(config.recordsFile, (err) => gatewayLog.error({ err }, 'could not write the session record file'))
        : null;
    // Final lines and call events only; partial lines are for the live page
    const transcripts = config.transcriptsFile
        ? jsonLines(config.transcriptsFile, (err) => gatewayLog.error({ err }, 'could not write the transcripts file'))
        : null;

    // What the agent's page shows; only kept when the page is on
    const notesSettings = config.notes;
    const calls = config.agentPage
        ? new CallStore({
              writeNotes: notesSettings ? (lines) => writeNotes(lines, notesSettings) : undefined,
              retentionMs: config.callRetentionMinutes * 60000,
              log: { warn: (o, m) => gatewayLog.warn(o, m), error: (o, m) => gatewayLog.error(o, m) },
          })
        : null;

    const gateway = await buildServer({
        store,
        logLevel: config.logLevel,
        emit: (record: SessionRecord) => {
            gateway.app.log.info({ record }, 'session record');
            records?.write(record);
        },
        transcription: config.transcription && {
            settings: config.transcription,
            sink: (event: TranscriptEvent) => {
                calls?.add(event);
                if (event.kind === 'line' && (!event.final || !event.text)) return;
                transcripts?.write(event);
            },
        },
        agentPage: config.agentPage &&
            calls && { settings: config.agentPage, calls, transcriptionOn: !!config.transcription, notesOn: !!config.notes },
    });
    gatewayLog = gateway.app.log;

    gateway.app.log.info({ connections: store.size, source: config.connections.kind }, 'connections loaded');
    gateway.app.log.info(
        config.transcription
            ? {
                  transcription: 'on',
                  engine: config.transcription.stream ? 'stream' : 'openai',
                  // The address's host only: a full address could carry a token
                  host: config.transcription.stream ? new URL(config.transcription.stream.url).host : undefined,
                  model: config.transcription.stream
                      ? (config.transcription.stream.model ?? 'service default')
                      : config.transcription.openai?.model,
                  languages: config.transcription.languages,
              }
            : { transcription: 'off' },
        config.transcription ? 'transcription on' : 'transcription off: neither STT_STREAM_URL nor OPENAI_API_KEY is set',
    );
    gateway.app.log.info(
        config.agentPage
            ? { agentPage: 'on', notes: config.notes ? config.notes.model : 'off', frameAncestors: config.agentPage.frameAncestors }
            : { agentPage: 'off' },
        config.agentPage ? 'agent page on at /agent/' : 'agent page off: AGENT_PAGE_KEY is not set',
    );

    await gateway.app.listen({ host: config.host, port: config.port });

    let stopping = false;
    const stop = async (signal: string): Promise<void> => {
        if (stopping) return;
        stopping = true;
        gateway.stopAccepting();
        gateway.app.log.info({ signal, openSessions: gateway.sessions.size, graceSeconds: config.shutdownGraceSeconds }, 'stopping');
        const deadline = Date.now() + config.shutdownGraceSeconds * 1000;
        while (gateway.sessions.size > 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        for (const session of gateway.sessions) session.disconnect('error', 'gateway restarting');
        // Give the ended sessions time to close, collect their last transcript words and write their records
        const closeBy = Date.now() + 5000 + (config.transcription?.finishTimeoutMs ?? 0);
        while (gateway.sessions.size > 0 && Date.now() < closeBy) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        store.close();
        // Closes any connection still open; their records are written as they close, so wait for those before the
        // files are flushed
        await gateway.app.close();
        const recordBy = Date.now() + 2000 + (config.transcription?.finishTimeoutMs ?? 0);
        while (gateway.sessions.size > 0 && Date.now() < recordBy) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await Promise.all([records?.flushed(), transcripts?.flushed()]);
        process.exit(0);
    };
    process.once('SIGTERM', () => void stop('SIGTERM'));
    process.once('SIGINT', () => void stop('SIGINT'));
};

main().catch((err: unknown) => {
    if (err instanceof ConfigError || err instanceof ConnectionsError) {
        console.error(err.message);
    } else {
        console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    }
    process.exit(1);
});
