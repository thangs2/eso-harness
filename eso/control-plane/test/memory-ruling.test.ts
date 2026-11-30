/**
 * E-1 + the 2026-11-30 operator ruling — working memory writes and committed knowledge are two
 * different things on two different columns.
 *
 *   status     'proposed' | 'approved' | 'rejected'   — the SIGNATURE (AC-20, unchanged)
 *   lifecycle  'active'   | 'retired'                 — whether the fact is in play
 *   authority  'agent'    | 'human'                   — who signed it
 *   gated      boolean                                — `decision`/`workflow` need a signature
 *                                                        before they count
 *
 * What must hold, and what this file proves:
 *   - an agent writing an ordinary kind gets working memory immediately (`active`), while its
 *     `status` stays `proposed` and `authority` stays `agent` — AC-20-1 is not bent;
 *   - an agent writing a `decision`/`workflow` cannot make it live; only a human approval can;
 *   - a signature is never minted: only an operator approval raises `authority` to `human`,
 *     and `applyDecision` is untouched (a machine approval is still `NEEDS_APPROVAL`).
 *
 * Both adapters are exercised so the ruling cannot drift between the in-memory reference and
 * Postgres. DB scenarios skip without `ESO_TEST_DB_URL`.
 */
import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { BunScopedDb } from '../src/common/db/isolation.js';
import { InMemoryMemoryFactStore, MemoryService, type MemoryFactStore } from '../src/modules/memory/memory.service.js';
import { SqlMemoryFactStore, ensureMemorySchema } from '../src/modules/store/postgres.store.js';
import { BunSqlPlatformStore, RegistryService, type Actor } from '../src/platform/registry/index.js';

const operator: Actor = { kind: 'operator', label: 'operator@test' };
const agent: Actor = { kind: 'machine', label: 'agent@test' };
const consumerId = 'g77-ruling';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;

function dbUrl(): string {
    const url = process.env.ESO_TEST_DB_URL;
    if (!url) throw new Error('ESO_TEST_DB_URL is required for the G-77 ruling scenario');
    return url;
}

async function withSqlService(fn: (service: MemoryService, sql: any) => Promise<void>): Promise<void> {
    const BunRuntime = (globalThis as any).Bun;
    const sql = new BunRuntime.SQL(dbUrl());
    const store = new BunSqlPlatformStore(sql);
    const registry = new RegistryService(store);
    await registry.initialize();
    await store.dropSchema(consumerId).catch(() => undefined);
    await sql.unsafe('DELETE FROM platform.consumer WHERE id = $1', [consumerId]);
    await registry.createConsumer({ id: consumerId, name: 'G-77 ruling', root: '/tmp/eso-g77', actor: operator });
    await ensureMemorySchema(new BunScopedDb(sql), consumerId);
    try {
        await fn(new MemoryService(new SqlMemoryFactStore(new BunScopedDb(sql))), sql);
    } finally {
        await sql.unsafe('DELETE FROM platform.consumer WHERE id = $1', [consumerId]).catch(() => undefined);
        await sql.unsafe(`DROP SCHEMA IF EXISTS "c_${consumerId}" CASCADE`).catch(() => undefined);
        await sql.close();
    }
}

