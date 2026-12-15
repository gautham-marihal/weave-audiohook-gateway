// Finds where each speaker starts and stops talking, because gpt-live-transcribe has no turn detection of its own:
// OpenAI's guide says to detect the end of speech on our side and then commit the audio buffer.
//
// It works on short windows of one speaker's audio. A turn starts after a few loud windows in a row, and includes a
// little audio from just before, so the first syllable is not cut. It ends after a stretch of quiet, or when it
// reaches the longest allowed turn (then the next turn starts at once). Only audio inside a turn is sent to OpenAI:
// silence costs money and gives no words.

import { levelDbfs } from './audio';

export type TurnSettings = {
    // Length of one analysis window
    windowMs: number;
    // A window at least this loud counts as speech
    speechDbfs: number;
    // Loud windows in a row needed to start a turn
    startWindows: number;
    // Quiet needed to end a turn
    endSilenceMs: number;
    // Longest turn before it is committed and a new one starts
    maxTurnMs: number;
    // Audio from before the start that is included in the turn
    preRollMs: number;
};

export const DEFAULT_TURNS: TurnSettings = {
    windowMs: 20,
    speechDbfs: -42,
    startWindows: 3,
    endSilenceMs: 700,
    maxTurnMs: 15000,
    preRollMs: 300,
};

export type TurnAction =
    // A turn starts; `at` is the call time of its first audio, in seconds
    | { kind: 'start'; at: number }
    // Audio that belongs to the current turn
    | { kind: 'audio'; samples: Int16Array }
    // The current turn is over
    | { kind: 'end' };

type Window = { samples: Int16Array; at: number };

export class TurnGate {
    private speaking = false;
    private loudRun = 0;
    private quietMs = 0;
    private turnMs = 0;
    private readonly preRoll: Window[] = [];
    private readonly preRollWindows: number;

    constructor(private readonly settings: TurnSettings = DEFAULT_TURNS) {
        this.preRollWindows = Math.max(0, Math.round(settings.preRollMs / settings.windowMs));
    }

    get inTurn(): boolean {
        return this.speaking;
    }

    // One window of audio and the call time it starts at
    push(samples: Int16Array, at: number): TurnAction[] {
        const s = this.settings;
        const loud = levelDbfs(samples) >= s.speechDbfs;

        if (!this.speaking) {
            this.loudRun = loud ? this.loudRun + 1 : 0;
            this.preRoll.push({ samples, at });
            if (this.preRoll.length > this.preRollWindows + s.startWindows) this.preRoll.shift();
            if (this.loudRun < s.startWindows) return [];

            const windows = this.preRoll.splice(0);
            this.speaking = true;
            this.quietMs = 0;
            this.turnMs = windows.length * s.windowMs;
            return [{ kind: 'start', at: windows[0]?.at ?? at }, ...windows.map((w) => ({ kind: 'audio' as const, samples: w.samples }))];
        }

        const actions: TurnAction[] = [];
        if (this.turnMs >= s.maxTurnMs) {
            // Long turn: commit what there is and carry straight on in a new turn
            actions.push({ kind: 'end' }, { kind: 'start', at });
            this.turnMs = 0;
        }
        actions.push({ kind: 'audio', samples });
        this.turnMs += s.windowMs;
        this.quietMs = loud ? 0 : this.quietMs + s.windowMs;
        if (this.quietMs >= s.endSilenceMs) actions.push(...this.end());
        return actions;
    }

    // Ends the current turn, if any (on pause and at the end of the call)
    flush(): TurnAction[] {
        this.preRoll.length = 0;
        this.loudRun = 0;
        return this.speaking ? this.end() : [];
    }

    private end(): TurnAction[] {
        this.speaking = false;
        this.loudRun = 0;
        this.quietMs = 0;
        this.turnMs = 0;
        return [{ kind: 'end' }];
    }
}
