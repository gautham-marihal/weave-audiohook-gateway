// Chooses the audio format from what Genesys offers in "open". The server session then picks the first entry of the
// returned list, so the order here is the preference:
//   1. PCMU at 8000 Hz with exactly the channels this connection listens to (in either order),
//   2. any other PCMU at 8000 Hz,
//   3. if no PCMU is offered at all, the offers unchanged, so the session still opens and the record shows the choice.

import type { MediaChannel, MediaParameter, MediaParameters } from './audiohook/protocol';
import type { Speakers } from './connections';

// The channels each speakers setting listens to. external is the customer, internal the agent.
export const CHANNELS_FOR: Record<Speakers, readonly MediaChannel[]> = {
    both: ['external', 'internal'],
    customer: ['external'],
    agent: ['internal'],
};

const sameChannels = (a: readonly MediaChannel[], b: readonly MediaChannel[]): boolean =>
    a.length === b.length && a.every((c) => b.includes(c));

const isPcmu8k = (m: MediaParameter): boolean => m.type === 'audio' && m.format === 'PCMU' && m.rate === 8000;

export const chooseMedia = (offered: MediaParameters, speakers: Speakers): MediaParameters => {
    const wanted = CHANNELS_FOR[speakers];
    const pcmu = offered.filter(isPcmu8k);
    const matching = pcmu.filter((m) => sameChannels(m.channels, wanted));
    const ordered = [...matching, ...pcmu.filter((m) => !matching.includes(m))];
    return ordered.length ? ordered : offered;
};