/** The ruling, asserted identically against any `MemoryFactStore`. */
async function assertRuling(store: MemoryFactStore): Promise<void> {
    const service = new MemoryService(store);
    // `createdAt` is the service's ordering key at millisecond resolution; two writes inside one
    // millisecond carry no order to preserve and would be sorted by `id`, which each store mints
    // itself. Space the writes so the assertion is about behaviour, not about the clock.
    const spaced = () => new Promise((resolve) => setTimeout(resolve, 2));

    // 1. Ordinary kinds are working memory from creation — that is what "not braindead" means.
    const preference = await service.propose(
        consumerId,
        { type: 'preference', text: 'user prefers functional style', source: 'sdlc/pref.md', concepts: ['style'] },
        agent
    );
    assert.equal(preference.status, 'proposed', 'AC-20-1: a new fact is still `proposed`');
    assert.equal(preference.lifecycle, 'active', 'ungated kind is in play immediately');
    assert.equal(preference.authority, 'agent', 'no signature was minted');
    assert.equal(preference.gated, false);
    assert.equal(preference.approvedBy, null, 'and no human is credited');
    assert.equal(preference.approvedAt, null);

    await spaced();
    const bug = await service.propose(
        consumerId,
        { type: 'bug', text: 'orders table breaks on v2 migration', source: 'sdlc/bug.md', files: ['packages/db/migrate.ts'], strength: 0.8 },
        agent
    );
    assert.equal(bug.lifecycle, 'active');
    assert.equal(bug.authority, 'agent');

    // Readable right away through the runtime channel, with authority in the payload.
    let working = await service.working(consumerId);
    assert.deepEqual(working.facts.map((f) => f.type), ['preference', 'bug']);
    assert.deepEqual(working.facts.map((f) => f.authority), ['agent', 'agent']);
    assert.deepEqual(working.facts.map((f) => f.status), ['proposed', 'proposed']);
    // …while the audit channel keeps its promise: nothing unsigned comes out of `read`.
    assert.deepEqual((await service.read(consumerId)).facts, [], 'AC-20-1: `read` stays signed-only');

    // 2. A `decision` is orientation — an agent may record it, but it may not go live.
    await spaced();
    const decision = await service.propose(
        consumerId,
        { type: 'decision', title: 'split billing service', text: 'billing moves out of the monolith', source: 'sdlc/adr.md' },
        agent
    );
    assert.equal(decision.gated, true);
    assert.equal(decision.lifecycle, 'retired', 'gated kind must wait for a human');
    assert.equal(decision.status, 'proposed');
    assert.equal(decision.authority, 'agent');

    working = await service.working(consumerId);
    assert.ok(!working.facts.some((f) => f.id === decision.id), 'an unsigned decision is not in working memory');

    await spaced();
    const workflow = await service.propose(
        consumerId,
        { type: 'workflow', text: 'release train', source: 'sdlc/wf.md' },
        agent
    );
    assert.equal(workflow.gated, true);
    assert.equal(workflow.lifecycle, 'retired');

    // 3. A machine still cannot sign — `applyDecision` is untouched.
    await assert.rejects(service.approve(consumerId, decision.id, agent), (error: any) => error?.code === 'NEEDS_APPROVAL');

    // 4. Human approval is what makes a gated fact live and upgrades the authority.
    const approved = await service.approve(consumerId, decision.id, operator);
    assert.equal(approved.status, 'approved', 'AC-20-2 unchanged');
    assert.equal(approved.authority, 'human');
    assert.equal(approved.lifecycle, 'active');
    assert.equal(approved.approvedBy, operator.label);
    assert.equal(approved.createdAt, decision.createdAt, 'a decision must not move the record birth');

    working = await service.working(consumerId);
    const liveWorking = working.facts.find((f) => f.id === decision.id);
    assert.ok(liveWorking, 'the signed decision is now in working memory');
    assert.equal(liveWorking?.authority, 'human');

    const read = await service.read(consumerId);
    assert.deepEqual(read.facts.map((f) => f.id), [decision.id], 'the audit channel now has exactly the signed fact');
    for (const fact of read.facts) {
        assert.equal(fact.status, 'approved');
        assert.ok(fact.approvedBy && fact.approvedAt, 'every human entry carries its signature (AC-20-2)');
    }

    // 5. Rejection retires the fact for good, even if it had been active.
    const rejected = await service.reject(consumerId, preference.id, operator, 'not a real preference');
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.lifecycle, 'retired');
    assert.equal(rejected.authority, 'agent', 'rejection is not a signature');
    working = await service.working(consumerId);
    assert.ok(!working.facts.some((f) => f.id === preference.id), 'a rejected fact never comes back through working memory');
    assert.ok(!(await service.read(consumerId)).facts.some((f) => f.id === preference.id));

    // 6. Input validation: the kind is a closed set and strength is bounded.
    await assert.rejects(service.propose(consumerId, { type: 'gossip' as any, text: 't', source: 's' }, agent));
    await assert.rejects(service.propose(consumerId, { text: 't', source: 's', strength: 1.5 }, agent));
}

describe('E-1 + ruling 2026-11-30 — lifecycle / authority / gated', () => {
    test('SCN-RULING-1 · in-memory adapter honours the ruling', async () => {
        await assertRuling(new InMemoryMemoryFactStore());
    });

    qcTest('SCN-RULING-2 · Postgres adapter honours the ruling', async () => {
        await withSqlService((service) => assertRuling((service as any).store));
    });

    qcTest('SCN-RULING-3 · Postgres adapter keeps E-1 fields (type, concepts, files, sessions, strength, version)', async () => {
        await withSqlService(async (service) => {
            const fact = await service.propose(
                consumerId,
                {
                    type: 'pattern',
                    title: 'adapter parity guard',
                    text: 'compare both stores with deepEqual',
                    source: 'sdlc/pattern.md',
                    concepts: ['parity', 'testing'],
                    files: ['src/a.ts', 'src/b.ts'],
                    sessionIds: ['sess-1'],
                    strength: 0.6,
                },
                agent
            );
            const restored = await pageAfterRestart(fact.id);
            assert.equal(restored?.type, 'pattern');
            assert.equal(restored?.title, 'adapter parity guard');
            assert.deepEqual(restored?.concepts, ['parity', 'testing']);
            assert.deepEqual(restored?.files, ['src/a.ts', 'src/b.ts']);
            assert.deepEqual(restored?.sessionIds, ['sess-1']);
            assert.equal(restored?.strength, 0.6);
            assert.equal(restored?.version, 1);
            assert.equal(restored?.isLatest, true);
        });

        async function pageAfterRestart(factId: string) {
            const BunRuntime = (globalThis as any).Bun;
            const sql = new BunRuntime.SQL(dbUrl());
            try {
                // A new store instance: the arrays must round-trip through jsonb, not live in RAM.
                const service = new MemoryService(new SqlMemoryFactStore(new BunScopedDb(sql)));
                return service.get(consumerId, factId);
            } finally {
                await sql.close();
            }
        }
    });
});

describe('E-1 fields default sensibly', () => {
    let service: MemoryService;
    beforeEach(() => {
        service = new MemoryService(new InMemoryMemoryFactStore());
    });

    test('omitted optional fields get documented defaults', async () => {
        const fact = await service.propose('defaults', { text: 't', source: 's' }, agent);
        assert.equal(fact.type, 'fact');
        assert.equal(fact.title, null);
        assert.equal(fact.version, 1);
        assert.equal(fact.isLatest, true);
        assert.deepEqual(fact.concepts, []);
        assert.deepEqual(fact.files, []);
        assert.deepEqual(fact.sessionIds, []);
        assert.equal(fact.strength, 1);
        assert.equal(fact.lifecycle, 'active');
    });

    test('an operator writing an ungated fact carries its own signature', async () => {
        const fact = await service.propose('defaults', { text: 't', source: 's' }, operator);
        assert.equal(fact.authority, 'human');
        assert.equal(fact.createdBy, operator.label);
    });
});
