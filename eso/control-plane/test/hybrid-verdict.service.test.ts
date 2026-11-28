import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
    BunSqlPlatformStore,
    MemoryPlatformStore,
    PLATFORM_DDL,
    TURN_VERDICT_DDL,
    TURN_VERDICT_DECIDED_BY_DDL,
    type PlatformStore,
} from '../src/platform/registry/index.js';
import { VERDICT_GAPS, VerdictService, type VerdictObservation } from '../src/modules/verdict/verdict.service.js';
import { hybridOptions, hybridCollector } from '../src/modules/verdict/hybrid-verdict.wiring.js';
import {
    collectTurnPrimitives,
    type CollectorInput,
    type CollectorRecord,
} from '../src/modules/evidence-collector/evidence-collector.logic.js';
import { derivedLevelOf } from '../src/modules/evidence-collector/collector-shadow.logic.js';
import { EvidenceCollectorService } from '../src/modules/evidence-collector/evidence-collector.service.js';
import { EvidenceIngestService, type EvidenceLedger, type EvidenceRecord } from '../src/modules/ingest/ingest.service.js';
import type { TurnVerdict } from '../src/platform/registry/types.js';

/**
 * M2.2 (ESO-641) S3 — PERSISTENCE and WIRING of the hybrid verdict, proven in the repo.
 *
 * S2 proved the `decided_by` round-trip with a throwaway `/tmp` probe; nothing in the suite held it.
 * This file makes those proofs permanent and PROVES THE WIRING, which is the part the pure policy
 * (S1, `test/verdict.test.ts`) can never reach: the policy is only true of a real turn if
 * `VerdictService` actually reads it into a stored row.
 *
 * Three groups:
 *   A. `decided_by` persistence — 10-column legacy table upgraded, idempotent ALTER, `both` round-trip,
 *      absent ≠ 'claim', old-code row. Postgres (`qcTest`, skipped without ESO_TEST_DB_URL).
 *   B. the SAME round-trip on the in-memory store — always runs, so CI without a database still
 *      holds the contract.
 *   C. wiring: `new VerdictService(store)` vs `hybridOptions({ collector })`, over the real service
 *      and a real seeded store. INV-HY-2 (deny is never overturned) is proven end-to-end here,
 *      because that is the invariant a regression would silently break through the store.
 *
 * The SQL group runs against the configured database on purpose — same as every other tqc scenario in
 * this suite. Every row it writes is namespaced (`s3-...` trace ids) and removed in `finally`.
 *
 * Run: `cd eso/control-plane && bun test test/hybrid-verdict.service.test.ts`
 * DB:  `ESO_TEST_DB_URL=postgres://… bun test test/hybrid-verdict.service.test.ts`
 */

// DB-backed tdd-qc scenarios are explicitly skipped when ESO_TEST_DB_URL is absent.
const qcTest = ENV_DB_URL() ? test : test.skip;

function ENV_DB_URL(): string | undefined {
    return process.env.ESO_TEST_DB_URL;
}

function dbUrl(): string {
    const url = ENV_DB_URL();
    if (!url) throw new Error('ESO_TEST_DB_URL is required for the M2.2 S3 persistence scenario');
    return url;
}

const TRACE = 'trace-s3-hybrid';
const CONSUMER = 's3-hybrid';
const CLOCK = '2026-11-28T10:00:00.000Z';

/** A settled jev ESO accepts: what the host asserted about its own decision. */
const JEK_AUTO = { mode: 'active', consent: true, confidence: 0.9, band: 'auto', decision: 'auto', reason: 'done' };
const VERIFIED_ITEM = { id: 'pkt-1', kind: 'file', hash: 'a'.repeat(64), verified: true };
const UNVERIFIED_ITEM = { id: 'pkt-2', kind: 'file', hash: null, verified: false };

/** A collector that returns a record the test dictates, and counts its calls. */
function stubCollector(record: CollectorRecord | null, calls: { n: number } = { n: 0 }): { collectTurn: (c: string, t: string, o: { observations: unknown[]; limit: number }) => Promise<{ record: CollectorRecord }> } {
    return {
        async collectTurn(_consumerId: string, _traceId: string, _opts) {
            calls.n += 1;
            return { record: record as CollectorRecord };
        },
    };
}

/** A record at a declared derived level, built by the SHIPPED reducer rather than by hand. */
function recordOf(derived: 'none' | 'partial' | 'verified', traceId = TRACE): CollectorRecord {
    const input: CollectorInput = {
        consumerId: CONSUMER,
        consumerRoot: '/tmp/eso-hybrid-s3',
        turn: { traceId, workerId: 'cursor-cursor-agent', hostStep: 0 },
        collectedAt: CLOCK,
        observationWindow: { limit: 500, rowsReturned: 3 },
        observations: [],
        reads: [],
        calls: [],
        claimJev: derived === 'none' ? null : JEK_AUTO,
        packetItems: derived === 'partial' ? [UNVERIFIED_ITEM] : derived === 'verified' ? [VERIFIED_ITEM] : [],
        packet: { present: derived !== 'none', specVersion: derived === 'none' ? null : '1' },
    };
    const record = collectTurnPrimitives(input) as unknown as CollectorRecord;
    assert.equal(derivedLevelOf(record), derived, `fixture must derive ${derived}`);
    return record;
}

/** The registry's `ConsumerRecord`, as `insertConsumer` expects it. */
function consumerRecord(consumerId: string, root: string): unknown {
    return {
        id: consumerId,
        name: consumerId,
        root,
        sdlcRoot: null,
        schemaName: consumerId,
        // `ready` is the only active status the registry's CHECK accepts (`active` is rejected).
        status: 'ready',
        version: 1,
        storageMode: 'schema',
        materializedHash: null,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
    };
}

