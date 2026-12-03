import { describe, expect, it } from 'bun:test';

import { AppThreadService } from '../src/modules/threads/app-thread.service.js';
import { MemoryPlatformStore } from '../src/platform/registry/store.js';
import { PlatformError } from '../src/platform/registry/errors.js';

/**
 * `P2.3` — AppThread ledger.
 *
 * `seq` is host-issued, so the interesting properties are: a retried append is a no-op, turns read
 * back in `seq` order, and `afterSeq` is exclusive. These tests drive `MemoryPlatformStore`; the
 * Postgres path is covered by the debt item `P2-sql-verify`.
 */

const CONSUMER = 'thread-consumer';
const THREAD = 'thread-1';
const RUNTIME = 'host-a:runtime-a';

async function makeService(): Promise<AppThreadService> {
    const store = new MemoryPlatformStore();
    await store.insertConsumer({
        id: CONSUMER, name: 'Threads', root: '/tmp/eso-thread', sdlcRoot: 'sdlc', schemaName: 'c_thread',
        status: 'ready', version: 1, storageMode: 'schema', materializedHash: null,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    return new AppThreadService(store);
}

const codeOf = async (promise: Promise<unknown>): Promise<string> => {
    try {
        await promise;
        return 'NO_ERROR';
    } catch (error) {
        return error instanceof PlatformError ? String((error as any).code) : `OTHER:${String(error)}`;
    }
};

const turn = (seq: number, overrides: Record<string, unknown> = {}) => ({
    seq,
    runtimeKey: RUNTIME,
    workerId: 'worker-build',
    model: 'test-model',
    promptDigest: `digest-${seq}`,
    resultSummary: `summary ${seq}`,
    artifacts: [{ path: 'a.ts' }],
    outcome: 'PASS',
    ...overrides,
});

describe('app thread service (P2.3)', () => {
    it('creates a thread and appends turns in host-issued seq order', async () => {
        const service = await makeService();
        const thread = await service.upsertThread(CONSUMER, { threadId: THREAD, traceId: 'trace-1', title: 'T' });
        expect(thread.threadId).toBe(THREAD);
        expect(thread.traceId).toBe('trace-1');
        const first = await service.appendTurn(CONSUMER, THREAD, turn(1));
        const second = await service.appendTurn(CONSUMER, THREAD, turn(2));
        expect(first.created).toBe(true);
        expect(second.created).toBe(true);
        const listed = await service.listTurns(CONSUMER, THREAD, {});
        expect(listed.turns.map((item: any) => item.seq)).toEqual([1, 2]);
        expect(listed.turns[0].artifacts).toEqual([{ path: 'a.ts' }]);
    });

    it('treats a retried append as a no-op and echoes the stored turn', async () => {
        const service = await makeService();
        await service.upsertThread(CONSUMER, { threadId: THREAD, traceId: 'trace-1' });
        const first = await service.appendTurn(CONSUMER, THREAD, turn(1));
        const again = await service.appendTurn(CONSUMER, THREAD, turn(1, { resultSummary: 'different' }));
        expect(again.created).toBe(false);
        expect(again.turn.createdAt).toBe(first.turn.createdAt);
        // The stored summary wins: a retry does not rewrite history.
        expect(again.turn.resultSummary).toBe('summary 1');
        const listed = await service.listTurns(CONSUMER, THREAD, {});
        expect(listed.turns).toHaveLength(1);
    });

    it('afterSeq is exclusive and results ascend', async () => {
        const service = await makeService();
        await service.upsertThread(CONSUMER, { threadId: THREAD, traceId: 'trace-1' });
        for (const seq of [1, 2, 3]) await service.appendTurn(CONSUMER, THREAD, turn(seq));
        const after = await service.listTurns(CONSUMER, THREAD, { afterSeq: '1' });
        expect(after.turns.map((item: any) => item.seq)).toEqual([2, 3]);
        const beyond = await service.listTurns(CONSUMER, THREAD, { afterSeq: '3' });
        expect(beyond.turns).toHaveLength(0);
    });

    it('rejects a seq that is not a positive integer, and an unknown thread', async () => {
        const service = await makeService();
        await service.upsertThread(CONSUMER, { threadId: THREAD, traceId: 'trace-1' });
        expect(await codeOf(service.appendTurn(CONSUMER, THREAD, turn(1, { seq: '1' })))).toBe('THREAD_INVALID');
        expect(await codeOf(service.appendTurn(CONSUMER, THREAD, turn(1, { seq: 0 })))).toBe('THREAD_INVALID');
        expect(await codeOf(service.appendTurn(CONSUMER, 'missing', turn(1)))).toBe('THREAD_NOT_FOUND');
        expect(await codeOf(service.listTurns(CONSUMER, 'missing', {}))).toBe('THREAD_NOT_FOUND');
    });

    it('rejects a malformed runtimeKey and a non-array artifacts payload', async () => {
        const service = await makeService();
        await service.upsertThread(CONSUMER, { threadId: THREAD, traceId: 'trace-1' });
        expect(await codeOf(service.appendTurn(CONSUMER, THREAD, turn(1, { runtimeKey: 'nope' })))).toBe('THREAD_INVALID');
        expect(await codeOf(service.appendTurn(CONSUMER, THREAD, turn(1, { artifacts: 'x' as any })))).toBe('THREAD_INVALID');
    });
});
