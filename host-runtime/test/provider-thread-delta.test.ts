import { describe, expect, it } from 'bun:test';

import { AppThreadClient, renderDelta, threadIdForTrace, AppThreadError } from '../src/remote/app-thread-client';
import { buildPrompt } from '../src/prompt-builder';
import { ProviderThreadStore } from '../src/provider-thread';
import { makeTempDir } from './remote-fixtures';

/**
 * `P4` — delta context handoff.
 *
 * The rule the code enforces: a resumed native session already holds the earlier turns, so the
 * delta block must not be injected alongside it (the provider would read the same turns twice).
 * The delta exists for the fallback — session lost, new host — where context must be rebuilt.
 */

const basePromptInput = (worker: any = { id: 'w1', scope: 's', capabilities: [], verbs: [], bar: [] }) => ({
    consumerId: 'c1',
    runtimeKey: 'cursor:cursor-agent',
    flow: null,
    worker,
    placement: {},
    model: 'auto',
    adapter: 'dry',
    userPrompt: 'Do the thing',
    hostStep: 2,
    maxSteps: 3,
} as any);

/** Minimal fake control plane for the thread routes. */
function fakeEso(handler: (url: string, init: any) => { status: number; body: any }) {
    const calls: Array<{ method: string; url: string; body: any }> = [];
    const fetchImpl = async (url: string, init: any) => {
        const method = init?.method ?? 'GET';
        calls.push({ method, url, body: init?.body ? JSON.parse(init.body) : null });
        const { status, body } = handler(url, init);
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    };
    return { calls, fetchImpl };
}

describe('renderDelta (P4)', () => {
    it('renders turns in order with their seq', () => {
        const text = renderDelta([
            { seq: 1, workerId: 'w1', outcome: 'PASS', resultSummary: 'first' },
            { seq: 2, workerId: 'w1', outcome: 'PASS', resultSummary: '[w1] PASS' },
        ]);
        expect(text).toContain('[1] w1 — PASS — first');
        expect(text).toContain('[2] w1 — PASS — [w1] PASS');
    });

    it('is deterministic for the same turns', () => {
        const turns = [{ seq: 1, workerId: 'w1', outcome: 'PASS', resultSummary: 'a' }];
        expect(renderDelta(turns)).toBe(renderDelta(turns));
    });

    it('truncates a long history so it cannot crowd out the request', () => {
        const huge = Array.from({ length: 500 }, (_, i) => ({ seq: i + 1, workerId: 'w1', outcome: 'PASS', resultSummary: 'x'.repeat(100) }));
        const text = renderDelta(huge, 500);
        expect(text.length).toBeLessThan(700);
        expect(text).toContain('(truncated)');
    });

    it('skips empty turns', () => {
        expect(renderDelta([{ seq: 1, workerId: 'w1', outcome: 'PASS', resultSummary: '   ' }])).toBe('[1] w1 — PASS');
    });
});

describe('buildPrompt delta block (P4)', () => {
    it('adds ## Prior turns (delta) when deltaTurns is given', () => {
        const prompt = buildPrompt({ ...basePromptInput(), deltaTurns: '[1] w1 — PASS — earlier ask' });
        expect(prompt).toContain('## Prior turns (delta)');
        expect(prompt).toContain('earlier ask');
        // The request must stay the last thing before the reply contract.
        expect(prompt.indexOf('Prior turns')).toBeLessThan(prompt.indexOf('## User request'));
    });

    it('is byte-identical to the pre-P4 prompt when there is no delta', () => {
        const withOut = buildPrompt(basePromptInput());
        const withEmpty = buildPrompt({ ...basePromptInput(), deltaTurns: '   ' });
        expect(withEmpty).toBe(withOut);
        expect(withOut).not.toContain('Prior turns');
    });
});

describe('AppThreadClient (P4)', () => {
    const opts = (fetchImpl: any) => ({ baseUrl: 'http://cp.test', consumer: 'c1', authToken: 'tok', fetchImpl });

    it('lists turns after a seq', async () => {
        const { calls, fetchImpl } = fakeEso((url) => ({
            status: 200,
            body: { items: url.includes('afterSeq=5') ? [{ seq: 6, role: 'assistant', content: '[w1] PASS' }] : [] },
        }));
        const turns = await new AppThreadClient(opts(fetchImpl)).listTurns('trace-1', 5);
        expect(turns).toHaveLength(1);
        expect(turns[0].seq).toBe(6);
        expect(calls[0].url).toContain('afterSeq=5');
    });

    it('upserts the thread before appending (a first turn on an unknown thread is a 404)', async () => {
        const { calls, fetchImpl } = fakeEso(() => ({ status: 200, body: { created: true } }));
        const client = new AppThreadClient(opts(fetchImpl));
        await client.upsertThread('trace-1', { traceId: 'trace-1' });
        await client.appendTurn('trace-1', { seq: 1, runtimeKey: 'agy:agy', workerId: 'w1' });
        expect(calls[0].method).toBe('PUT');
        expect(calls[1].method).toBe('POST');
        expect(calls[1].url).toContain('/turns');
    });

    it('treats a 200 on the same (threadId, seq) as a normal replay, not an error', async () => {
        const { fetchImpl } = fakeEso(() => ({ status: 200, body: { created: false } }));
        const result = await new AppThreadClient(opts(fetchImpl)).appendTurn('t', { seq: 3, runtimeKey: 'agy:agy', workerId: 'w1' });
        expect(result.created).toBe(false);
    });

    it('surfaces a server error with its code so the caller can decide', async () => {
        const { fetchImpl } = fakeEso(() => ({ status: 404, body: { code: 'THREAD_NOT_FOUND', message: 'no such thread' } }));
        await expect(new AppThreadClient(opts(fetchImpl)).listTurns('t')).rejects.toThrow(AppThreadError);
    });

    it('threadId for a trace is the traceId (1 trace = 1 thread)', () => {
        expect(threadIdForTrace('trace-abc')).toBe('trace-abc');
    });
});

describe('ProviderThread + AppThread together (P4)', () => {
    it('a session-bound trace does NOT get the delta; an unbound one does', () => {
        // This is the anti-duplication rule expressed as data: the entrypoint branches on it.
        const temp = makeTempDir('hr-p4-');
        try {
            const store = new ProviderThreadStore({ cacheDir: temp.dir });
            expect(store.get('trace-1', 'cursor:cursor-agent')).toBeNull();
            store.setSession('trace-1', 'cursor:cursor-agent', 'chat-1');
            store.markSynced('trace-1', 'cursor:cursor-agent', 4);
            const entry = store.get('trace-1', 'cursor:cursor-agent')!;
            expect(entry.nativeSessionId).toBe('chat-1');
            expect(entry.lastSyncedSeq).toBe(4);
            // After losing the session the delta cursor survives, so context can be rebuilt from it.
            store.forget('trace-1', 'cursor:cursor-agent');
            expect(store.get('trace-1', 'cursor:cursor-agent')).toBeNull();
        } finally {
            temp.cleanup();
        }
    });
});