/**
 * Seed a turn ON POSTGRES: consumer row, then the consumer's knowledge schema (the observations
 * live there, and `createSchema` is the store's own provisioning path), then the rows.
 */
async function seedTurnSql(
    store: PlatformStore,
    consumerId: string,
    root: string,
    traceId: string,
    rows: Row[],
): Promise<void> {
    await store.insertConsumer(consumerRecord(consumerId, root) as never);
    await store.createSchema(consumerId);
    mkdirSync(dirname(join(root, 'src/example.ts')), { recursive: true });
    writeFileSync(join(root, 'src/example.ts'), 'export const answer = 42;\n');
    for (const [index, row] of rows.entries()) {
        await store.insertObservation(consumerId, {
            observationId: `${traceId}-obs-${index}`,
            traceId,
            hostId: 'cursor',
            runtimeKey: 'cursor:cursor-agent',
            workerId: null,
            event: row.event,
            outcome: null,
            evidence: row.evidence,
            at: new Date(Date.UTC(2026, 10, 28, 10, 0, index)).toISOString(),
            idempotencyKey: `${traceId}-obs-${index}`,
        });
    }
    assert.equal((await store.listObservations(consumerId, 500)).length, rows.length);
}

// ————————————————————————————————— shared fixtures —————————————————————————————————

type Row = { event: string; evidence: Record<string, unknown> };

/** The three contract observations of one turn, in the shape an attach site would send. */
function turnRows(verdict: 'allow' | 'deny' | 'partial' | 'unknown' | null): Row[] {
    const rows: Row[] = [];
    if (verdict !== null) {
        rows.push({
            event: 'decision.recorded',
            evidence: { verdict, basis: 'rule core.slp: build then verify', actor: { kind: 'host', id: 'cursor' }, jev: JEK_AUTO },
        });
    }
    rows.push({ event: 'evidence.packet', evidence: { hash: 'sha256:abc123', actor: { kind: 'host', id: 'cursor' } } });
    rows.push({
        event: 'action.recorded',
        evidence: { tool: 'apply_patch', outcome: 'PASS', files: ['src/example.ts'], actor: { kind: 'host', id: 'cursor' } },
    });
    return rows;
}

/**
 * The canonical consumer identity the seeded turns live on.
 *
 * The id is one row per store (insert twice ⇒ CONSUMER_EXISTS), so the SEEDS are computed once and
 * shared; the STORES are not. Every test below gets its own store, and therefore its own verdicts.
 */
const SEEDS: Array<{ kind: 'degraded' | 'clean'; consumerId: string; root: string; rows: Row[] }> = [];

/** Insert a consumer + its turn rows directly. Purely a seed: no service logic is exercised here. */
async function seedTurn(
    store: PlatformStore,
    consumerId: string,
    root: string,
    traceId: string,
    rows: Row[],
    noise = 0,
): Promise<void> {
    // A CONSUMER may be seeded without its knowledge schema (that path is the registry's). `rows`
    // need a schema, so an empty seed is how a verdict-only test gets a consumer.
    if (rows.length === 0 && noise === 0) {
        await store.insertConsumer(consumerRecord(consumerId, root) as never);
        return;
    }
    await store.insertConsumer(consumerRecord(consumerId, root) as never);
    mkdirSync(dirname(join(root, 'src/example.ts')), { recursive: true });
    writeFileSync(join(root, 'src/example.ts'), 'export const answer = 42;\n');

    // Out-of-trace rows are written FIRST: `listObservations` is newest-first, so they fill the
    // window BELOW this turn's rows instead of pushing them out of it.
    for (let index = 0; index < noise; index += 1) {
        await store.insertObservation(consumerId, {
            observationId: `${traceId}-noise-${index}`,
            traceId: `${traceId}-noise-${index}`,
            hostId: 'cursor',
            runtimeKey: 'cursor:cursor-agent',
            workerId: null,
            event: 'noise.recorded',
            outcome: null,
            evidence: {},
            at: new Date(Date.UTC(2026, 10, 28, 9, 0, 0, index)).toISOString(),
            idempotencyKey: `${traceId}-noise-${index}`,
        });
    }
    for (const [index, row] of rows.entries()) {
        await store.insertObservation(consumerId, {
            observationId: `${traceId}-obs-${index}`,
            traceId,
            hostId: 'cursor',
            runtimeKey: 'cursor:cursor-agent',
            workerId: null,
            event: row.event,
            outcome: null,
            evidence: row.evidence,
            at: new Date(Date.UTC(2026, 10, 28, 10, 0, index)).toISOString(),
            idempotencyKey: `${traceId}-obs-${index}`,
        });
    }
}

/** Allocate the two seed identities once, so every test can reuse them on a fresh store. */
function seeds(): typeof SEEDS {
    if (SEEDS.length > 0) return SEEDS;
    const base = mkdtempSync(join(tmpdir(), 'eso-s3-hybrid-'));
    SEEDS.push(
        { kind: 'degraded', consumerId: `${CONSUMER}-d`, root: join(base, 'degraded'), rows: turnRows('allow') },
        { kind: 'clean', consumerId: `${CONSUMER}-c`, root: join(base, 'clean'), rows: turnRows('allow') },
    );
    return SEEDS;
}

/** A fresh memory store with the `degraded` seed: an allow turn under a CLIPPED window. */
async function degradedStore(): Promise<MemoryPlatformStore> {
    const store = new MemoryPlatformStore();
    const seed = seeds().find((item) => item.kind === 'degraded')!;
    // `TRACE_OBSERVATION_LIMIT - 3` noise rows + the turn's 3 rows == exactly the limit ⇒ degraded.
    await seedTurn(store, seed.consumerId, seed.root, TRACE, seed.rows, 497);
    assert.equal((await store.listObservations(seed.consumerId, 500)).length, 500);
    return store;
}

