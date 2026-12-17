// Plays a WAV file as a call's audio, in real time, for test-client --wav. The file must be 8 kHz 16-bit PCM. A stereo
// file is the two sides of a call (left: the customer, Genesys's "external"; right: the agent, "internal"); a mono file
// is the customer only, with silence for the agent. Sent as PCMU in 200 ms frames, as Genesys sends it.

import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import {
    StreamDuration,
    ulawFromL16Sample,
    type MediaParameter,
    type MediaParameters,
    type MediaSource,
    type MediaSourceState,
} from '../../src/audiohook';

const RATE = 8000;
const FRAME_MS = 200;
const FRAME_SAMPLES = (RATE * FRAME_MS) / 1000;

type Wav = { external: Int16Array; internal: Int16Array };

// Reads the "fmt " and "data" chunks; anything else in the file is skipped
export const readWav = (path: string): Wav => {
    const buf = readFileSync(path);
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`${path} is not a WAV file`);
    let channels = 0;
    let rate = 0;
    let bits = 0;
    let data: Buffer | null = null;
    for (let at = 12; at + 8 <= buf.length;) {
        const id = buf.toString('ascii', at, at + 4);
        const size = buf.readUInt32LE(at + 4);
        if (id === 'fmt ') {
            channels = buf.readUInt16LE(at + 10);
            rate = buf.readUInt32LE(at + 12);
            bits = buf.readUInt16LE(at + 22);
        } else if (id === 'data') {
            data = buf.subarray(at + 8, at + 8 + size);
        }
        at += 8 + size + (size % 2);
    }
    if (!data || rate !== RATE || bits !== 16 || (channels !== 1 && channels !== 2)) {
        throw new Error(`${path} must be 8000 Hz 16-bit PCM, mono or stereo (it is ${rate} Hz, ${bits}-bit, ${channels} channels)`);
    }
    const frames = Math.floor(data.length / (2 * channels));
    const external = new Int16Array(frames);
    const internal = new Int16Array(frames);
    for (let i = 0; i < frames; i += 1) {
        external[i] = data.readInt16LE(i * 2 * channels);
        if (channels === 2) internal[i] = data.readInt16LE(i * 4 + 2);
    }
    return { external, internal };
};

class WavMediaSource extends EventEmitter implements MediaSource {
    readonly offeredMedia: MediaParameters = [
        { type: 'audio', format: 'PCMU', channels: ['external', 'internal'], rate: RATE },
        { type: 'audio', format: 'PCMU', channels: ['external'], rate: RATE },
        { type: 'audio', format: 'PCMU', channels: ['internal'], rate: RATE },
    ];
    selectedMedia: MediaParameter | null = null;
    state: MediaSourceState = 'PREPARING';
    private pos = 0;
    private pausedAt = 0;
    private timer: NodeJS.Timeout | null = null;

    constructor(private readonly wav: Wav) {
        super();
    }

    get position(): StreamDuration {
        return StreamDuration.fromSamples(this.pos, RATE);
    }

    startStreaming(selectedMedia: MediaParameter | null, _discardTo?: StreamDuration, startPaused?: boolean): void {
        this.selectedMedia = selectedMedia;
        this.state = startPaused ? 'PAUSED' : 'STREAMING';
        if (startPaused) this.emit('paused');
        const total = this.wav.external.length;
        const tick = () => {
            const count = Math.min(FRAME_SAMPLES, total - this.pos);
            if (this.state === 'STREAMING' && this.selectedMedia && count > 0) {
                const sides = this.selectedMedia.channels.map((c) => (c === 'external' ? this.wav.external : this.wav.internal));
                const frame = new Uint8Array(count * sides.length);
                for (let i = 0; i < count; i += 1) {
                    sides.forEach((side, c) => (frame[i * sides.length + c] = ulawFromL16Sample(side[this.pos + i] ?? 0)));
                }
                this.emit('audio', frame);
            }
            this.pos += count;
            if (this.pos >= total) this.end();
        };
        setImmediate(tick);
        this.timer = setInterval(tick, FRAME_MS);
    }

    private end(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        if (this.state !== 'END' && this.state !== 'CLOSED') {
            this.state = 'END';
            this.emit('end', this.position);
        }
    }

    async close(): Promise<void> {
        this.end();
        if (this.state !== 'CLOSED') {
            this.state = 'CLOSED';
            this.emit('closed');
        }
        this.removeAllListeners();
    }

    pause(): void {
        if (this.state === 'STREAMING') {
            this.state = 'PAUSED';
            this.pausedAt = this.pos;
        }
        if (this.state === 'PAUSED') this.emit('paused');
    }

    resume(): void {
        if (this.state !== 'PAUSED') return;
        this.state = 'STREAMING';
        this.emit('resumed', StreamDuration.fromSamples(this.pausedAt, RATE), StreamDuration.fromSamples(this.pos - this.pausedAt, RATE));
    }
}

export const createWavMediaSource = (path: string): MediaSource => new WavMediaSource(readWav(path));
