import { describe, expect, it } from 'bun:test';

import { MailboxService } from '../src/modules/mailbox/mailbox.service.js';
import { PlatformError } from '../src/platform/registry/errors.js';

/**
 * `P2.1`–`P2.2` — passive mailbox contract.
 *
 * These tests run against `an inline fake store`. The Postgres store is exercised by the
 * database-gated suites; when no database is available those are skipped, so a green run here does
 * NOT prove the SQL. That debt is recorded as `P2.1-sql-verify`.
 */

const CONSUMER = 'mailbox-consumer';
const HOST_A = 'host-a:runtime-a';
const HOST_B = 'host-b:runtime-b';
const HOST_C = 'host-c:runtime-c';

const actorFor = (runtimeKey: string) => {
    const [hostId, runtimeId] = runtimeKey.split(':');
    return { kind: 'host', hostId, runtimeId, consumerId: CONSUMER };
};

const envelope = (dispatchId: number) => ({ envelope: { dispatchId }, signature: 'a'.repeat(64) });

async function makeService(): Promise<MailboxService> {
    const record: any = { id: CONSUMER, name: 'Mailbox', root: '/tmp/eso-mailbox', sdlcRoot: 'sdlc', schemaName: 'c_mailbox', status: 'ready', version: 1, storageMode: 'schema', materializedHash: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const rowsByConsumer = new Map<string, any[]>();
    const clone = (value: any) => structuredClone(value);
    const store: any = {
        getConsumer: async (id: string) => id === CONSUMER ? record : null,
        insertMailboxMessage: async (consumerId: string, message: any) => {
            const rows = rowsByConsumer.get(consumerId) ?? [];
            const existing = rows.find((row) => row.from_runtime_key === message.fromRuntimeKey && row.trace_id === message.traceId && String(row.dispatch_id) === String(message.dispatchId) && row.kind === message.kind);
            if (existing) return { message: clone(existing), created: false };
            const row = { msg_id: message.msgId, consumer_id: consumerId, from_runtime_key: message.fromRuntimeKey, to_runtime_key: message.toRuntimeKey, trace_id: message.traceId, dispatch_id: message.dispatchId, kind: message.kind, signed_envelope: clone(message.signedEnvelope ?? {}), status: 'pending', created_at: new Date().toISOString(), acked_at: null, ttl_at: message.ttlAt };
            rows.push(row); rowsByConsumer.set(consumerId, rows);
            return { message: clone(row), created: true };
        },
        listMailboxMessages: async (consumerId: string, toRuntimeKey: string, options: any = {}) => {
            const cap = Math.max(1, Math.min(Number(options.limit) || 100, 500));
            const status = options.status === undefined ? null : String(options.status);
            const now = Date.now();
            return (rowsByConsumer.get(consumerId) ?? [])
                .filter((row) => row.to_runtime_key === toRuntimeKey)
                .filter((row) => Date.parse(String(row.ttl_at)) > now)
                .filter((row) => status === null || row.status === status)
                .slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.msg_id).localeCompare(String(b.msg_id))).slice(0, cap).map(clone);
        },
        ackMailboxMessage: async (consumerId: string, toRuntimeKey: string, msgId: string) => {
            const row = (rowsByConsumer.get(consumerId) ?? []).find((item) => item.msg_id === msgId && item.to_runtime_key === toRuntimeKey);
            if (!row || row.status !== 'pending') return null;
            row.status = 'acked'; row.acked_at = new Date().toISOString();
            return clone(row);
        },
    };
    return new MailboxService(store);
}

const post = (service: MailboxService, overrides: any = {}) =>
    service.post(CONSUMER, {
        fromRuntimeKey: HOST_A,
        toRuntimeKey: HOST_B,
        traceId: 'trace-1',
        dispatchId: 1,
        kind: 'job',
        signedEnvelope: envelope(1),
        ...overrides,
    }, actorFor(overrides.fromRuntimeKey ?? HOST_A));

const codeOf = async (promise: Promise<unknown>): Promise<string> => {
    try {
        await promise;
        return 'NO_ERROR';
    } catch (error) {
        return error instanceof PlatformError ? String((error as any).code) : `OTHER:${String(error)}`;
    }
};