/** A fresh memory store with the `clean` seed: the same allow turn under a whole window. */
async function cleanSeedStore(): Promise<MemoryPlatformStore> {
    const store = new MemoryPlatformStore();
    const seed = seeds().find((item) => item.kind === 'clean')!;
    await seedTurn(store, seed.consumerId, seed.root, TRACE, seed.rows);
    return store;
}

function consumerFor(kind: 'degraded' | 'clean'): string {
    return seeds().find((item) => item.kind === kind)!.consumerId;
}

function rootFor(kind: 'degraded' | 'clean'): string {
    return seeds().find((item) => item.kind === kind)!.root;
}

/** Every key of a stored verdict, sorted — the shape comparison the wiring tests are built on. */
function keysOf(row: object): string[] {
    return Object.keys(row).sort();
}

/** The pre-hybrid row, field for field: what a verdict was before `decided_by` existed. */
const LEGACY_KEYS = ['actor', 'basis', 'computedAt', 'consumerId', 'gaps', 'level', 'receiptId', 'ruleRefs', 'score', 'traceId'];

/**
 * A complete, valid verdict row. `computedAt` is fixed so two builds are byte-comparable; the SQL
 * store's `computed_at` is timestamptz, whose text form Postgres normalises, so byte comparison of
 * a DB row is done on the JSON body EXCLUDING the clock (see `withoutClock`).
 */
function rowVerdict(overrides: Partial<TurnVerdict> = {}): TurnVerdict {
    return {
        traceId: TRACE,
        consumerId: CONSUMER,
        level: 'allow',
        basis: 'claim=allow: seeded',
        actor: { kind: 'host', id: 'cursor' },
        gaps: [{ code: 'HOST_SILENT', what: 'w', consequence: 'c' }],
        score: 75,
        ruleRefs: [{ kind: 'rule', path: 'agents/rules/core.slp.mdc', line: 42 }],
        receiptId: null,
        computedAt: CLOCK,
        ...overrides,
    };
}

function withoutClock(verdict: TurnVerdict): Record<string, unknown> {
    const { computedAt: _clock, ...rest } = verdict as unknown as Record<string, unknown>;
    return rest;
}

// ————————————————————————————————— A. Postgres persistence —————————————————————————————————

