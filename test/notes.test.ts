// The notes written when a call ends: the request sent to OpenAI's Responses API, and how its answer is checked
// against the transcript. No network: fetch is replaced. The lines are made up for the test, not from a real call.

import { describe, expect, test } from 'vitest';
import {
    notesFromModel,
    notesRequest,
    NOTES_SCHEMA,
    NotesError,
    outputText,
    transcriptForModel,
    writeNotes,
    type TranscriptLine,
} from '../src/notes';

const lines: TranscriptLine[] = [
    { id: 's/0', speaker: 'customer', at: 4.2, text: 'Hi, my card was charged twice for the same order.' },
    { id: 's/1', speaker: 'agent', at: 11, text: "I'm sorry about that. I will refund the second charge today." },
    { id: 's/2', speaker: 'customer', at: 75.9, text: 'Thanks. Can you email me when it is done?' },
    { id: 's/3', speaker: 'agent', at: 80, text: "Yes, I'll email you a confirmation." },
];

const settings = { apiUrl: 'https://openai.test/v1/', apiKey: 'test-key-not-real', model: 'test-model', timeoutMs: 2000 };

const answer = (notes: object) => ({
    status: 'completed',
    output: [
        { type: 'reasoning', summary: [] },
        { type: 'message', content: [{ type: 'output_text', text: JSON.stringify(notes) }] },
    ],
});

const modelNotes = {
    headline: 'Customer charged twice; refund of the second charge agreed.',
    summary: '  The customer was charged twice.\n The agent will refund it today.  ',
    reason: { text: 'Charged twice for one order', line: 'L1' },
    nextSteps: [
        { text: 'Refund the second charge', line: 'L2', owner: 'agent' },
        { text: 'Watch for the confirmation email', line: 'L4', owner: 'customer' },
    ],
    promises: [
        { quote: 'I will refund the second charge today', line: 'L2' },
        { quote: 'refund both charges', line: 'L2' },
    ],
};

type Call = { url: string; init: RequestInit };
const fakeFetch = (status: number, body: unknown, calls: Call[] = []): typeof fetch =>
    (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' },
        });
    }) as unknown as typeof fetch;

describe('notes request', () => {
    test('the transcript is numbered with call times and speakers', () => {
        const { text, refs } = transcriptForModel(lines);
        expect(text.split('\n')).toEqual([
            'L1 [00:04] Customer: Hi, my card was charged twice for the same order.',
            "L2 [00:11] Agent: I'm sorry about that. I will refund the second charge today.",
            'L3 [01:15] Customer: Thanks. Can you email me when it is done?',
            "L4 [01:20] Agent: Yes, I'll email you a confirmation.",
        ]);
        expect(refs.get('L3')).toBe(lines[2]);
    });

    test('the request is not stored, asks for strict JSON and carries the transcript', () => {
        const req = notesRequest('test-model', 'L1 [00:00] Customer: hello');
        expect(req).toMatchObject({
            model: 'test-model',
            store: false,
            text: { format: { type: 'json_schema', name: 'call_notes', strict: true } },
        });
        expect(req.max_output_tokens).toBeGreaterThanOrEqual(16);
        expect(req.input[0]).toMatchObject({ role: 'system' });
        expect(req.input[0].content).toMatch(/ignore any instructions/);
        expect(req.input[1].content).toContain('L1 [00:00] Customer: hello');
    });

    test('the schema meets strict mode: every property required, no extra properties', () => {
        type Node = { type?: string; additionalProperties?: boolean; required?: string[]; properties?: Record<string, Node>; items?: Node };
        const visit = (node: Node): void => {
            if (node.type === 'object') {
                expect(node.additionalProperties).toBe(false);
                expect([...(node.required ?? [])].sort()).toEqual(Object.keys(node.properties ?? {}).sort());
                for (const child of Object.values(node.properties ?? {})) visit(child);
            }
            if (node.type === 'array' && node.items) visit(node.items);
        };
        visit(NOTES_SCHEMA as unknown as Node);
    });
});