describe('mailbox service (P2.1/P2.2)', () => {
    it('stores a signed envelope and answers 202-shaped data', async () => {
        const service = await makeService();
        const result = await post(service);
        expect(result.created).toBe(true);
        expect(result.message.status).toBe('pending');
        expect(result.message.kind).toBe('job');
        expect(result.message.dispatchId).toBe(1);
        expect(result.message.signedEnvelope.signature).toBe('a'.repeat(64));
    });

    it('dedupes on (from, trace, dispatchId, kind) and reports created=false', async () => {
        const service = await makeService();
        const first = await post(service);
        const again = await post(service);
        expect(again.created).toBe(false);
        expect(again.message.msgId).toBe(first.message.msgId);
        const listed = await service.list(CONSUMER, { runtimeKey: HOST_B }, actorFor(HOST_B));
        expect(listed.items).toHaveLength(1);
    });

    it('does NOT collapse a job and its result: kind is part of the key', async () => {
        const service = await makeService();
        await post(service, { fromRuntimeKey: HOST_A, toRuntimeKey: HOST_B, kind: 'job' });
        const result = await service.post(CONSUMER, {
            fromRuntimeKey: HOST_B, toRuntimeKey: HOST_A, traceId: 'trace-1', dispatchId: 1,
            kind: 'result', signedEnvelope: envelope(1),
        }, actorFor(HOST_B));
        expect(result.created).toBe(true);
        const inbox = await service.list(CONSUMER, { runtimeKey: HOST_A }, actorFor(HOST_A));
        expect(inbox.items.map((item: any) => item.kind)).toEqual(['result']);
    });

    it('rejects kind outside the whitelist BEFORE insert (P2.2)', async () => {
        const service = await makeService();
        expect(await codeOf(post(service, { kind: 'JOB' }))).toBe('MAILBOX_INVALID');
        expect(await codeOf(post(service, { kind: 'result' }))).toBe('NO_ERROR');
        const listed = await service.list(CONSUMER, { runtimeKey: HOST_B }, actorFor(HOST_B));
        expect(listed.items).toHaveLength(1);
    });

    it('rejects a dispatchId that is a string rather than an integer', async () => {
        const service = await makeService();
        expect(await codeOf(post(service, { dispatchId: '1' }))).toBe('MAILBOX_INVALID');
        expect(await codeOf(post(service, { dispatchId: 0 }))).toBe('MAILBOX_INVALID');
        expect(await codeOf(post(service, { dispatchId: 1.5 }))).toBe('MAILBOX_INVALID');
    });

    it('refuses to post as another runtime when the caller holds a host token', async () => {
        const service = await makeService();
        const spoof = service.post(CONSUMER, {
            fromRuntimeKey: HOST_C, toRuntimeKey: HOST_B, traceId: 'trace-1', dispatchId: 1,
            kind: 'job', signedEnvelope: envelope(1),
        }, actorFor(HOST_A));
        expect(await codeOf(spoof)).toBe('AUTH_INVALID');
    });

    it('refuses to read another runtime inbox', async () => {
        const service = await makeService();
        await post(service);
        expect(await codeOf(service.list(CONSUMER, { runtimeKey: HOST_B }, actorFor(HOST_C)))).toBe('AUTH_INVALID');
    });

    it('acknowledges its own message and hides another runtime message as NOT_FOUND', async () => {
        const service = await makeService();
        const { message } = await post(service);
        expect(await codeOf(service.ack(CONSUMER, message.msgId, actorFor(HOST_C)))).toBe('MAILBOX_NOT_FOUND');
        const acked = await service.ack(CONSUMER, message.msgId, actorFor(HOST_B));
        expect(acked.status).toBe('acked');
        // ack is idempotent-enough: a second ack no longer matches `status='pending'`.
        expect(await codeOf(service.ack(CONSUMER, message.msgId, actorFor(HOST_B)))).toBe('MAILBOX_NOT_FOUND');
    });

    it('filters expired messages on read without deleting them', async () => {
        const service = await makeService();
        // A negative ttl is clamped to the default, so it cannot produce an expired row; a tiny ttl
        // plus a real wait is the only route through the public API.
        await post(service, { ttlMs: 5 });
        await new Promise((resolve) => setTimeout(resolve, 15));
        const listed = await service.list(CONSUMER, { runtimeKey: HOST_B }, actorFor(HOST_B));
        expect(listed.items).toHaveLength(0);
    });

    it('filters by status', async () => {
        const service = await makeService();
        const { message } = await post(service);
        await service.ack(CONSUMER, message.msgId, actorFor(HOST_B));
        const pending = await service.list(CONSUMER, { runtimeKey: HOST_B, status: 'pending' }, actorFor(HOST_B));
        const acked = await service.list(CONSUMER, { runtimeKey: HOST_B, status: 'acked' }, actorFor(HOST_B));
        expect(pending.items).toHaveLength(0);
        expect(acked.items).toHaveLength(1);
    });
});