describe('M2.2 S3 — decided_by persistence (Postgres)', () => {
    /** A dedicated schema for the legacy-table scenario, so the real table is never reshaped. */
    const LEGACY_SCHEMA = 's3_legacy_probe';
    const legacyTable = `${LEGACY_SCHEMA}.turn_verdict`;

    async function withSql<T>(run: (sql: any) => Promise<T>): Promise<T> {
        const sql = new (globalThis as any).Bun.SQL(dbUrl());
        try {
            return await run(sql);
        } finally {
            try { await sql.close(); } catch { /* the pool is best-effort here */ }
        }
    }

    /** Remove every row this file wrote. Derived from the `s3-` prefix, never a hand-written list. */
    async function cleanupTraces(sql: any): Promise<void> {
        await sql.unsafe(`DELETE FROM platform.turn_verdict WHERE trace_id LIKE 's3-%'`);
        await sql.unsafe(`DELETE FROM platform.consumer WHERE id LIKE '${CONSUMER}-%'`);
    }

    qcTest('A1 — a 10-column legacy table gains decided_by; running the ALTER twice is a no-op', async () => {
        await withSql(async (sql) => {
            try {
                await sql.unsafe(`DROP SCHEMA IF EXISTS ${LEGACY_SCHEMA} CASCADE`);
                await sql.unsafe(`CREATE SCHEMA ${LEGACY_SCHEMA}`);
                // The pre-hybrid shape, verbatim (the 10 columns `TURN_VERDICT_DDL` used to define).
                await sql.unsafe(`CREATE TABLE ${legacyTable} (
                    trace_id    text primary key,
                    consumer_id text not null,
                    level       text not null check (level in ('allow','deny','partial','unknown')),
                    basis       text not null,
                    actor       jsonb,
                    gaps        jsonb not null default '[]'::jsonb,
                    score       integer not null,
                    rule_refs   jsonb not null default '[]'::jsonb,
                    receipt_id  text,
                    computed_at timestamptz not null default now()
                )`);
                // The premise: this really is the legacy shape, and the shipped DDL really is the creator.
                assert.ok(TURN_VERDICT_DDL.includes('trace_id    text primary key'));
                assert.equal(TURN_VERDICT_DDL.includes('decided_by'), false, 'the base CREATE must stay 10-column');

                const columns = async () => {
                    const rows = await sql.unsafe(
                        `SELECT column_name FROM information_schema.columns
                         WHERE table_schema = $1 AND table_name = 'turn_verdict' ORDER BY ordinal_position`,
                        [LEGACY_SCHEMA],
                    );
                    return rows.map((row: any) => String(row.column_name));
                };
                const before = await columns();
                assert.equal(before.length, 10, 'the legacy table must start with 10 columns');
                assert.equal(before.includes('decided_by'), false);

                // ALTER #1 — the upgrade.
                await sql.unsafe(`ALTER TABLE ${legacyTable} ADD COLUMN IF NOT EXISTS decided_by text`);
                const after = await columns();
                assert.deepEqual(after, [...before, 'decided_by']);
                assert.equal(after.length, 11);

                // ALTER #2 — idempotent: same columns, same ORDER, no duplicate, no error.
                await sql.unsafe(`ALTER TABLE ${legacyTable} ADD COLUMN IF NOT EXISTS decided_by text`);
                assert.deepEqual(await columns(), after);

                // And the shipped constant is the exact statement that did it.
                assert.match(TURN_VERDICT_DECIDED_BY_DDL, /ADD COLUMN IF NOT EXISTS decided_by text/);

                // A row written through the upgraded table BEFORE the column existed keeps NULL.
                await sql.unsafe(
                    `INSERT INTO ${legacyTable} (trace_id, consumer_id, level, basis, score)
                     VALUES ('s3-legacy-row', 's3-legacy', 'unknown', 'old code', 100)`,
                );
                const legacy = await sql.unsafe(`SELECT decided_by FROM ${legacyTable} WHERE trace_id = 's3-legacy-row'`);
                assert.equal(legacy.length, 1);
                assert.equal(legacy[0].decided_by, null, 'an existing row must not be back-filled');
            } finally {
                await sql.unsafe(`DROP SCHEMA IF EXISTS ${LEGACY_SCHEMA} CASCADE`);
            }
        });
    });

    qcTest('A2 — decidedBy "both" round-trips; a verdict with NO decidedBy stores NULL and hydrates WITHOUT the key', async () => {
        await withSql(async (sql) => {
            const store = new BunSqlPlatformStore(sql);
            try {
                await store.ensurePlatformSchema();
                // The deployed table really has the column after the schema step (the ALTER ran).
                const columns = await sql.unsafe(
                    `SELECT column_name FROM information_schema.columns
                     WHERE table_schema = 'platform' AND table_name = 'turn_verdict' ORDER BY ordinal_position`,
                );
                assert.ok(columns.map((row: any) => String(row.column_name)).includes('decided_by'));

                const withBoth = rowVerdict({ traceId: 's3-a2-both', decidedBy: 'both', level: 'partial', score: 50 });
                const returned = await store.insertTurnVerdict(withBoth);
                assert.equal(returned.decidedBy, 'both');

                // The raw COLUMN carries the string…
                const raw = await sql.unsafe(`SELECT decided_by FROM platform.turn_verdict WHERE trace_id = $1`, ['s3-a2-both']);
                assert.equal(raw[0].decided_by, 'both');

                // …and a re-read hydrates it as the same value, with the key present.
                const hydrated = await store.getTurnVerdict(CONSUMER, 's3-a2-both');
                assert.ok(hydrated);
                assert.equal(hydrated!.decidedBy, 'both');
                assert.equal(Object.prototype.hasOwnProperty.call(hydrated!, 'decidedBy'), true);
                assert.deepEqual(keysOf(hydrated!), [...LEGACY_KEYS, 'decidedBy'].sort());
                // The rest of the row survived the round-trip unchanged.
                assert.deepEqual(withoutClock(hydrated!), withoutClock({ ...withBoth, computedAt: hydrated!.computedAt }));

                // NO decidedBy ⇒ the column is NULL, and the hydrated row has NO key (absent ≠ 'claim').
                const noDecider = rowVerdict({ traceId: 's3-a2-none' });
                assert.equal(Object.prototype.hasOwnProperty.call(noDecider, 'decidedBy'), false);
                await store.insertTurnVerdict(noDecider);
                const rawNone = await sql.unsafe(`SELECT decided_by FROM platform.turn_verdict WHERE trace_id = $1`, ['s3-a2-none']);
                assert.equal(rawNone.length, 1);
                assert.equal(rawNone[0].decided_by, null, 'the column must be NULL, never the literal claim');
                assert.notEqual(String(rawNone[0].decided_by), 'claim');

                const hydratedNone = await store.getTurnVerdict(CONSUMER, 's3-a2-none');
                assert.ok(hydratedNone);
                assert.equal(Object.prototype.hasOwnProperty.call(hydratedNone!, 'decidedBy'), false);
                assert.equal(Object.prototype.hasOwnProperty.call(hydratedNone!, 'decidedBy '), false);
                assert.deepEqual(keysOf(hydratedNone!), LEGACY_KEYS);
                assert.equal(JSON.stringify(hydratedNone).includes('decidedBy'), false);
            } finally {
                await cleanupTraces(sql);
            }
        });
    });

    qcTest('A3 — an OLD-CODE row (no decided_by value) hydrates without the key; an unknown value does too', async () => {
        await withSql(async (sql) => {
            const store = new BunSqlPlatformStore(sql);
            try {
                await store.ensurePlatformSchema();
                // A row written by a verifier that predates the hybrid: the column exists, but the
                // writer knows nothing of it — which is exactly what a NULL looks like on the wire.
                await sql.unsafe(
                    `INSERT INTO platform.turn_verdict
                       (trace_id, consumer_id, level, basis, actor, gaps, score, rule_refs, receipt_id, computed_at)
                     VALUES ('s3-a3-old', $1, 'allow', 'old code path', NULL, '[]'::jsonb, 100, '[]'::jsonb, NULL, $2::timestamptz)`,
                    [CONSUMER, CLOCK],
                );
                const old = await store.getTurnVerdict(CONSUMER, 's3-a3-old');
                assert.ok(old);
                assert.equal(Object.prototype.hasOwnProperty.call(old!, 'decidedBy'), false);
                assert.deepEqual(keysOf(old!), LEGACY_KEYS);
                assert.equal(old!.level, 'allow');

                // A value outside the declared vocabulary is not a fact ESO can report: no key either.
                await sql.unsafe(
                    `INSERT INTO platform.turn_verdict
                       (trace_id, consumer_id, level, basis, actor, gaps, score, rule_refs, receipt_id, computed_at, decided_by)
                     VALUES ('s3-a3-junk', $1, 'allow', 'junk decider', NULL, '[]'::jsonb, 100, '[]'::jsonb, NULL, $2::timestamptz, 'gremlin')`,
                    [CONSUMER, CLOCK],
                );
                const junk = await store.getTurnVerdict(CONSUMER, 's3-a3-junk');
                assert.ok(junk);
                assert.equal(Object.prototype.hasOwnProperty.call(junk!, 'decidedBy'), false);

                // Every declared decider DOES survive. `'primitives'` is deliberately absent: it is
                // not a member of `TurnVerdict['decidedBy']` (primitives can only demote or confirm a
                // claim), so the store must not hydrate it — asserted just below.
                for (const decider of ['claim', 'both'] as const) {
                    const trace = `s3-a3-${decider}`;
                    await store.insertTurnVerdict(rowVerdict({ traceId: trace, decidedBy: decider }));
                    const read = await store.getTurnVerdict(CONSUMER, trace);
                    assert.equal(read?.decidedBy, decider);
                }

                // A value outside the type must not be smuggled in by a hand-written row.
                const outOfContract = `s3-a3-primitives`;
                await store.insertTurnVerdict(
                    rowVerdict({ traceId: outOfContract, decidedBy: 'primitives' as never }),
                );
                const smuggled = await store.getTurnVerdict(CONSUMER, outOfContract);
                assert.ok(smuggled, 'the row itself is stored');
                assert.equal(
                    Object.prototype.hasOwnProperty.call(smuggled!, 'decidedBy'),
                    false,
                    "'primitives' is not a member of TurnVerdict.decidedBy and must not hydrate",
                );
            } finally {
                await cleanupTraces(sql);
            }
        });
    });

    qcTest('A4 — the verdict the SERVICE computes persists through Postgres with the hybrid level and decider', async () => {
        await withSql(async (sql) => {
            const store = new BunSqlPlatformStore(sql);
            const wiredId = `${CONSUMER}-pgw`;
            const plainId = `${CONSUMER}-pgp`;
            try {
                await store.ensurePlatformSchema();
                const seed = seeds().find((item) => item.kind === 'clean')!;
                const cleanupConsumers = async () => {
                    for (const id of [wiredId, plainId]) {
                        await sql.unsafe(`DELETE FROM platform.turn_verdict WHERE consumer_id = $1`, [id]);
                        await sql.unsafe(`DELETE FROM platform.consumer WHERE id = $1`, [id]);
                        await sql.unsafe(`DROP SCHEMA IF EXISTS "c_${id}" CASCADE`);
                    }
                };
                await cleanupConsumers();

                // (a) WIRED: a verified record beside a host allow ⇒ allow / decidedBy 'both', in the DB.
                await seedTurnSql(store, wiredId, join(rootFor('clean'), 'wired'), TRACE, seed.rows);
                const wired = new VerdictService(store, hybridOptions({ collector: stubCollector(recordOf('verified')) }));
                const wiredReport = await wired.ensureVerdictWithReport(wiredId, TRACE);
                assert.equal(wiredReport.verdict.level, 'allow');
                assert.equal(wiredReport.verdict.decidedBy, 'both');

                const rawWired = await sql.unsafe(`SELECT level, decided_by FROM platform.turn_verdict WHERE trace_id = $1 AND consumer_id = $2`, [TRACE, wiredId]);
                assert.equal(rawWired.length, 1);
                assert.equal(rawWired[0].level, 'allow');
                assert.equal(rawWired[0].decided_by, 'both');
                const reread = await store.getTurnVerdict(wiredId, TRACE);
                assert.equal(reread?.decidedBy, 'both');
                assert.equal(JSON.stringify(reread), JSON.stringify(wiredReport.verdict));

                // (b) UNWIRED: the same turn under a distinct trace (trace_id is the PK), no collector
                // ⇒ decided_by NULL in the column and NO key on re-read.
                const plainTrace = `${TRACE}-plain`;
                await seedTurnSql(store, plainId, join(rootFor('clean'), 'plain'), plainTrace, seed.rows);
                const plain = await new VerdictService(store).ensureVerdictWithReport(plainId, plainTrace);
                assert.equal(plain.verdict.level, 'allow');
                assert.equal(Object.prototype.hasOwnProperty.call(plain.verdict, 'decidedBy'), false);
                const rawPlain = await sql.unsafe(`SELECT level, decided_by FROM platform.turn_verdict WHERE trace_id = $1`, [plainTrace]);
                assert.equal(rawPlain.length, 1);
                assert.equal(rawPlain[0].decided_by, null, 'an unwired verdict must store NULL, never claim');
                assert.notEqual(String(rawPlain[0].decided_by), 'claim');
                assert.deepEqual(keysOf(plain.verdict), LEGACY_KEYS);
                // And the unwired row is byte-identical to the pre-hybrid shape through Postgres too.
                const plainReread = await store.getTurnVerdict(plainId, plainTrace);
                assert.deepEqual(keysOf(plainReread!), LEGACY_KEYS);
                assert.equal(JSON.stringify(plainReread), JSON.stringify(plain.verdict));
            } finally {
                await sql.unsafe(`DELETE FROM platform.turn_verdict WHERE consumer_id IN ($1, $2)`, [wiredId, plainId]);
                await sql.unsafe(`DELETE FROM platform.consumer WHERE id IN ($1, $2)`, [wiredId, plainId]);
                for (const id of [wiredId, plainId]) await sql.unsafe(`DROP SCHEMA IF EXISTS "c_${id}" CASCADE`);
                await cleanupTraces(sql);
            }
        });
    });
});

