// A local stand-in for OpenAI's realtime transcription endpoint, for tests. It follows the message flow in OpenAI's
// guide: session.created on connect, session.updated after session.update, input_audio_buffer.committed with an
// item_id for each commit, then transcription delta and completed events. Each test can make it misbehave.

import type { IncomingMessage } from 'http';
import type { AddressInfo } from 'net';
import { WebSocketServer, type WebSocket } from 'ws';

export type FakeCommit = {
    // 1-based, counted over the whole server
    index: number;
    itemId: string;
    // Audio appended for this turn, in samples
    samples: number;
    socket: WebSocket;
};

export type FakeBehaviour = {
    // HTTP status to refuse the upgrade with
    refuseWith?: number;
    // Answer session.update with an error instead of session.updated
    rejectSession?: boolean;
    // Wait before sending session.created
    createdDelayMs?: number;
    // Answer a commit with an error that names its event_id
    failCommit?: (c: FakeCommit) => boolean;
    // Close the socket instead of answering this commit
    dropOnCommit?: (c: FakeCommit) => boolean;
    // Send the delta and completed events, or not (for timeouts); default: words after `completeDelayMs`
    complete?: (c: FakeCommit, send: (text: string) => void) => void;
    completeDelayMs?: number;
};

export type FakeOpenAI = {
    url: string;
    behaviour: FakeBehaviour;
    connections: { authorization: string | undefined }[];
    // Every client message, parsed
    received: { type: string; [key: string]: unknown }[];
    commits: FakeCommit[];
    close(): Promise<void>;
};

// The words the stand-in "hears" for a commit
export const wordsFor = (c: FakeCommit): string => `turn ${c.index} with ${c.samples} samples`;

export const startFakeOpenAI = async (behaviour: FakeBehaviour = {}): Promise<FakeOpenAI> => {
    const fake: Omit<FakeOpenAI, 'url' | 'close'> = { behaviour, connections: [], received: [], commits: [] };
    const wss = new WebSocketServer({
        host: '127.0.0.1',
        port: 0,
        verifyClient: (_info: { req: IncomingMessage }, done: (ok: boolean, code?: number) => void) => {
            const status = fake.behaviour.refuseWith;
            if (status) done(false, status);
            else done(true);
        },
    });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));

    wss.on('connection', (socket, req) => {
        fake.connections.push({ authorization: req.headers.authorization });
        let samples = 0;
        const send = (event: object) => {
            if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
        };
        setTimeout(() => send({ type: 'session.created', session: {} }), fake.behaviour.createdDelayMs ?? 0);

        socket.on('message', (data) => {
            const message = JSON.parse(data.toString()) as { type: string; audio?: string; event_id?: string };
            fake.received.push(message);
            switch (message.type) {
                case 'session.update':
                    if (fake.behaviour.rejectSession) {
                        send({
                            type: 'error',
                            error: {
                                type: 'invalid_request_error',
                                code: 'invalid_value',
                                param: 'session.audio.input.transcription.model',
                                message: 'Invalid model',
                            },
                        });
                    } else {
                        send({ type: 'session.updated', session: {} });
                    }
                    return;
                case 'input_audio_buffer.append':
                    samples += Buffer.from(message.audio ?? '', 'base64').length / 2;
                    return;
                case 'input_audio_buffer.clear':
                    samples = 0;
                    return;
                case 'input_audio_buffer.commit': {
                    const commit: FakeCommit = {
                        index: fake.commits.length + 1,
                        itemId: `item_${fake.commits.length + 1}`,
                        samples,
                        socket,
                    };
                    samples = 0;
                    fake.commits.push(commit);
                    if (fake.behaviour.dropOnCommit?.(commit)) {
                        socket.terminate();
                        return;
                    }
                    if (fake.behaviour.failCommit?.(commit)) {
                        send({
                            type: 'error',
                            error: {
                                type: 'invalid_request_error',
                                code: 'input_audio_buffer_commit_empty',
                                message: 'Buffer too small',
                                event_id: message.event_id,
                            },
                        });
                        return;
                    }
                    send({ type: 'input_audio_buffer.committed', item_id: commit.itemId, previous_item_id: null });
                    const words = (text: string) => {
                        const [first, ...rest] = text.split(' ');
                        send({
                            type: 'conversation.item.input_audio_transcription.delta',
                            item_id: commit.itemId,
                            content_index: 0,
                            delta: first,
                        });
                        if (rest.length)
                            send({
                                type: 'conversation.item.input_audio_transcription.delta',
                                item_id: commit.itemId,
                                content_index: 0,
                                delta: ` ${rest.join(' ')}`,
                            });
                        send({
                            type: 'conversation.item.input_audio_transcription.completed',
                            item_id: commit.itemId,
                            content_index: 0,
                            transcript: text,
                        });
                    };
                    if (fake.behaviour.complete) fake.behaviour.complete(commit, words);
                    else setTimeout(() => words(wordsFor(commit)), fake.behaviour.completeDelayMs ?? 5);
                    return;
                }
                default:
                    return;
            }
        });
    });

    const { port } = wss.address() as AddressInfo;
    return {
        ...fake,
        url: `ws://127.0.0.1:${port}/v1/realtime?intent=transcription`,
        close: () =>
            new Promise<void>((resolve) => {
                for (const client of wss.clients) client.terminate();
                wss.close(() => resolve());
            }),
    };
};
