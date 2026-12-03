import { describe, expect, it } from 'bun:test';
import { runEntrypoint } from '../src/entrypoint';
import type { EntrypointOptions } from '../src/entrypoint';
import type { AdapterRequest, AdapterResult, HostAdapter } from '../src/adapters/types';
import { ProviderThreadStore } from '../src/provider-thread';
import type { ConfigSnapshot, FetchLike } from '../src/config-client';
import { makeSnapshot, TEST_CONSUMER, TEST_RUNTIME_KEY } from './fixtures';
import { makeTempDir } from './remote-fixtures';

/**
 * `P4` context handoff across hosts — the exact scenario the delta block exists for.
 *
 *   A (turns 1–3) → B (turns 4–5) → back to A (turn 6)
 *
 * A still has its native session from turn 3, so the tempting optimisation is "the provider already
 * knows everything". It does not: it has never seen what B did. The prompt must carry turns 4–5, and
 * A must keep resuming its own session — both at once.
 *
 * This test fails if the delta is gated on "no existing session" (the bug it was written for).
 */

const PROMPT = 'Implement the host runtime.';

function accepted(request: AdapterRequest[], extra: Partial<AdapterResult> = {}): HostAdapter {
    return {
        name: 'stub',
        async run(req: AdapterRequest): Promise<AdapterResult> {
            request.push(req);
            return {
                adapter: 'stub', command: null, ok: true, exitCode: 0,
                stdout: 'done\nOUTCOME: PASS\n', stderr: '', durationMs: 5,
                timedOut: false, blocked: false, dry: true,
                ...extra,
            };
        },
    };
}

/** Control plane that serves the snapshot, observations, and the AppThread turn log. */
/**
 * Turns use the REAL `turnDto` shape (`workerId`/`outcome`/`resultSummary`, no `role`/`content`).
 * The earlier fake here returned an invented `{role, content}` shape, which is why `P4` looked green
 * while every real delta rendered empty — the fake was validating the client against itself.
 */
function harness(snapshot: ConfigSnapshot, turns: Array<{ seq: number; workerId?: string; outcome?: string; resultSummary?: string }>) {
    const appThreadCalls: Array<{ method: string; url: string; body: any }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.includes('config-snapshot')) {
            return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json', etag: snapshot.version } });
        }
        if (url.includes('/app-threads')) {
            appThreadCalls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : null });
            if (method === 'GET') {
                const afterSeq = Number(/afterSeq=(\d+)/.exec(url)?.[1] ?? 0);
                const list = turns.filter((t) => t.seq > afterSeq);
                // The route answers `{ threadId, turns }`.
                return new Response(JSON.stringify({ threadId: 'trace-cross', turns: list }), { status: 200 });
            }
            if (method === 'PUT') return new Response(JSON.stringify({ ok: true }), { status: 200 });
            return new Response(JSON.stringify({ ok: true, created: true }), { status: 201 });
        }
        if (method === 'POST' && url.endsWith('/observations')) {
            const sent = JSON.parse(String(init?.body)) as Record<string, any>;
            return new Response(JSON.stringify({ ok: true, created: true, observation: { ...sent, receivedAt: '2026-11-17T00:00:01.000Z' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 });
    };
    return { fetchImpl, appThreadCalls };
}

describe('P4 delta handoff across hosts', () => {
    it('A→B→A: A keeps its session AND receives B\'s turns as delta', async () => {
        const cache = makeTempDir('hr-p4-delta-');
        try {
            const snapshot = await makeSnapshot();
            // Seed: this runtime already ran turns 1-3 in a native session.
            const threads = new ProviderThreadStore({ cacheDir: cache.dir });
            threads.setSession('trace-cross', TEST_RUNTIME_KEY, 'chat-from-turn3');
            threads.markSynced('trace-cross', TEST_RUNTIME_KEY, 3);

            // The thread holds 1-3 (A's own work) plus 4-5 (written by host B).
            const { fetchImpl, appThreadCalls } = harness(snapshot, [
                { seq: 1, workerId: 'w1', outcome: 'PASS', resultSummary: 'own turn' },
                { seq: 2, workerId: 'w1', outcome: 'PASS', resultSummary: 'own turn' },
                { seq: 3, workerId: 'w1', outcome: 'PASS', resultSummary: 'own turn' },
                { seq: 4, workerId: 'w-from-B', outcome: 'PASS', resultSummary: 'done by B' },
                { seq: 5, workerId: 'w-from-B', outcome: 'PASS', resultSummary: 'done by B' },
            ]);

            const requests: AdapterRequest[] = [];
            await runEntrypoint({
                baseUrl: 'http://cp.test',
                authToken: 'tok',
                authKind: 'host',
                consumer: TEST_CONSUMER,
                runtimeKey: TEST_RUNTIME_KEY,
                prompt: PROMPT,
                flowId: 'that-tinh-tran',
                workerId: 'worker-build',
                maxSteps: 1,
                traceId: 'trace-cross',
                fetchImpl,
                adapterOverride: accepted(requests),
                providerThreads: threads,
                appThread: true,
                env: { PATH: '' },
                homeDir: '/nonexistent',
                log: () => undefined,
                sleepImpl: async () => undefined,
                cacheDir: cache.dir,
                bufferDir: `${cache.dir}/obs`,
            } as EntrypointOptions);

            expect(requests).toHaveLength(1);
            // It still resumes A's own session...
            expect(requests[0].sessionId).toBe('chat-from-turn3');
            // ...AND carries exactly B's turns 4-5, not A's 1-3 (already consumed).
            expect(requests[0].prompt).toContain('## Prior turns (delta)');
            expect(requests[0].prompt).toContain('w-from-B');
            expect(requests[0].prompt).not.toContain('own turn');

            // The read was scoped to what A had not seen.
            expect(appThreadCalls.some((c) => c.method === 'GET' && c.url.includes('afterSeq=3'))).toBe(true);
        } finally {
            cache.cleanup();
        }
    });

    it('a run that only ever executed here gets no delta (no duplicate turns)', async () => {
        const cache = makeTempDir('hr-p4-delta-');
        try {
            const snapshot = await makeSnapshot();
            const threads = new ProviderThreadStore({ cacheDir: cache.dir });
            threads.setSession('trace-solo', TEST_RUNTIME_KEY, 'chat-solo');
            threads.markSynced('trace-solo', TEST_RUNTIME_KEY, 2);

            const { fetchImpl } = harness(snapshot, [
                { seq: 1, workerId: 'w1', outcome: 'PASS', resultSummary: 'own turn' },
                { seq: 2, workerId: 'w1', outcome: 'PASS', resultSummary: 'own turn' },
            ]);

            const requests: AdapterRequest[] = [];
            await runEntrypoint({
                baseUrl: 'http://cp.test', authToken: 'tok', authKind: 'host',
                consumer: TEST_CONSUMER, runtimeKey: TEST_RUNTIME_KEY, prompt: PROMPT,
                flowId: 'that-tinh-tran', workerId: 'worker-build', maxSteps: 1,
                traceId: 'trace-solo', fetchImpl, adapterOverride: accepted(requests),
                providerThreads: threads, appThread: true,
                env: { PATH: '' }, homeDir: '/nonexistent', log: () => undefined,
                sleepImpl: async () => undefined, cacheDir: cache.dir, bufferDir: `${cache.dir}/obs`,
            } as EntrypointOptions);

            expect(requests[0].sessionId).toBe('chat-solo');
            // Everything is already in the native session: no delta block.
            expect(requests[0].prompt).not.toContain('Prior turns');
        } finally {
            cache.cleanup();
        }
    });
});