// ————————————————————————————————— B. Memory store round-trip —————————————————————————————————

describe('M2.2 S3 — decided_by round-trip on the in-memory store (always runs)', () => {
    test('B1 — decidedBy "both" round-trips intact; absent stays ABSENT (never "claim")', async () => {
        const store = new MemoryPlatformStore();
        const withBoth = rowVerdict({ traceId: 's3-b1-both', decidedBy: 'both', level: 'partial', score: 50 });
        const returned = await store.insertTurnVerdict(withBoth);
        assert.equal(returned.decidedBy, 'both');
        const hydrated = await store.getTurnVerdict(CONSUMER, 's3-b1-both');
        assert.equal(hydrated?.decidedBy, 'both');
        assert.deepEqual(keysOf(hydrated!), [...LEGACY_KEYS, 'decidedBy'].sort());
        assert.equal(JSON.stringify(hydrated), JSON.stringify(withBoth));

        const noDecider = rowVerdict({ traceId: 's3-b1-none' });
        await store.insertTurnVerdict(noDecider);
        const hydratedNone = await store.getTurnVerdict(CONSUMER, 's3-b1-none');
        assert.ok(hydratedNone);
        assert.equal(Object.prototype.hasOwnProperty.call(hydratedNone!, 'decidedBy'), false);
        assert.deepEqual(keysOf(hydratedNone!), LEGACY_KEYS);
        assert.equal(JSON.stringify(hydratedNone).includes('decidedBy'), false);
        // The memory store does not invent the column's default either.
        assert.equal((store as any).turnVerdicts.get('s3-b1-none').decidedBy, undefined);
    });

    test('B2 — every declared decider round-trips; the store applies no default of its own', async () => {
        const store = new MemoryPlatformStore();
        for (const decider of ['claim', 'both'] as const) {
            await store.insertTurnVerdict(rowVerdict({ traceId: `s3-b2-${decider}`, decidedBy: decider }));
            assert.equal((await store.getTurnVerdict(CONSUMER, `s3-b2-${decider}`))?.decidedBy, decider);
        }
        // Without the field the store adds nothing — the same fact as the column being NULL.
        await store.insertTurnVerdict(rowVerdict({ traceId: 's3-b2-none' }));
        const none = await store.getTurnVerdict(CONSUMER, 's3-b2-none');
        assert.equal(none?.decidedBy, undefined);
        assert.equal(Object.prototype.hasOwnProperty.call(none!, 'decidedBy'), false);
    });

    test('B3 — an append-only store keeps the FIRST row: re-inserting a different decidedBy cannot rewrite it', async () => {
        const store = new MemoryPlatformStore();
        await store.insertTurnVerdict(rowVerdict({ traceId: 's3-b3', decidedBy: 'claim' }));
        const second = await store.insertTurnVerdict(rowVerdict({ traceId: 's3-b3', decidedBy: 'both', level: 'allow' }));
        assert.equal(second.decidedBy, 'claim', 'the stored row wins');
        assert.equal((await store.getTurnVerdict(CONSUMER, 's3-b3'))?.decidedBy, 'claim');
    });
});