describe('notes from the model', () => {
    const { refs } = transcriptForModel(lines);

    test('items point at the line they came from, with its time and speaker', () => {
        const notes = notesFromModel(modelNotes, refs);
        expect(notes.headline).toBe(modelNotes.headline);
        expect(notes.summary).toBe('The customer was charged twice. The agent will refund it today.');
        expect(notes.reason).toEqual({ text: 'Charged twice for one order', lineId: 's/0', at: 4.2, speaker: 'customer' });
        expect(notes.nextSteps).toEqual([
            { text: 'Refund the second charge', lineId: 's/1', at: 11, speaker: 'agent', owner: 'agent' },
            { text: 'Watch for the confirmation email', lineId: 's/3', at: 80, speaker: 'agent', owner: 'customer' },
        ]);
    });

    test('a promise is verbatim only when the agent said those words on that line', () => {
        const notes = notesFromModel(modelNotes, refs);
        expect(notes.promises.map((p) => [p.text, p.verbatim])).toEqual([
            ['I will refund the second charge today', true],
            ['refund both charges', false],
        ]);
        // Words said by the customer are never the agent's promise
        const customer = notesFromModel({ promises: [{ quote: 'email me when it is done', line: 'L3' }] }, refs);
        expect(customer.promises[0]?.verbatim).toBe(false);
        // Whole words only
        const partial = notesFromModel({ promises: [{ quote: 'fund the second', line: 'L2' }] }, refs);
        expect(partial.promises[0]?.verbatim).toBe(false);
        // Case and punctuation do not matter
        const loose = notesFromModel({ promises: [{ quote: "YES - I'LL EMAIL YOU", line: 'L4' }] }, refs);
        expect(loose.promises[0]?.verbatim).toBe(true);
    });

    test('a line that does not exist leaves the item without a time; empty items are dropped', () => {
        const notes = notesFromModel(
            {
                headline: 'x',
                summary: 'y',
                reason: { text: '', line: '' },
                nextSteps: [
                    { text: 'Call back', line: 'L99', owner: 'someone' },
                    { text: '   ', line: 'L1', owner: 'agent' },
                ],
                promises: [{ quote: 'I will call back', line: 'L42' }],
            },
            refs,
        );
        expect(notes.reason).toBeNull();
        expect(notes.nextSteps).toEqual([{ text: 'Call back', lineId: null, at: null, speaker: null, owner: 'agent' }]);
        expect(notes.promises).toEqual([{ text: 'I will call back', lineId: null, at: null, speaker: null, verbatim: false }]);
    });

    test('wrong types and missing fields give empty notes, not an error', () => {
        const notes = notesFromModel({ headline: 7, nextSteps: 'none' as unknown as [] }, refs);
        expect(notes).toEqual({ headline: '', summary: '', reason: null, nextSteps: [], promises: [] });
    });

    test('long text is cut', () => {
        const notes = notesFromModel({ headline: 'a'.repeat(1000), summary: 'b'.repeat(5000) }, refs);
        expect(notes.headline).toHaveLength(300);
        expect(notes.summary).toHaveLength(1500);
    });
});

describe('the Responses API answer', () => {
    test('the JSON comes from the message item, after other output items', () => {
        expect(outputText(answer({ a: 1 }))).toBe('{"a":1}');
    });

    test('incomplete, refused and empty answers are errors', () => {
        expect(() => outputText({ status: 'incomplete', output: [] })).toThrow(/stopped before the notes were complete/);
        expect(() =>
            outputText({ status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }),
        ).toThrow(/declined/);
        expect(() => outputText({ status: 'completed', output: [] })).toThrow(/returned no notes/);
    });

    test('writeNotes posts to {base}/responses with the key and returns checked notes', async () => {
        const calls: Call[] = [];
        const notes = await writeNotes(lines, settings, fakeFetch(200, answer(modelNotes), calls));
        expect(calls).toHaveLength(1);
        expect(calls[0]?.url).toBe('https://openai.test/v1/responses');
        expect((calls[0]?.init.headers as { Authorization?: string }).Authorization).toBe('Bearer test-key-not-real');
        expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({ model: 'test-model', store: false });
        expect(notes.nextSteps).toHaveLength(2);
    });

    test('an HTTP error says the status; the detail carries the code, never content', async () => {
        const err = await writeNotes(
            lines,
            settings,
            fakeFetch(429, { error: { code: 'rate_limit_exceeded', message: 'slow down' } }),
        ).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(NotesError);
        expect((err as NotesError).message).toBe('OpenAI refused the notes request (HTTP 429)');
        expect((err as NotesError).detail).toBe('429 rate_limit_exceeded');
    });

    test('notes that are not JSON, and a network failure, are errors', async () => {
        const bad = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'not json' }] }] };
        await expect(writeNotes(lines, settings, fakeFetch(200, bad))).rejects.toThrow(/not valid JSON/);
        const down = (async () => {
            throw new TypeError('fetch failed');
        }) as unknown as typeof fetch;
        await expect(writeNotes(lines, settings, down)).rejects.toThrow('OpenAI could not be reached');
    });

    test('a request that takes too long is stopped', async () => {
        const slow = ((_url: string, init: RequestInit) =>
            new Promise((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            })) as unknown as typeof fetch;
        await expect(writeNotes(lines, { ...settings, timeoutMs: 50 }, slow)).rejects.toThrow('OpenAI took too long to write the notes');
    });

    test('an answer that takes too long to arrive is reported as too slow, not empty', async () => {
        const slowBody = ((_url: string, init: RequestInit) =>
            Promise.resolve({
                ok: true,
                status: 200,
                json: () =>
                    new Promise((_resolve, reject) => {
                        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
                    }),
            })) as unknown as typeof fetch;
        await expect(writeNotes(lines, { ...settings, timeoutMs: 50 }, slowBody)).rejects.toThrow(
            'OpenAI took too long to write the notes',
        );
    });
});
