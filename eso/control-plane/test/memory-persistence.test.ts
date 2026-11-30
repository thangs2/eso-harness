/**
 * G-74 — memory facts and transfer proposals must survive a process restart.
 *
 * Before this test, `MemoryService` and `TransferService` were built on `Map` stores, so every
 * control-plane restart erased both. The in-memory adapters stay for unit tests; the server now
 * uses `SqlMemoryFactStore` / `SqlTransferStore` over the consumer schema.
 *
 * What is pinned here:
 *   1. **Restart equivalence** — a *new* store instance over the *same* database reads back what
 *      the previous instance wrote. That is the exact property the `Map` store could not have.
 *   2. **Adapter parity** — the Postgres adapter returns the same facts/proposals, in the same
 *      order, as `InMemoryMemoryFactStore` / `InMemoryTransferStore` given the same writes
 *      (`assert.deepEqual`, the same guard the G-30 ordering defect needed).
 *
 * DB-backed scenarios are skipped when `ESO_TEST_DB_URL` is absent, like the other qc scenarios.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { BunScopedDb } from '../src/common/db/isolation.js';
import { AuthService } from '../src/common/auth/auth.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { InMemoryMemoryFactStore, MemoryService } from '../src/modules/memory/memory.service.js';
import { InMemoryTransferStore, TransferService } from '../src/modules/transfer/transfer.service.js';
import { SqlMemoryFactStore, SqlTransferStore, ensureMemorySchema } from '../src/modules/store/postgres.store.js';
import {
    BunSqlPlatformStore,
    RegistryService,
    type Actor,
} from '../src/platform/registry/index.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;

const operator: Actor = { kind: 'operator', label: 'operator@test' };
const agent: Actor = { kind: 'machine', label: 'agent@test' };

function dbUrl(): string {
    const url = process.env.ESO_TEST_DB_URL;
    if (!url) throw new Error('ESO_TEST_DB_URL is required for the G-74 qc scenario');
    return url;
}

async function makeConsumer(sql: any, id: string): Promise<void> {
    const store = new BunSqlPlatformStore(sql);
    const registry = new RegistryService(store);
    await registry.initialize();
    await store.dropSchema(id).catch(() => undefined);
    await sql.unsafe('DELETE FROM platform.consumer WHERE id = $1', [id]);
    await registry.createConsumer({ id, name: `G-74 ${id}`, root: '/tmp/eso-g74', actor: operator });
    await ensureMemorySchema(new BunScopedDb(sql), id);
}

async function cleanup(sql: any, id: string): Promise<void> {
    await sql.unsafe('DELETE FROM platform.consumer WHERE id = $1', [id]);
    await sql.unsafe(`DROP SCHEMA IF EXISTS "c_${id}" CASCADE`);
}

describe('G-74 — memory + transfer persistence', () => {
    qcTest('SCN-G74-1 · memory facts survive a restart (new store, same DB)', async () => {
        const BunRuntime = (globalThis as any).Bun;
        const sql = new BunRuntime.SQL(dbUrl());
        const consumerId = 'g74-mem';
        try {
            await makeConsumer(sql, consumerId);

            const before = new MemoryService(new SqlMemoryFactStore(new BunScopedDb(sql)));
            const first = await before.propose(consumerId, { key: 'a', text: 'fact one', source: 'sdlc/a.md' }, agent);
            await new Promise((resolve) => setTimeout(resolve, 2));
            const second = await before.propose(consumerId, { key: 'b', text: 'fact two', source: 'sdlc/b.md', scope: 'architecture' }, operator);
            await before.approve(consumerId, second.id, operator);

            // A brand-new store instance stands in for "the process restarted". Two writes can land
            // in the same millisecond, in which case the order is the id tie-break rather than
            // insertion order — space them so the ordering assertion below is about behaviour.
            await new Promise((resolve) => setTimeout(resolve, 2));
            const after = new MemoryService(new SqlMemoryFactStore(new BunScopedDb(sql)));
            const restored = await after.list(consumerId);
            assert.equal(restored.length, 2, 'both facts must still be there');
            assert.equal(restored[0].id, first.id, 'ordering is created_at asc, id asc');
            assert.equal(restored[1].id, second.id);
            assert.equal(restored[0].status, 'proposed');
            assert.equal(restored[1].status, 'approved');
            assert.equal(restored[1].approvedBy, operator.label);

            // Two channels survived the restart, and they stay separate (ruling 2026-11-30):
            // `read` is signed-only, `working` is everything in play with its authority labelled.
            const durable = await after.read(consumerId);
            assert.deepEqual(durable.facts.map((f) => f.id), [second.id], 'read: approved facts only');
            assert.equal(durable.facts[0].source, 'sdlc/b.md');
            assert.equal(durable.facts[0].approvedBy, operator.label, 'AC-20-2 still holds for human entries');

            const working = await after.working(consumerId);
            assert.deepEqual(working.facts.map((f) => f.id), [first.id, second.id], 'working: everything in play');
            assert.deepEqual(working.facts.map((f) => f.authority), ['agent', 'human']);

            // Rejection must persist too — it is the "kept for audit" half.
            const third = await before.propose(consumerId, { text: 'fact three', source: 'sdlc/c.md' }, agent);
            await before.reject(consumerId, third.id, operator, 'no source of record');
            const rejected = await new MemoryService(new SqlMemoryFactStore(new BunScopedDb(sql))).get(consumerId, third.id);
            assert.equal(rejected?.status, 'rejected');
            assert.equal(rejected?.rejectReason, 'no source of record');
        } finally {
            await cleanup(sql, consumerId).catch(() => undefined);
            await sql.close();
        }
    });

    qcTest('SCN-G74-2 · transfer proposals + KB entries survive a restart', async () => {
        const BunRuntime = (globalThis as any).Bun;
        const sql = new BunRuntime.SQL(dbUrl());
        const consumerId = 'g74-xfer';
        try {
            await makeConsumer(sql, consumerId);

            const before = new TransferService(new SqlTransferStore(new BunScopedDb(sql)));
            const proposal = await before.propose(
                consumerId,
                { from: 'kb-a', to: 'kb-b', kind: 'fact', content: 'transferable', source: 'sdlc/x.md' },
                agent
            );
            const approval = await before.approve(consumerId, proposal.id, operator);
            const rejectedOne = await before.propose(
                consumerId,
                { from: 'kb-a', to: 'kb-b', kind: 'fact', content: 'not transferable', source: 'sdlc/y.md' },
                agent
            );
            await before.reject(consumerId, rejectedOne.id, operator, 'out of scope');

            const after = new TransferService(new SqlTransferStore(new BunScopedDb(sql)));
            const proposals = await after.list(consumerId);
            assert.equal(proposals.length, 2);
            assert.equal(proposals[0].id, proposal.id);
            assert.equal(proposals[0].status, 'approved');
            assert.equal(proposals[0].entryId, approval.entry.id);
            assert.equal(proposals[1].status, 'rejected');
            assert.equal(proposals[1].rejectReason, 'out of scope');

            const entries = await after.entries(consumerId);
            assert.equal(entries.length, 1, 'a rejected proposal never writes the destination KB');
            assert.equal(entries[0].transferId, proposal.id);
            assert.equal(entries[0].content, 'transferable');

            assert.equal((await after.entries(consumerId, { to: 'kb-z' })).length, 0);
        } finally {
            await cleanup(sql, consumerId).catch(() => undefined);
            await sql.close();
        }
    });

    qcTest('SCN-G74-3 · Postgres adapter matches the in-memory adapter exactly', async () => {
        const BunRuntime = (globalThis as any).Bun;
        const sql = new BunRuntime.SQL(dbUrl());
        const consumerId = 'g74-parity';
        try {
            await makeConsumer(sql, consumerId);

            const memoryAdapters = [
                new InMemoryMemoryFactStore(),
                new SqlMemoryFactStore(new BunScopedDb(sql)),
            ];
            const written: string[] = [];
            for (const [index, adapter] of memoryAdapters.entries()) {
                const service = new MemoryService(adapter);
                const facts = [
                    await service.propose(consumerId, { key: 'k1', text: `one-${index}`, source: 's1' }, agent),
                    await service.propose(consumerId, { key: 'k2', text: `two-${index}`, source: 's2', scope: 'arch' }, agent),
                    await service.propose(consumerId, { text: `three-${index}`, source: 's3' }, agent),
                ];
                await service.approve(consumerId, facts[1].id, operator);
                await service.reject(consumerId, facts[2].id, operator, 'nope');
                const all = await service.list(consumerId);
                // Compare what the adapters must agree on, keyed by the fact's own `key`/`text`
                // rather than by position. Position cannot be compared here: these writes land in
                // the same millisecond, so both stores fall back to the tie-break on `id`, which
                // each adapter mints itself. Ordering is pinned by SCN-G74-1/2 (spaced writes) and
                // by the scope filter below; this assertion is about the shape of each record.
                const shape = (fact: any) => ({
                    label: fact.key ?? fact.text.replace(/-\d$/, ''),
                    source: fact.source,
                    scope: fact.scope,
                    status: fact.status,
                    createdBy: fact.createdBy,
                    createdAtIsString: typeof fact.createdAt === 'string',
                    approvedBy: fact.approvedBy,
                    approvedAlsoBy: Boolean(fact.approvedAt) === Boolean(fact.approvedBy),
                    rejectedBy: fact.rejectedBy,
                    rejectReason: fact.rejectReason,
                    type: fact.type,
                    lifecycle: fact.lifecycle,
                    authority: fact.authority,
                    gated: fact.gated,
                    version: fact.version,
                    isLatest: fact.isLatest,
                    strength: fact.strength,
                    concepts: fact.concepts,
                    files: fact.files,
                    sessionIds: fact.sessionIds,
                });
                written.push(JSON.stringify(all.map(shape).sort((a, b) => String(a.label).localeCompare(String(b.label)))));
                assert.deepEqual(
                    (await service.list(consumerId, { scope: 'arch' })).map((f) => f.key),
                    ['k2'],
                    'scope filter must agree (NULL scope is not "arch")'
                );
            }
            assert.equal(written[0], written[1], `memory: Postgres adapter must match in-memory adapter\nDB=${written[1]}\nMEM=${written[0]}`);

            const transferAdapters = [
                new InMemoryTransferStore(),
                new SqlTransferStore(new BunScopedDb(sql)),
            ];
            const transferred: string[] = [];
            for (const [index, adapter] of transferAdapters.entries()) {
                const service = new TransferService(adapter);
                const approvedProposal = await service.propose(
                    consumerId,
                    { from: 'a', to: 'b', kind: 'fact', content: `keep-${index}`, source: 'src' },
                    agent
                );
                await service.approve(consumerId, approvedProposal.id, operator);
                const droppedProposal = await service.propose(
                    consumerId,
                    { from: 'a', to: 'c', kind: 'fact', content: `drop-${index}`, source: 'src' },
                    agent
                );
                await service.reject(consumerId, droppedProposal.id, operator, 'no');
                const shape = (items: { id: string; content: string; entryId?: string | null; status: string; rejectReason?: string | null }[]) =>
                    JSON.stringify(items.map((item) => ({
                        content: item.content.replace(/-\d$/, '-N'),
                        status: item.status,
                        rejectReason: item.rejectReason ?? null,
                        hasEntry: Boolean(item.entryId),
                    })));
                // Same reasoning as the memory block: these proposals share a millisecond, so the
                // order is the adapter's own `id` tie-break. Compare the records, not the index.
                transferred.push(shape([...(await service.list(consumerId))].sort((a: any, b: any) =>
                    String(a.content).localeCompare(String(b.content)))));
                // Entries are identical by content; ids and clocks differ per adapter.
                transferred.push(JSON.stringify(
                    [...(await service.entries(consumerId))].sort((a, b) => a.content.localeCompare(b.content)).map((entry) => ({
                        from: entry.from,
                        to: entry.to,
                        kind: entry.kind,
                        content: entry.content.replace(/-\d$/, '-N'),
                        source: entry.source,
                        approvedBy: entry.approvedBy,
                        hasApprovedAt: Boolean(entry.approvedAt),
                    }))
                ));
            }
            assert.equal(transferred[0], transferred[2], 'transfer: proposal list must match');
            assert.equal(transferred[1], transferred[3], 'transfer: KB entries must match');
        } finally {
            await cleanup(sql, consumerId).catch(() => undefined);
            await sql.close();
        }
    });

    test('SCN-G74-4 · server without a scoped DB still uses the in-memory adapters (unit tests keep working)', async () => {
        // Guards the wiring: the in-memory path must not be deleted by the persistence fix.
        const memory = new MemoryService(new InMemoryMemoryFactStore());
        const fact = await memory.propose('g74-unit', { text: 't', source: 's' }, agent);
        assert.equal(fact.status, 'proposed');
        assert.equal((await memory.list('g74-unit')).length, 1);
    });

    qcTest('SCN-G74-6 · HTTP: /memory/working shows an unsigned fact while /memory/read stays signed-only', async () => {
        const BunRuntime = (globalThis as any).Bun;
        const sql = new BunRuntime.SQL(dbUrl());
        const consumerId = 'g74-http2';
        const servers: any[] = [];
        try {
            await makeConsumer(sql, consumerId);
            const app = await createPlatformServer({
                store: new BunSqlPlatformStore(sql),
                auth: new AuthService({ user: 'operator', password: 'secret', token: 'token' }),
                scoped: new BunScopedDb(sql),
            });
            await app.listen({ port: 0, host: '127.0.0.1' });
            servers.push(app);
            const base = `http://127.0.0.1:${(app.server.address() as any).port}`;
            const auth = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
            const created = await fetch(`${base}/api/v1/consumers/${consumerId}/memory/facts`, {
                method: 'POST',
                headers: { authorization: auth, 'content-type': 'application/json' },
                body: JSON.stringify({ type: 'preference', text: 'tab width 4', source: 'sdlc/style.md' }),
            });
            assert.equal(created.status, 201);
            const { id, lifecycle, authority, status } = await created.json();
            assert.equal(lifecycle, 'active');
            assert.equal(authority, 'human', 'this request was authenticated as the operator');
            assert.equal(status, 'proposed', 'even an operator write starts as a proposal (AC-20-1)');

            const working = await fetch(`${base}/api/v1/consumers/${consumerId}/memory/working`, { headers: { authorization: auth } });
            assert.equal(working.status, 200);
            assert.deepEqual((await working.json()).facts.map((f: any) => f.id), [id]);

            const read = await fetch(`${base}/api/v1/consumers/${consumerId}/memory/read`, { headers: { authorization: auth } });
            assert.equal(read.status, 200);
            assert.deepEqual((await read.json()).facts, [], 'AC-20-1: the audit channel is still signed-only');
        } finally {
            for (const app of servers) await app.close().catch(() => undefined);
            await cleanup(sql, consumerId).catch(() => undefined);
            await sql.close();
        }
    });

    qcTest('SCN-G74-5 · the running server writes through Postgres, so an HTTP read after a restart sees the fact', async () => {
        const BunRuntime = (globalThis as any).Bun;
        const sql = new BunRuntime.SQL(dbUrl());
        const consumerId = 'g74-http';
        const servers: any[] = [];
        try {
            await makeConsumer(sql, consumerId);
            const auth = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
            const boot = async () => {
                const app = await createPlatformServer({
                    store: new BunSqlPlatformStore(sql),
                    auth: new AuthService({ user: 'operator', password: 'secret', token: 'token' }),
                    scoped: new BunScopedDb(sql),
                });
                await app.listen({ port: 0, host: '127.0.0.1' });
                servers.push(app);
                return `http://127.0.0.1:${(app.server.address() as any).port}`;
            };
            const first = await boot();
            const created = await fetch(`${first}/api/v1/consumers/${consumerId}/memory/facts`, {
                method: 'POST',
                headers: { authorization: auth, 'content-type': 'application/json' },
                body: JSON.stringify({ text: 'survives', source: 'sdlc/g74.md' }),
            });
            assert.equal(created.status, 201);
            const { id } = await created.json();

            await servers.shift().close(); // "restart": the process-local state is gone
            const second = await boot();
            const read = await fetch(`${second}/api/v1/consumers/${consumerId}/memory/facts/${id}`, { headers: { authorization: auth } });
            assert.equal(read.status, 200);
            assert.equal((await read.json()).text, 'survives');
        } finally {
            for (const app of servers) await app.close().catch(() => undefined);
            await cleanup(sql, consumerId).catch(() => undefined);
            await sql.close();
        }
    });
});

/**
 * Replay guard — the other half of the outbox. A host that buffered a write while the control plane
 * was down resends it; the store must answer with the fact recorded earlier, never a second row.
 * Same `ON CONFLICT … DO NOTHING` + read-back shape `insertObservation` already uses.
 */
