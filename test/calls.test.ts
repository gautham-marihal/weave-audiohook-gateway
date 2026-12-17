// The call store behind the agent's page: what a page sees as a call is transcribed, and the notes after it ends.
// Notes writing is replaced; the words are made up for the test.

import { randomUUID } from 'crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CallStore, type CallUpdate } from '../src/calls';
import type { Notes, TranscriptLine } from '../src/notes';
import type { TranscriptBody } from '../src/transcribe/call';

const notes: Notes = { headline: 'h', summary: 's', reason: null, nextSteps: [], promises: [] };
const quiet = { warn: vi.fn(), error: vi.fn() };

const setup = (writeNotes?: (lines: TranscriptLine[]) => Promise<Notes>, retentionMs = 60_000) => {
    const store = new CallStore({ writeNotes, retentionMs, log: quiet });
    const conversationId = randomUUID();
    const session =
        (sessionId = randomUUID()) =>
        (body: TranscriptBody) =>
            store.add({ sessionId, conversationId, ...body } as never);
    const updates: CallUpdate[] = [];
    store.subscribe(conversationId, (u) => updates.push(u));
    return { store, conversationId, session, updates };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
    vi.useRealTimers();
});

describe('call store', () => {
    test('nothing is known about a call until its audio arrives', () => {
        const { store } = setup();
        expect(store.view(randomUUID())).toBeNull();
    });

    test('a page sees lines form, finish and keep their order by time', () => {
        const { store, conversationId, session, updates } = setup();
        const s = session();
        s({ kind: 'started', at: 0, speakers: ['customer', 'agent'] });
        s({ kind: 'line', lineId: '1', speaker: 'agent', at: 6, text: 'How can I', final: false });
        s({ kind: 'line', lineId: '0', speaker: 'customer', at: 2, text: 'Hello', final: true });
        s({ kind: 'line', lineId: '1', speaker: 'agent', at: 6, text: 'How can I help?', final: true });

        const view = store.view(conversationId);
        expect(view).toMatchObject({ status: 'live', speakers: ['customer', 'agent'], notes: { status: 'waiting' } });
        expect(view?.lines.map((l) => [l.text, l.final])).toEqual([
            ['Hello', true],
            ['How can I help?', true],
        ]);
        expect(updates.map((u) => u.type)).toEqual(['state', 'notes', 'line', 'line', 'line']);
    });

    test('a line that ends with no words disappears, and a lost turn leaves a mark', () => {
        const { store, conversationId, session, updates } = setup();
        const s = session();
        s({ kind: 'started', at: 0, speakers: ['customer'] });
        s({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: 'um', final: false });
        s({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: '', final: true });
        s({ kind: 'line', lineId: '1', speaker: 'customer', at: 3, text: 'so the', final: false });
        s({ kind: 'lost', lineId: '1', speaker: 'customer', at: 3, reason: 'openai-error' });

        const view = store.view(conversationId);
        expect(view?.lines).toEqual([]);
        expect(view?.marks).toEqual([{ kind: 'lost', at: 3, speaker: 'customer' }]);
        expect(updates.filter((u) => u.type === 'unline')).toHaveLength(2);
    });

    test('pauses, resumes and gaps are marks, and move the call clock', () => {
        const { store, conversationId, session } = setup();
        const s = session();
        s({ kind: 'started', at: 0, speakers: ['customer', 'agent'] });
        s({ kind: 'paused', at: 10 });
        expect(store.view(conversationId)?.paused).toBe(true);
        s({ kind: 'resumed', at: 10, skippedSeconds: 30 });
        s({ kind: 'gap', at: 50, seconds: 2.5 });
        const view = store.view(conversationId);
        expect(view?.paused).toBe(false);
        expect(view?.at).toBe(52.5);
        expect(view?.marks.map((m) => m.kind)).toEqual(['paused', 'resumed', 'gap']);
    });

    test('when the call ends the notes are written from the final lines, in time order', async () => {
        const write = vi.fn(async () => notes);
        const { store, conversationId, session, updates } = setup(write);
        const s = session();
        s({ kind: 'started', at: 0, speakers: ['customer', 'agent'] });
        s({ kind: 'line', lineId: '1', speaker: 'agent', at: 5, text: 'Sure.', final: true });
        s({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: 'Can you help?', final: true });
        s({ kind: 'line', lineId: '2', speaker: 'customer', at: 9, text: 'Thanks and', final: false });
        s({ kind: 'ended', at: 12 });

        expect(store.view(conversationId)?.notes).toEqual({ status: 'writing' });
        await settle();
        expect(write).toHaveBeenCalledTimes(1);
        expect(write.mock.calls[0]).toEqual([
            [
                { id: expect.stringMatching(/\/0$/), speaker: 'customer', at: 1, text: 'Can you help?' },
                { id: expect.stringMatching(/\/1$/), speaker: 'agent', at: 5, text: 'Sure.' },
            ],
        ]);
        expect(store.view(conversationId)).toMatchObject({ status: 'ended', at: 12, notes: { status: 'ready', notes } });
        expect(updates.filter((u) => u.type === 'notes').map((u) => (u.type === 'notes' ? u.notes.status : ''))).toEqual([
            'waiting',
            'writing',
            'ready',
        ]);
    });

    test('a call with nothing said gets no notes, and with notes off says so', () => {
        const a = setup(async () => notes);
        const only = a.session();
        only({ kind: 'started', at: 0, speakers: ['customer'] });
        only({ kind: 'ended', at: 3 });
        expect(a.store.view(a.conversationId)?.notes).toEqual({ status: 'none' });

        const b = setup(undefined);
        const s = b.session();
        s({ kind: 'started', at: 0, speakers: ['customer'] });
        s({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: 'Hello', final: true });
        s({ kind: 'ended', at: 3 });
        expect(b.store.view(b.conversationId)?.notes).toEqual({ status: 'off' });
    });

    test('failed notes say why, can be written again, and are logged without content', async () => {
        const write = vi
            .fn()
            .mockRejectedValueOnce(Object.assign(new Error('OpenAI refused the notes request (HTTP 500)'), { detail: '500' }))
            .mockResolvedValueOnce(notes);
        const { store, conversationId, session } = setup(write);
        const s = session();
        s({ kind: 'started', at: 0, speakers: ['customer'] });
        s({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: 'secret words', final: true });
        expect(store.retryNotes(conversationId)).toBe(false);
        s({ kind: 'ended', at: 3 });
        await settle();
        expect(store.view(conversationId)?.notes).toEqual({ status: 'failed', problem: 'OpenAI refused the notes request (HTTP 500)' });
        expect(quiet.warn).toHaveBeenCalledWith(expect.objectContaining({ conversationId, detail: '500' }), 'notes could not be written');
        expect(JSON.stringify(quiet.warn.mock.calls)).not.toContain('secret words');

        expect(store.retryNotes(conversationId)).toBe(true);
        await settle();
        expect(store.view(conversationId)?.notes).toEqual({ status: 'ready', notes });
        expect(store.retryNotes(conversationId)).toBe(false);
    });

    test('a call with two sessions stays live until both end; their lines do not collide', () => {
        const { store, conversationId, session } = setup(async () => notes);
        const first = session();
        const second = session();
        first({ kind: 'started', at: 0, speakers: ['customer'] });
        second({ kind: 'started', at: 0, speakers: ['agent'] });
        first({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: 'A', final: true });
        second({ kind: 'line', lineId: '0', speaker: 'agent', at: 2, text: 'B', final: true });
        first({ kind: 'ended', at: 5 });
        expect(store.view(conversationId)).toMatchObject({ status: 'live', speakers: ['customer', 'agent'] });
        expect(store.view(conversationId)?.lines.map((l) => l.text)).toEqual(['A', 'B']);
        second({ kind: 'ended', at: 6 });
        expect(store.view(conversationId)?.status).toBe('ended');
    });

    test("a later session's times continue the call's timeline, and the call is paused while any session is", () => {
        vi.useFakeTimers({ now: 1_000_000 });
        const { store, conversationId, session } = setup(async () => notes);
        const first = session();
        const second = session();
        first({ kind: 'started', at: 0, speakers: ['customer', 'agent'] });
        first({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: 'first', final: true });
        first({ kind: 'paused', at: 2 });
        vi.setSystemTime(1_000_000 + 300_000);
        // Genesys opened a second session 5 minutes in; its own clock starts at 0
        second({ kind: 'started', at: 0, speakers: ['customer', 'agent'] });
        second({ kind: 'line', lineId: '0', speaker: 'agent', at: 0.5, text: 'second', final: true });
        const view = store.view(conversationId)!;
        expect(view.lines.map((l) => [l.text, l.at])).toEqual([
            ['first', 1],
            ['second', 300.5],
        ]);
        expect(view.paused).toBe(true);
        first({ kind: 'ended', at: 3 });
        expect(store.view(conversationId)?.paused).toBe(false);
        second({ kind: 'ended', at: 10 });
        expect(store.view(conversationId)).toMatchObject({ status: 'ended', at: 310 });
    });

    test('notes started for an earlier end never replace newer ones', async () => {
        const answers: ((n: Notes) => void)[] = [];
        const { store, conversationId, session } = setup(() => new Promise<Notes>((resolve) => answers.push(resolve)));
        const first = session();
        first({ kind: 'started', at: 0, speakers: ['customer'] });
        first({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: 'first', final: true });
        first({ kind: 'ended', at: 2 });
        const second = session();
        second({ kind: 'started', at: 0, speakers: ['customer'] });
        second({ kind: 'line', lineId: '0', speaker: 'customer', at: 1, text: 'second', final: true });
        second({ kind: 'ended', at: 2 });
        answers[1]?.({ ...notes, headline: 'newer' });
        await settle();
        answers[0]?.({ ...notes, headline: 'older' });
        await settle();
        expect(store.view(conversationId)?.notes).toMatchObject({ status: 'ready', notes: { headline: 'newer' } });
    });

    test('a conversation id in capitals finds the same call', () => {
        const store = new CallStore({ retentionMs: 60_000, log: quiet });
        const id = randomUUID();
        store.add({ sessionId: randomUUID(), conversationId: id.toUpperCase(), kind: 'started', at: 0, speakers: ['customer'] });
        expect(store.view(id)?.conversationId).toBe(id);
    });

    test('an ended call is forgotten after the retention time', () => {
        vi.useFakeTimers();
        const { store, conversationId, session } = setup(undefined, 1000);
        const s = session();
        s({ kind: 'started', at: 0, speakers: ['customer'] });
        s({ kind: 'ended', at: 1 });
        vi.advanceTimersByTime(999);
        expect(store.view(conversationId)).not.toBeNull();
        vi.advanceTimersByTime(1);
        expect(store.view(conversationId)).toBeNull();
        expect(store.size).toBe(0);
    });

    test('unsubscribing stops updates, and a failing listener does not stop the others', () => {
        const { store, conversationId, session, updates } = setup();
        const off = store.subscribe(conversationId, () => {
            throw new Error('page gone');
        });
        const s = session();
        s({ kind: 'started', at: 0, speakers: ['customer'] });
        expect(updates.length).toBe(2);
        expect(quiet.error).toHaveBeenCalledWith(expect.anything(), 'a page listener failed');
        off();
        s({ kind: 'paused', at: 1 });
        expect(updates.length).toBe(4);
    });
});