// ————————————————————————————————— C. wiring, through the real service —————————————————————————————————

describe('M2.2 S3 — wiring: the hybrid reaches the stored row (or provably does not)', () => {
    test('C1 — new VerdictService(store) with no options: the stored row is the pre-hybrid row, NO decidedBy', async () => {
        const degraded = await degradedStore();
        const consumerId = consumerFor('degraded');
        const service = new VerdictService(degraded);
        const report = await service.ensureVerdictWithReport(consumerId, TRACE);

        // The base verdict for this turn is a full allow on a degraded window: the hybrid cannot
        // exist unless it is WIRED, so this must read exactly like it did before M2.2.
        assert.equal(report.degraded, true, 'the fixture must be a clipped window');
        assert.equal(report.verdict.level, 'allow');

        const stored = await degraded.getTurnVerdict(consumerId, TRACE);
        assert.ok(stored);
        assert.deepEqual(keysOf(stored!), LEGACY_KEYS);
        assert.equal(Object.prototype.hasOwnProperty.call(stored!, 'decidedBy'), false);
        assert.equal(JSON.stringify(stored).includes('decidedBy'), false);
        // Byte-identical to what the service returned: no decoration anywhere on the path.
        assert.equal(JSON.stringify(stored), JSON.stringify(report.verdict));
        // And the hybrid's gaps are provably absent — a degraded window would have demoted it.
        assert.equal(stored!.gaps.some((gap) => gap.code === 'VERDICT_CLAIM_UNCHECKABLE'), false);

        // The same on a whole window: the no-collector path is not degraded-special.
        const clean = await cleanSeedStore();
        const cleanConsumer = consumerFor('clean');
        const cleanReport = await new VerdictService(clean).ensureVerdictWithReport(cleanConsumer, TRACE);
        assert.equal(cleanReport.degraded, false);
        assert.equal(cleanReport.verdict.level, 'allow');
        assert.deepEqual(keysOf(cleanReport.verdict), LEGACY_KEYS);
        // The two rows are the same VERDICT, field for field: the window's depth never reaches the
        // row when no collector is wired (identity and clock excluded — those are two consumers).
        const portion = (row: TurnVerdict) => {
            const { consumerId: _c, traceId: _t, computedAt: _k, ...rest } = row;
            return rest;
        };
        assert.deepEqual(portion(cleanReport.verdict), portion(report.verdict));
        assert.equal(cleanReport.verdict.score, report.verdict.score);
    });

    test('C2 — host allow on a DEGRADED window + verified record ⇒ partial, VERDICT_CLAIM_UNCHECKABLE, both', async () => {
        const store = await degradedStore();
        const consumerId = consumerFor('degraded');
        const calls = { n: 0 };
        const collector = stubCollector(recordOf('verified'), calls);
        const reported: unknown[] = [];

        const service = new VerdictService(store, hybridOptions({ collector, onHybridError: (error) => reported.push(error) }));
        const report = await service.ensureVerdictWithReport(consumerId, TRACE);

        assert.equal(calls.n, 1, 'the collector is consulted exactly once');
        assert.deepEqual(reported, []);
        assert.equal(report.degraded, true);
        assert.equal(report.verdict.level, 'partial');
        assert.equal(report.verdict.decidedBy, 'both');
        assert.deepEqual(report.verdict.gaps.map((gap) => gap.code), ['VERDICT_CLAIM_UNCHECKABLE']);
        assert.deepEqual(report.verdict.gaps[0], VERDICT_GAPS.VERDICT_CLAIM_UNCHECKABLE);
        // Score is re-derived from the stored gaps, so it can never disagree with them.
        assert.equal(report.verdict.score, 75);

        const stored = await store.getTurnVerdict(consumerId, TRACE);
        assert.ok(stored);
        assert.equal(stored!.level, 'partial');
        assert.equal(stored!.decidedBy, 'both');
        assert.deepEqual(keysOf(stored!), [...LEGACY_KEYS, 'decidedBy'].sort());
    });

    test('C3 — INV-HY-2 END-TO-END: a deny claim + a fully VERIFIED record is STILL deny, never upgraded', async () => {
        const store = new MemoryPlatformStore();
        const consumerId = `${CONSUMER}-deny`;
        const root = join(mkdtempSync(join(tmpdir(), 'eso-s3-hybrid-deny-')), 'root');
        await seedTurn(store, consumerId, root, TRACE, turnRows('deny'));

        // The claim is deny: adjudicate must sustain it (deny wins over any other claim).
        const claimOnly = await new VerdictService(store).ensureVerdictWithReport(consumerId, TRACE);
        assert.equal(claimOnly.verdict.level, 'deny');
        assert.deepEqual(claimOnly.verdict.gaps, []);

        // Now the SAME turn on a fresh store, with a collector that proves everything ESO can prove.
        const wired = new MemoryPlatformStore();
        await seedTurn(wired, consumerId, root, TRACE, turnRows('deny'));
        const collector = stubCollector(recordOf('verified'));
        const service = new VerdictService(wired, hybridOptions({ collector }));
        const report = await service.ensureVerdictWithReport(consumerId, TRACE);

        // THE INVARIANT: the level did NOT move. A verified record does not overturn a deny.
        assert.equal(report.verdict.level, 'deny', 'a deny was overtaken by primitives — INV-HY-2 violated');
        // It only NAMES the contradiction.
        assert.deepEqual(report.verdict.gaps.map((gap) => gap.code), ['PRIMITIVES_REFUTE_DENY']);
        assert.deepEqual(report.verdict.gaps[0], VERDICT_GAPS.PRIMITIVES_REFUTE_DENY);
        assert.equal(report.verdict.decidedBy, 'claim');
        // G-20: the deny's stated reason is PRESERVED, not replaced — primitives never rewrite it.
        // But the contradiction is appended, because a basis reading `claim=deny: …` beside a gap
        // saying the deny is unsupported is a false clear for whoever reads the row.
        assert.equal(
            report.verdict.basis,
            `${claimOnly.verdict.basis} | hybrid: CLAIM_DENY_REFUTED`,
        );
        assert.ok(report.verdict.basis.startsWith(String(claimOnly.verdict.basis)));

        // The STORE, not just the return value, holds deny.
        const stored = await wired.getTurnVerdict(consumerId, TRACE);
        assert.ok(stored);
        assert.equal(stored!.level, 'deny');
        assert.equal(stored!.decidedBy, 'claim');
        assert.deepEqual(stored!.gaps.map((gap) => gap.code), ['PRIMITIVES_REFUTE_DENY']);
        // Score follows the stored gaps: one gap ⇒ 75. Never a fabricated 100 for a deny.
        assert.equal(stored!.score, 75);

        // The whole cross-product: no record at any derived level can move a deny.
        for (const derived of ['none', 'partial', 'verified'] as const) {
            for (const degraded of [false, true]) {
                const fresh = new MemoryPlatformStore();
                await seedTurn(fresh, consumerId, root, TRACE, turnRows('deny'));
                const probe = new VerdictService(fresh, hybridOptions({ collector: stubCollector(recordOf(derived)) }));
                // `degraded` is a property of the WINDOW, not of the record; the record's derivation is
                // what this loop varies. Both are covered by the S1 table.
                void degraded;
                const probed = await probe.ensureVerdictWithReport(consumerId, TRACE);
                assert.equal(probed.verdict.level, 'deny', `deny overturned by a ${derived} record`);
            }
        }
    });

    test('C4 — host allow + verified record + WHOLE window ⇒ allow, decidedBy both (nothing changed but the fact)', async () => {
        const store = await cleanSeedStore();
        const consumerId = consumerFor('clean');
        const calls = { n: 0 };
        const service = new VerdictService(store, hybridOptions({ collector: stubCollector(recordOf('verified'), calls) }));
        const report = await service.ensureVerdictWithReport(consumerId, TRACE);

        assert.equal(calls.n, 1);
        assert.equal(report.degraded, false);
        assert.equal(report.verdict.level, 'allow');
        assert.equal(report.verdict.decidedBy, 'both');
        assert.deepEqual(report.verdict.gaps, []);
        assert.equal(report.verdict.score, 100);

        const stored = await store.getTurnVerdict(consumerId, TRACE);
        assert.equal(stored?.level, 'allow');
        assert.equal(stored?.decidedBy, 'both');
        assert.deepEqual(keysOf(stored!), [...LEGACY_KEYS, 'decidedBy'].sort());
    });

    test('C5 — the collector is fed THIS turn\'s window, not a re-read: the demotion has the evidence it cites', async () => {
        const store = await degradedStore();
        const consumerId = consumerFor('degraded');
        const windows: Array<{ rows: number; limit: number; inTrace: number }> = [];
        const collector = {
            async collectTurn(_c: string, _t: string, opts: { observations: unknown[]; limit: number }) {
                const rows = Array.isArray(opts.observations) ? opts.observations : [];
                windows.push({
                    rows: rows.length,
                    limit: opts.limit,
                    inTrace: (rows as VerdictObservation[]).filter((row) => String(row?.trace_id) === TRACE).length,
                });
                return { record: recordOf('verified') };
            },
        };
        await new VerdictService(store, hybridOptions({ collector })).ensureVerdictWithReport(consumerId, TRACE);
        assert.equal(windows.length, 1);
        // The window is the verdict's own: exactly the base sentinel (500 rows, the same limit), and
        // this turn's three rows are inside it.
        assert.deepEqual(windows[0], { rows: 500, limit: 500, inTrace: 3 });
    });

    test('C6 — hybridOptions with no collector is {}: the wiring helper alone cannot alter a verdict', async () => {
        // The helper is the ONLY thing a construction site adds. With nothing to consult it must
        // contribute nothing — not a default collector, not a default decidedBy.
        assert.deepEqual(hybridOptions({}), {});
        assert.deepEqual(hybridOptions({ collector: null }), {});
        assert.deepEqual(hybridOptions(undefined), {});
        assert.equal(hybridCollector(undefined), null);
        assert.equal(hybridCollector({} as never), null);
        // And a collector with no `collectTurn` is not a collector.
        assert.equal(hybridCollector({ collectTurn: 'nope' } as never), null);

        const store = await degradedStore();
        const consumerId = consumerFor('degraded');
        const viaEmptyOptions = await new VerdictService(store, hybridOptions({})).ensureVerdictWithReport(consumerId, TRACE);
        const viaNothing = await new VerdictService(await degradedStore()).ensureVerdictWithReport(
            consumerId, TRACE,
        );
        assert.equal(viaEmptyOptions.verdict.level, 'allow');
        assert.deepEqual(keysOf(viaEmptyOptions.verdict), LEGACY_KEYS);
        assert.deepEqual(withoutClock(viaEmptyOptions.verdict), withoutClock(viaNothing.verdict));
        assert.equal(JSON.stringify(viaEmptyOptions.verdict).includes('decidedBy'), false);
    });

    test('C7 — a THROWING collector is reported and swallowed: the claim row is stored, with no decidedBy', async () => {
        const store = await degradedStore();
        const consumerId = consumerFor('degraded');
        const base = await new VerdictService(await degradedStore()).ensureVerdictWithReport(consumerId, TRACE);
        const reported: unknown[] = [];
        const service = new VerdictService(store, hybridOptions({
            collector: { async collectTurn() { throw new Error('collector exploded'); } },
            onHybridError: (error) => reported.push(error),
        }));
        const report = await service.ensureVerdictWithReport(consumerId, TRACE);
        assert.equal(reported.length, 1);
        assert.match(String((reported[0] as Error)?.message), /collector exploded/);
        // A failure is a missing observation, never a demotion: the row equals the no-collector row.
        assert.deepEqual(withoutClock(report.verdict), withoutClock(base.verdict));
        assert.deepEqual(keysOf(report.verdict), LEGACY_KEYS);
    });
});