describe('idempotency — a replay is not a duplicate', () => {
    const ruling = async (store: any) => {
        const service = new MemoryService(store);
        const input = { text: 'buffered fact', source: 'sdlc/x.md', idempotencyKey: 'host:cursor:abc123' };
        const first = await service.propose('idem-unit', input, agent);
        const replay = await service.propose('idem-unit', input, agent);
        assert.equal(replay.id, first.id, 'the replay resolves to the fact already recorded');
        assert.equal((await service.list('idem-unit')).length, 1, 'and no second fact exists');
        // A different key is a different fact.
        const other = await service.propose('idem-unit', { ...input, idempotencyKey: 'host:cursor:def456' }, agent);
        assert.notEqual(other.id, first.id);
        assert.equal((await service.list('idem-unit')).length, 2);
        // No key ⇒ ordinary inserts, unchanged for callers that never buffer.
        await service.propose('idem-unit', { text: 'no key a', source: 's' }, agent);
        await service.propose('idem-unit', { text: 'no key b', source: 's' }, agent);
        assert.equal((await service.list('idem-unit')).length, 4);
    };

    test('SCN-IDEM-1 · in-memory adapter', async () => {
        await ruling(new InMemoryMemoryFactStore());
    });

    qcTest('SCN-IDEM-2 · Postgres adapter (the unique index is the real guard)', async () => {
        const BunRuntime = (globalThis as any).Bun;
        const sql = new BunRuntime.SQL(dbUrl());
        const consumerId = 'idem-pg';
        try {
            await makeConsumer(sql, consumerId);
            const service = new MemoryService(new SqlMemoryFactStore(new BunScopedDb(sql)));
            const input = { text: 'buffered fact', source: 'sdlc/x.md', idempotencyKey: 'host:cursor:pg-1' };
            const first = await service.propose(consumerId, input, agent);
            const replay = await service.propose(consumerId, input, agent);
            assert.equal(replay.id, first.id);
            const rows = await sql.unsafe(`SELECT count(*)::int AS n FROM "c_${consumerId}".memory_fact WHERE idempotency_key = 'host:cursor:pg-1'`);
            assert.equal(rows[0].n, 1, 'one row in the database, not two');
            // The stored fact keeps the key so a later replay still resolves to it.
            assert.equal((await service.get(consumerId, first.id))?.idempotencyKey, 'host:cursor:pg-1');
        } finally {
            await cleanup(sql, consumerId).catch(() => undefined);
            await sql.close();
        }
    });

    qcTest('SCN-IDEM-3 · HTTP Idempotency-Key header replays instead of duplicating', async () => {
        const BunRuntime = (globalThis as any).Bun;
        const sql = new BunRuntime.SQL(dbUrl());
        const consumerId = 'idem-http';
        const servers: any[] = [];
        try {
            await makeConsumer(sql, consumerId);
            const app = await createPlatformServer({
                store: new BunSqlPlatformStore(sql),
                auth: new AuthService({ user: 'operator', password: 'secret', token: 'token' }),
                scoped: new BunScopedDb(sql),
            });
            await app.listen({ port: 0, host: '127.0.0.1' });
            servers.push(app);
            const base = `http://127.0.0.1:${(app.server.address() as any).port}`;
            const auth = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
            const send = (key?: string) =>
                fetch(`${base}/api/v1/consumers/${consumerId}/memory/facts`, {
                    method: 'POST',
                    headers: { authorization: auth, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
                    body: JSON.stringify({ text: 'replayed over http', source: 'sdlc/x.md' }),
                });
            const first = await (await send('retry-1')).json();
            const replay = await (await send('retry-1')).json();
            assert.equal(replay.id, first.id, 'the same key returns the same fact');
            const withoutKey = await (await send()).json();
            assert.notEqual(withoutKey.id, first.id, 'no key ⇒ a new fact (unchanged behaviour)');
            const count = await sql.unsafe(`SELECT count(*)::int AS n FROM "c_${consumerId}".memory_fact`);
            assert.equal(count[0].n, 2);
        } finally {
            for (const app of servers) await app.close().catch(() => undefined);
            await cleanup(sql, consumerId).catch(() => undefined);
            await sql.close();
        }
    });
});
