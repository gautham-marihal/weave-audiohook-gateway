// Acts as Genesys Cloud: opens one signed AudioHook session to a gateway and streams a 1 kHz tone, using Genesys's
// reference client code. For local and staging checks only.
//
//   npm run test-client -- --uri ws://localhost:8080/api/v1/audiohook/ws --api-key <key> --client-secret <secret>
//                          [--org <Genesys organization id>] [--seconds 5] [--language en-US]
//                          [--conversation <conversation id>] [--wav <file>]
//
// --wav plays a recording instead of the tone, for the whole file (8 kHz 16-bit PCM; stereo = customer left, agent
// right; mono = customer only), so real words can be transcribed.
//
// It prints the conversation id first, so the agent's page can be opened for this call:
//   /agent/?conversation=<conversation id>#key=<AGENT_PAGE_KEY>

import { randomUUID } from 'crypto';
import { parseArgs } from 'util';
import { createClientSession, isUuid, StreamDuration, type Logger } from '../src/audiohook';
import { createClientWebSocket } from '../test/support/clientwebsocket';
import { createToneMediaSource } from '../test/support/mediasource-tone';
import { createWavMediaSource } from '../test/support/mediasource-wav';

const { values } = parseArgs({
    options: {
        uri: { type: 'string' },
        'api-key': { type: 'string' },
        'client-secret': { type: 'string' },
        // Needed only when the connection is pinned to one Genesys organization
        org: { type: 'string' },
        seconds: { type: 'string', default: '5' },
        language: { type: 'string', default: 'en-US' },
        // A new one each run unless given
        conversation: { type: 'string' },
        wav: { type: 'string' },
    },
    strict: true,
});

const need = (name: keyof typeof values): string => {
    const v = values[name];
    if (!v) {
        console.error(`--${name} is required`);
        process.exit(1);
    }
    return v;
};

const seconds = Number(values.seconds);
if (!Number.isFinite(seconds) || seconds <= 0) {
    console.error('--seconds must be a positive number');
    process.exit(1);
}
if (values.org && !isUuid(values.org)) {
    console.error('--org must be a UUID');
    process.exit(1);
}
if (values.conversation && !isUuid(values.conversation)) {
    console.error('--conversation must be a UUID');
    process.exit(1);
}
const conversationId = values.conversation?.toLowerCase() ?? randomUUID();

const print = (level: string) => (msg: string) => console.log(`${new Date().toISOString()} ${level.padEnd(5)} ${msg}`);
const logger: Logger = {
    fatal: print('fatal'),
    error: print('error'),
    warn: print('warn'),
    info: print('info'),
    debug: () => {},
    trace: () => {},
};

logger.info(`conversation ${conversationId}`);

const session = createClientSession({
    uri: need('uri'),
    mediaSource: values.wav ? createWavMediaSource(values.wav) : createToneMediaSource(StreamDuration.fromSeconds(seconds)),
    organizationId: values.org ?? randomUUID(),
    sessionId: randomUUID(),
    conversationId,
    participant: { id: randomUUID(), ani: '', aniName: '', dnis: '' },
    languageParam: values.language,
    createWebSocket: createClientWebSocket,
    logger,
    authInfo: { apiKey: need('api-key'), clientSecret: new Uint8Array(Buffer.from(need('client-secret'), 'base64')) },
});

session.once('disconnected', () => {
    logger.info(session.openedMsg ? `session ${session.id} opened and ended` : `session ${session.id} ended without opening (refused?)`);
    process.exit(session.openedMsg ? 0 : 2);
});
process.once('SIGINT', () => void session.close());