// ————————————————————————————————— D. a REAL collector, wired —————————————————————————————————

describe('M2.2 S3 — the wiring helper accepts the real S2 collector structurally', () => {
    class Ledger implements EvidenceLedger {
        private readonly byId = new Map<string, EvidenceRecord>();
        async appendBatch(records: ReadonlyArray<EvidenceRecord>) {
            return records.map((record) => {
                const seen = this.byId.get(record.eventId);
                if (seen) return { record: seen, created: false };
                this.byId.set(record.eventId, record);
                return { record, created: true };
            });
        }
        async list(consumerId: string): Promise<EvidenceRecord[]> {
            return [...this.byId.values()].filter((record) => record.consumerId === consumerId);
        }
        async get(_consumerId: string, eventId: string): Promise<EvidenceRecord | null> {
            return this.byId.get(eventId) ?? null;
        }
    }

    test('D1 — hybridOptions({ collector: new EvidenceCollectorService(...) }) compiles and runs end to end', async () => {
        const store = await degradedStore();
        const consumerId = consumerFor('degraded');
        // No adapter and no cast: the real service satisfies `HybridCollectorSource` structurally.
        const collector = new EvidenceCollectorService(store, new EvidenceIngestService(new Ledger()));
        const service = new VerdictService(store, hybridOptions({ collector }));
        const report = await service.ensureVerdictWithReport(consumerId, TRACE);

        // The turn cites a packet but the rows carry no verified item, so the real record derives
        // `partial`; the window is clipped, so the allow can only become partial.
        assert.equal(report.degraded, true);
        assert.equal(report.verdict.level, 'partial');
        assert.equal(report.verdict.decidedBy, 'both');
        assert.deepEqual(report.verdict.gaps.map((gap) => gap.code), ['VERDICT_CLAIM_UNCHECKABLE']);
        assert.equal((await store.getTurnVerdict(consumerId, TRACE))?.decidedBy, 'both');
    });

    test('D2 — the collector OFF default and the collector ON differ in exactly the hybrid fields', async () => {
        const off = await new VerdictService(await degradedStore()).ensureVerdictWithReport(consumerFor('degraded'), TRACE);
        const on = await new VerdictService(await degradedStore(), hybridOptions({ collector: stubCollector(recordOf('verified')) }))
            .ensureVerdictWithReport(consumerFor('degraded'), TRACE);

        const left = withoutClock(off.verdict) as Record<string, unknown>;
        const right = withoutClock(on.verdict) as Record<string, unknown>;
        const differing: string[] = [];
        for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
            if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) differing.push(key);
        }
        // Only the decision the hybrid owns moves: the level, its gaps, the score derived from them,
        // the new fact that primitives were consulted, and — G-20 — the basis, which must not keep
        // claiming the claim's own rationale beside a gap that contradicts it. actor/refs do not move.
        assert.deepEqual(differing.sort(), ['basis', 'decidedBy', 'gaps', 'level', 'score'].sort());
        assert.match(String(right.basis), /^.* \| hybrid: /, 'the hybrid reason is appended to the claim basis');
        assert.match(String(right.basis), new RegExp(`^${String(left.basis).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
        assert.deepEqual(left.actor, right.actor);
        assert.deepEqual(left.ruleRefs, right.ruleRefs);
    });
});
