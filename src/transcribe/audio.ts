// Turns Genesys call audio into what OpenAI transcription sessions take: mono, signed 16-bit little-endian PCM at
// 24 kHz, sent as base64. Genesys sends 8 kHz; the AudioHook library already decodes PCMU to 16-bit per channel.

export const OPENAI_RATE = 24000;

// Linear interpolation from any whole-number input rate to OPENAI_RATE. It keeps its position between calls, so
// audio fed in frames of any size comes out as one continuous stream. Positions are whole numbers (in 1/OPENAI_RATE
// of an input sample), so no sample is gained or lost to rounding. Speech in a phone call has nothing above 4 kHz,
// so simple interpolation loses nothing the model needs.
export class Resampler {
    // Position of the next output sample, counted from the last sample of the previous call
    private next = 0;
    private last = 0;

    constructor(private readonly fromRate: number) {
        if (!Number.isInteger(fromRate) || fromRate <= 0) throw new RangeError(`Invalid sample rate ${fromRate}`);
    }

    push(input: Int16Array): Int16Array {
        const n = input.length;
        if (n === 0) return new Int16Array(0);
        const end = n * OPENAI_RATE;
        const out = new Int16Array(Math.max(0, Math.ceil((end - this.next) / this.fromRate)));
        let p = this.next;
        for (let k = 0; k < out.length; k += 1, p += this.fromRate) {
            const i = Math.floor(p / OPENAI_RATE);
            const a = i === 0 ? this.last : (input[i - 1] ?? 0);
            const b = input[i] ?? 0;
            out[k] = Math.round(a + ((b - a) * (p - i * OPENAI_RATE)) / OPENAI_RATE);
        }
        this.next = p - end;
        this.last = input[n - 1] ?? 0;
        return out;
    }
}

// Loudness of a block of samples in dB relative to full scale (0 is the loudest; silence is -Infinity)
export const levelDbfs = (samples: Int16Array): number => {
    if (samples.length === 0) return -Infinity;
    let sum = 0;
    for (const s of samples) sum += s * s;
    const rms = Math.sqrt(sum / samples.length);
    return rms === 0 ? -Infinity : 20 * Math.log10(rms / 32768);
};

// Base64 of the samples as little-endian bytes. Node runs on little-endian CPUs (x86-64 and ARM64).
export const pcmBase64 = (samples: Int16Array): string =>
    Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString('base64');
