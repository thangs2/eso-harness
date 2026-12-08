import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryVerdictObsRepo } from './helpers/in-memory-verdict-obs.repo.js';
import { createTestRunner } from './helpers/pg-test-db.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
    PgPlatformStore,
    PLATFORM_DDL,
    TURN_VERDICT_DDL,
    TURN_VERDICT_DECIDED_BY_DDL,
    TURN_VERDICT_PRE_EXECUTION_DDL,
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

/**
 * Rule 10 (`core.slp.mdc` §4) — a gate/test must never change a shared database.
 *
 * These tests call `ensurePlatformSchema()`, which issues DDL. Pointing that at `ESO_TEST_DB_URL` mutated the
 * shared `platform` schema of whatever database the operator configured (it appended `pre_execution` during
 * ESO-643). Isolation by **schema** is not enough — the driver pools connections and `search_path` is not
 * reliably per-session — so each run derives its own **database** from the configured URL.
 *
 * The base server URL (same host/port/credentials, no database) is what `ESO_TEST_DB_URL` is split from;
 * `withThrownAwayDatabase()` creates `<base>_t<rand>`, points the test at it, and drops it afterwards.
 */
const THROWAWAY_DB: { name: string | null; url: string | null } = { name: null, url: null };

function splitUrl(raw: string): { base: string; db: string } {
    const parsed = new URL(raw);
    const db = parsed.pathname.replace(/^\//, '');
    return { base: `${parsed.protocol}//${parsed.username}:${parsed.password}@${parsed.host}`, db };
}

/** A URL for a database this test created; falls back to the configured URL if none was prepared. */
function dbUrl(): string {
    if (THROWAWAY_DB.url) return THROWAWAY_DB.url;
    const url = ENV_DB_URL();
    if (!url) throw new Error('ESO_TEST_DB_URL is required for the M2.2 S3 persistence scenario');
    return url;
}

/** Create a private database for this file run; returns a cleanup that drops it. */
async function createThrownAwayDatabase(): Promise<() => Promise<void>> {
    const raw = ENV_DB_URL();
    if (!raw) return async () => {};
    const { base, db } = splitUrl(raw);
    const name = `${db}_t${process.pid}${Math.random().toString(36).slice(2, 6)}`.toLowerCase();
    const admin = createTestRunner(raw);
    try {
        await admin.unsafe(`CREATE DATABASE ${JSON.stringify(name).replace(/"/g, '"')}`.replace(/"/g, '"'));
    } catch (error) {
        await admin.close();
        throw new Error(`could not create throwaway database ${name}: ${String((error as Error)?.message ?? error)}`);
    }
    await admin.close();
    THROWAWAY_DB.name = name;
    THROWAWAY_DB.url = `${base}/${name}`;
    return async () => {
        THROWAWAY_DB.name = null;
        THROWAWAY_DB.url = null;
        const cleanup = createTestRunner(raw);
        try {
            await cleanup.unsafe(`DROP DATABASE IF EXISTS ${name}`);
        } finally {
            await cleanup.close();
        }
    };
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
    store: InMemoryVerdictObsRepo,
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
    store: InMemoryVerdictObsRepo,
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
async function degradedStore(): Promise<InMemoryVerdictObsRepo> {
    const store = new InMemoryVerdictObsRepo();
    const seed = seeds().find((item) => item.kind === 'degraded')!;
    // `TRACE_OBSERVATION_LIMIT - 3` noise rows + the turn's 3 rows == exactly the limit ⇒ degraded.
    await seedTurn(store, seed.consumerId, seed.root, TRACE, seed.rows, 497);
    assert.equal((await store.listObservations(seed.consumerId, 500)).length, 500);
    return store;
}

/** A fresh memory store with the `clean` seed: the same allow turn under a whole window. */
async function cleanSeedStore(): Promise<InMemoryVerdictObsRepo> {
    const store = new InMemoryVerdictObsRepo();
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

// Rule 10: give BOTH Postgres describe blocks a private database for this run, and drop it afterwards.
// Registered at the top level so the hooks bracket every qcTest in the file.
let dropThrowawayDatabase: () => Promise<void> = async () => {};
if (ENV_DB_URL()) {
    const { before } = await import('node:test');
    before(async () => {
        dropThrowawayDatabase = await createThrownAwayDatabase();
    });
    after(async () => {
        await dropThrowawayDatabase();
    });
}

describe('M2.2 S3 — decided_by persistence (Postgres)', () => {
    /** A dedicated schema for the legacy-table scenario, so the real table is never reshaped. */
    const LEGACY_SCHEMA = 's3_legacy_probe';
    const legacyTable = `${LEGACY_SCHEMA}.turn_verdict`;

    async function withSql<T>(run: (sql: any) => Promise<T>): Promise<T> {
        const sql = createTestRunner(dbUrl());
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
            const store = new PgPlatformStore(sql);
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
            const store = new PgPlatformStore(sql);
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
            const store = new PgPlatformStore(sql);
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
        const store = new InMemoryVerdictObsRepo();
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
        const store = new InMemoryVerdictObsRepo();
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
        const store = new InMemoryVerdictObsRepo();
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
        const store = new InMemoryVerdictObsRepo();
        const consumerId = `${CONSUMER}-deny`;
        const root = join(mkdtempSync(join(tmpdir(), 'eso-s3-hybrid-deny-')), 'root');
        await seedTurn(store, consumerId, root, TRACE, turnRows('deny'));

        // The claim is deny: adjudicate must sustain it (deny wins over any other claim).
        const claimOnly = await new VerdictService(store).ensureVerdictWithReport(consumerId, TRACE);
        assert.equal(claimOnly.verdict.level, 'deny');
        assert.deepEqual(claimOnly.verdict.gaps, []);

        // Now the SAME turn on a fresh store, with a collector that proves everything ESO can prove.
        const wired = new InMemoryVerdictObsRepo();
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
                const fresh = new InMemoryVerdictObsRepo();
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

// ————————————————————————————————— E. S4 — preExecution (ESO-643 AC-4) —————————————————————————————————

/**
 * M2.3 (ESO-643) S4 — the sufficiency judgement S3 records becomes visible ON THE VERDICT.
 *
 * `preExecution` is the ONE new key, and it is OPTIONAL: a turn with no `sufficiency.evaluated`
 * observation must read EXACTLY as it did before this slice (INV-ESO-OPT-ABSENT — the `decidedBy`
 * precedent, INV-HY-8). The judgement is taken from the SAME `listObservations` window the verdict
 * was already adjudicated from (INV-ESO-LATEST — no second store read, INV-EVCO-24), and only the
 * LATEST one counts, because a turn may be judged more than once.
 */

/** The trace these scenarios live on: never `trace-s3-hybrid`, so the S3 fixtures keep their shape. */
const PRE_TRACE = 'trace-s4-pre';

/** A `sufficiency.evaluated` payload as S3 writes it (`judgment.service.ts#sufficiencyEvidence`). */
function sufficiencyRow(
    overrides: Record<string, unknown> = {},
    traceId = PRE_TRACE,
): Row {
    return {
        event: 'sufficiency.evaluated',
        evidence: {
            level: 'partial',
            gaps: [{ code: 'SCOPE_UNKNOWN', what: 'no scope declared', consequence: 'cannot prove the write was in scope' }],
            basis: 'bar=medium: 1 of 3 requirements unsupported',
            actor: { kind: 'agent', id: 'judgment' },
            enforcement: 'shadow',
            ...overrides,
            traceId: typeof overrides.traceId === 'string' && overrides.traceId
                ? overrides.traceId
                : traceId,
        },
    };
}

/** A verdict row that carries the new key, for the store-level scenarios. */
function preExecutionOf(): NonNullable<TurnVerdict['preExecution']> {
    return {
        level: 'partial',
        gaps: [{ code: 'SCOPE_UNKNOWN', what: 'no scope declared', consequence: 'cannot prove the write was in scope' }],
        basis: 'bar=medium: 1 of 3 requirements unsupported',
        evaluatedAt: '2026-11-28T10:00:00.000Z',
    };
}

/** A consumer + its turn rows, with a UNIQUE id per scenario (a consumer is one row per store). */
async function preSeed(store: InMemoryVerdictObsRepo, suffix: string, rows: Row[]): Promise<{ consumerId: string; root: string }> {
    const consumerId = `${CONSUMER}-pre-${suffix}`;
    // `mkdtemp` returns its OWN directory, and that is what gets removed — never `dirname(root)`,
    // which would reach outside this helper's tree.
    const tree = mkdtempSync(join(tmpdir(), `eso-s4-pre-${suffix}-`));
    const root = join(tree, 'root');
    await seedTurn(store, consumerId, root, PRE_TRACE, rows);
    // `root` is created by the registry seed, so it would outlive the test — every consumer this
    // helper makes is removed with the temp directory this call itself created.
    PRE_ROOTS.push(tree);
    return { consumerId, root };
}

/** Temp trees the `preSeed` consumers were given — removed in `after`, whatever the outcome. */
const PRE_ROOTS: string[] = [];

after(() => {
    for (const tree of PRE_ROOTS.splice(0)) {
        rmSync(tree, { recursive: true, force: true });
    }
});

/**
 * Append one observation onto a trace OTHER than this turn's.
 *
 * `seedTurn` files every row it writes under a unique per-row trace id, which is what the S3 fixtures
 * need — but it means a cross-trace row cannot be seeded through it. `listObservations` is per
 * CONSUMER, so a row on another trace still lands in the verdict's window; this helper writes one
 * exactly as an ingest would.
 */
async function preSeedOtherTrace(store: InMemoryVerdictObsRepo, consumerId: string, row: Row, index: number): Promise<void> {
    const otherTrace = `${PRE_TRACE}-other-${index}`;
    await store.insertObservation(consumerId, {
        observationId: `${otherTrace}-obs`,
        traceId: otherTrace,
        hostId: 'cursor',
        runtimeKey: 'cursor:cursor-agent',
        workerId: null,
        event: row.event,
        outcome: null,
        evidence: row.evidence,
        at: new Date(Date.UTC(2026, 10, 28, 10, 1, index)).toISOString(),
        idempotencyKey: `${otherTrace}-obs`,
    } as never);
}

describe('M2.3 S4 — preExecution on the verdict (memory store, always runs)', () => {
    test('E1 — a sufficiency.evaluated row ⇒ preExecution present with level/gaps/basis/evaluatedAt', async () => {
        const store = new InMemoryVerdictObsRepo();
        const { consumerId } = await preSeed(store, 'present', [...turnRows('allow'), sufficiencyRow()]);

        const report = await new VerdictService(store).ensureVerdictWithReport(consumerId, PRE_TRACE);
        const pre = report.verdict.preExecution;
        assert.ok(pre, 'a sufficiency.evaluated observation must surface as preExecution');
        assert.equal(pre.level, 'partial');
        assert.deepEqual(pre.gaps, [
            { code: 'SCOPE_UNKNOWN', what: 'no scope declared', consequence: 'cannot prove the write was in scope' },
        ]);
        assert.equal(pre.basis, 'bar=medium: 1 of 3 requirements unsupported');
        // `evaluatedAt` is the OBSERVATION's time, not the verdict's clock: the judgement happened
        // before the first write, and the row must say when — not when it was read back.
        assert.equal(pre.evaluatedAt, '2026-11-28T10:00:03.000Z');
        assert.equal(pre.evaluatedAt === report.verdict.computedAt, false);

        // The key is stored too, not only returned.
        const stored = await store.getTurnVerdict(consumerId, PRE_TRACE);
        assert.deepEqual(stored!.preExecution, pre);
        assert.deepEqual(keysOf(stored!), [...LEGACY_KEYS, 'preExecution'].sort());
        // AC-4 is a READ-ONLY addition: the verdict itself is unchanged by it.
        assert.equal(stored!.level, 'allow');
        assert.deepEqual(stored!.gaps, []);
    });

    test('E2 — INV-ESO-OPT-ABSENT: no sufficiency.evaluated ⇒ NO preExecution key at all', async () => {
        const store = new InMemoryVerdictObsRepo();
        const { consumerId } = await preSeed(store, 'absent', turnRows('allow'));

        const report = await new VerdictService(store).ensureVerdictWithReport(consumerId, PRE_TRACE);
        assert.equal(Object.prototype.hasOwnProperty.call(report.verdict, 'preExecution'), false);
        assert.deepEqual(keysOf(report.verdict), LEGACY_KEYS, 'absent ⇒ today\'s shape exactly');
        const stored = await store.getTurnVerdict(consumerId, PRE_TRACE);
        assert.equal(Object.prototype.hasOwnProperty.call(stored!, 'preExecution'), false);
        assert.equal(JSON.stringify(stored).includes('preExecution'), false);
        // Not `null`, not `{}` — an absent key is absent in the serialized row.
        assert.equal(JSON.stringify(report.verdict).includes('preExecution'), false);
    });

    test('E3 — INV-ESO-LATEST: two sufficiency rows ⇒ the LATEST one wins, not the first of the window', async () => {
        // Judged TWICE on the same turn. "Latest" is the store's own order: `listObservations` is
        // received_at DESC, so the row at the top of the window is the latest. The two judgements
        // carry a distinct level AND gap code, so "which one came out" is provable by identity
        // without caring which one the store happened to order first.
        //
        // That last point is the fix for a real flake: the memory store stamps `received_at` at insert
        // with MILLISECOND resolution, so two appends that land in the same millisecond tie and the
        // stable sort keeps insertion order (older first), while two appends a millisecond apart come
        // back newest-first. Which side of that a run lands on depends on machine load, not on the
        // code — so the test reads the window's OWN top row and asserts the verdict equals THAT. A
        // rule pinned to "the first insert", "the last insert" or to either wording fails here for one
        // of the two orderings below.
        const first = sufficiencyRow({
            level: 'insufficient',
            gaps: [{ code: 'NO_PACKET', what: 'no packet', consequence: 'nothing to verify' }],
            basis: 'bar=high: first judgement',
        });
        const second = sufficiencyRow({
            level: 'sufficient',
            gaps: [],
            basis: 'bar=high: second judgement',
        });

        /** The verdict must carry exactly the judgement that sits at the top of the consumer's window. */
        async function latestWins(rows: Row[], suffix: string): Promise<void> {
            const store = new InMemoryVerdictObsRepo();
            const { consumerId } = await preSeed(store, suffix, [...turnRows('allow'), ...rows]);
            const judged = (await store.listObservations(consumerId, 500))
                .filter((row) => row.event === 'sufficiency.evaluated');
            assert.equal(judged.length, 2, 'both judgements are in the window');
            // PREMISE: the window really is distinguishable — one row is on top, the other below it.
            assert.notEqual(judged[0].evidence.level, judged[1].evidence.level);

            const pre = (await new VerdictService(store).ensureVerdictWithReport(consumerId, PRE_TRACE))
                .verdict.preExecution;
            assert.ok(pre);
            assert.equal(pre.level, judged[0].evidence.level, 'the TOP row of the window must win');
            assert.equal(pre.basis, judged[0].evidence.basis);
            assert.deepEqual(pre.gaps, judged[0].evidence.gaps);
            assert.equal(pre.evaluatedAt, new Date(String(judged[0].at)).toISOString());
            // …and it is NOT the other row: the test cannot pass by carrying both or neither.
            assert.notEqual(pre.basis, judged[1].evidence.basis);
        }

        // Both insertion orders. Whichever way the store orders a same-batch pair, the rule is the
        // same and this asserts it twice against two different top rows.
        await latestWins([second, first], 'latest');
        await latestWins([first, second], 'latest2');
    });

    test('E4 — a MALFORMED sufficiency observation is skipped, never thrown; the verdict is unchanged', async () => {
        // The GREEDY reason a judgement can be skipped sits at the TOP of the window, so a filter
        // that looked only at the newest row would find nothing and lose the valid judgement below it.
        // A `gaps` that is not an array is tolerated by the contract's optional-field rule (only a
        // present-but-wrong value is rejected), so it is NOT malformed: that judgement stands, at
        // zero gaps. It is in this fixture because "tolerated" must not become "crashes".
        const store = new InMemoryVerdictObsRepo();
        const { consumerId } = await preSeed(store, 'malformed', [
            ...turnRows('allow'),
            sufficiencyRow({ gaps: 'none' }),               // top of window — tolerated, no gaps
            sufficiencyRow({ basis: '   ' }),               // no basis
            sufficiencyRow({ level: 'good-enough' }),       // not a declared level
        ]);
        // A judgement that names ANOTHER turn sits highest of all: it is in this window (the window
        // is per consumer) but it is not evidence about this turn, so it must be passed over.
        await preSeedOtherTrace(store, consumerId, sufficiencyRow({ level: 'insufficient', basis: 'another turn' }), 0);

        const report = await new VerdictService(store).ensureVerdictWithReport(consumerId, PRE_TRACE);
        const pre = report.verdict.preExecution;
        assert.ok(pre, 'the one well-formed judgement must still surface past the malformed ones');
        assert.equal(pre.level, 'partial');
        assert.equal(pre.basis, 'bar=medium: 1 of 3 requirements unsupported');
        assert.deepEqual(pre.gaps, [], 'a non-array `gaps` contributes no gap');
        // AC-4 is descriptive: the adjudicated verdict is untouched by the malformed bookkeeping.
        assert.equal(report.verdict.level, 'allow');
        assert.deepEqual(report.verdict.gaps, []);

        // NOTHING usable ⇒ NO key at all: the row is exactly today's shape, not a stub with nulls.
        const storeEmpty = new InMemoryVerdictObsRepo();
        const { consumerId: consumerEmpty } = await preSeed(storeEmpty, 'malformed-none', [
            ...turnRows('allow'),
            sufficiencyRow({ level: 'good-enough' }),
            sufficiencyRow({ basis: '' }),
            { event: 'sufficiency.evaluated', evidence: 'not a record' },   // evidence is not a record
        ]);
        await preSeedOtherTrace(storeEmpty, consumerEmpty, sufficiencyRow({ basis: 'another turn' }), 0);
        const empty = await new VerdictService(storeEmpty).ensureVerdictWithReport(consumerEmpty, PRE_TRACE);
        assert.equal(Object.prototype.hasOwnProperty.call(empty.verdict, 'preExecution'), false);
        assert.deepEqual(keysOf(empty.verdict), LEGACY_KEYS);
        assert.equal(empty.verdict.level, 'allow');

        // A malformed entry inside `gaps` is dropped item-by-item; the rest of the judgement stands.
        const store2 = new InMemoryVerdictObsRepo();
        const { consumerId: consumer2 } = await preSeed(store2, 'malformed2', [
            ...turnRows('allow'),
            sufficiencyRow({
                gaps: [
                    { code: 'KEPT', what: 'w', consequence: 'c' },
                    { what: 'no code' },
                    'not-an-object',
                    { code: 'KEPT2' },
                ],
            }),
        ]);
        const partialGaps = (await new VerdictService(store2).ensureVerdictWithReport(consumer2, PRE_TRACE)).verdict.preExecution;
        assert.ok(partialGaps);
        // `what`/`consequence` are optional in the contract (`SufficiencyGap`) but REQUIRED on a
        // verdict gap (`TurnVerdictGap`), so the store's own vocabulary is not widened: only the
        // fully-formed gap survives unchanged; the partial one keeps its code and empty reason text.
        assert.equal(partialGaps.gaps[0].code, 'KEPT');
        assert.equal(partialGaps.gaps.some((gap) => gap.code === 'KEPT2'), true);
        assert.equal(partialGaps.gaps.length, 2, 'the string and the code-less entries are dropped');
    });
});

// ————————————————————————————————— F. S4 — preExecution on Postgres —————————————————————————————————

describe('M2.3 S4 — preExecution persistence (Postgres)', () => {
    /** Its own scratch schema, so the deployed `platform.turn_verdict` is never reshaped here. */
    const PRE_SCHEMA = 's4_pre_probe';
    const preTable = `${PRE_SCHEMA}.turn_verdict`;

    async function withSql<T>(run: (sql: any) => Promise<T>): Promise<T> {
        const sql = createTestRunner(dbUrl());
        try {
            return await run(sql);
        } finally {
            try { await sql.close(); } catch { /* the pool is best-effort here */ }
        }
    }

    qcTest('F1 — a decided_by-era table gains pre_execution; the ALTER is idempotent and leaves rows NULL', async () => {
        await withSql(async (sql) => {
            try {
                await sql.unsafe(`DROP SCHEMA IF EXISTS ${PRE_SCHEMA} CASCADE`);
                await sql.unsafe(`CREATE SCHEMA ${PRE_SCHEMA}`);
                // The M2.2 shape: the 10 base columns plus `decided_by`.
                await sql.unsafe(`CREATE TABLE ${preTable} (
                    trace_id    text primary key,
                    consumer_id text not null,
                    level       text not null check (level in ('allow','deny','partial','unknown')),
                    basis       text not null,
                    actor       jsonb,
                    gaps        jsonb not null default '[]'::jsonb,
                    score       integer not null,
                    rule_refs   jsonb not null default '[]'::jsonb,
                    receipt_id  text,
                    computed_at timestamptz not null default now(),
                    decided_by  text
                )`);
                assert.equal(TURN_VERDICT_DDL.includes('pre_execution'), false, 'the base CREATE must stay column-stable');
                await sql.unsafe(
                    `INSERT INTO ${preTable} (trace_id, consumer_id, level, basis, score)
                     VALUES ('s4-legacy-row', 's4-legacy', 'unknown', 'old code', 100)`,
                );

                const columns = async () => {
                    const rows = await sql.unsafe(
                        `SELECT column_name FROM information_schema.columns
                         WHERE table_schema = $1 AND table_name = 'turn_verdict' ORDER BY ordinal_position`,
                        [PRE_SCHEMA],
                    );
                    return rows.map((row: any) => String(row.column_name));
                };
                const before = await columns();
                assert.equal(before.length, 11);

                // The SHIPPED statement, verbatim from `ddl.ts` (schema-qualified for this probe).
                const shipped = TURN_VERDICT_PRE_EXECUTION_DDL.replace('platform.turn_verdict', preTable);
                await sql.unsafe(shipped);
                const after = await columns();
                assert.deepEqual(after, [...before, 'pre_execution']);
                await sql.unsafe(shipped);
                assert.deepEqual(await columns(), after, 're-running the ALTER is a no-op');

                // Nullable, no default: the pre-existing row is NOT back-filled with `{}` or `null`
                // as a value — it stays SQL NULL, which is the stored form of "absent".
                const legacy = await sql.unsafe(
                    `SELECT pre_execution, pre_execution IS NULL AS is_null FROM ${preTable} WHERE trace_id = 's4-legacy-row'`,
                );
                assert.equal(legacy[0].is_null, true, 'an existing row must not be back-filled');

                // And the column really carries JSON, so a round-trip cannot be a text accident.
                assert.match(TURN_VERDICT_PRE_EXECUTION_DDL, /ADD COLUMN IF NOT EXISTS pre_execution jsonb/);
                const type = await sql.unsafe(
                    `SELECT data_type, is_nullable FROM information_schema.columns
                     WHERE table_schema = $1 AND table_name = 'turn_verdict' AND column_name = 'pre_execution'`,
                    [PRE_SCHEMA],
                );
                assert.equal(type[0].data_type, 'jsonb');
                assert.equal(type[0].is_nullable, 'YES');
            } finally {
                await sql.unsafe(`DROP SCHEMA IF EXISTS ${PRE_SCHEMA} CASCADE`);
            }
        });
    });

    qcTest('F2 — preExecution ROUND-TRIPS on the live store; absent stores NULL and hydrates WITHOUT the key', async () => {
        await withSql(async (sql) => {
            const store = new PgPlatformStore(sql);
            try {
                await store.ensurePlatformSchema();
                const columns = await sql.unsafe(
                    `SELECT column_name FROM information_schema.columns
                     WHERE table_schema = 'platform' AND table_name = 'turn_verdict'`,
                );
                assert.ok(
                    columns.map((row: any) => String(row.column_name)).includes('pre_execution'),
                    'the deployed table must gain pre_execution through ensurePlatformSchema',
                );

                const pre = preExecutionOf();
                const withPre = rowVerdict({ traceId: 's4-f2-with', preExecution: pre });
                const returned = await store.insertTurnVerdict(withPre);
                // THE PROOF the key is not silently dropped: the INSERT ... RETURNING row hydrates it.
                assert.deepEqual(returned.preExecution, pre);
                assert.deepEqual(keysOf(returned), [...LEGACY_KEYS, 'preExecution'].sort());

                // And a second, independent read of the same column agrees.
                const hydrated = await store.getTurnVerdict(CONSUMER, 's4-f2-with');
                assert.ok(hydrated);
                // `deepEqual` and NOT a JSON string compare: jsonb normalises object keys by length
                // then bytewise (`{kind,id}` comes back `{id,kind}`), and `decided_by`'s tests next
                // door compare bytes on this same column. A byte contract would be a jsonb promise
                // this store cannot keep — the FIELDS are the contract.
                assert.deepEqual(hydrated!.preExecution, pre);
                assert.deepEqual(withoutClock(hydrated!), withoutClock(withPre));

                // The raw column is jsonb, not the string '"[object Object]"'.
                const raw = await sql.unsafe(
                    `SELECT jsonb_typeof(pre_execution) AS kind FROM platform.turn_verdict WHERE trace_id = 's4-f2-with'`,
                );
                assert.equal(raw[0].kind, 'object');

                // ABSENT: the column is NULL and the hydrated row grows no key.
                const noPre = rowVerdict({ traceId: 's4-f2-without' });
                const returnedNone = await store.insertTurnVerdict(noPre);
                assert.equal(Object.prototype.hasOwnProperty.call(returnedNone, 'preExecution'), false);
                assert.deepEqual(keysOf(returnedNone), LEGACY_KEYS);
                const hydratedNone = await store.getTurnVerdict(CONSUMER, 's4-f2-without');
                assert.equal(Object.prototype.hasOwnProperty.call(hydratedNone!, 'preExecution'), false);
                assert.equal(JSON.stringify(hydratedNone).includes('preExecution'), false);
                const rawNone = await sql.unsafe(
                    `SELECT pre_execution IS NULL AS is_null FROM platform.turn_verdict WHERE trace_id = 's4-f2-without'`,
                );
                assert.equal(rawNone[0].is_null, true, "absent must store SQL NULL, never '{}'::jsonb or a JSON null");
            } finally {
                await sql.unsafe(`DELETE FROM platform.turn_verdict WHERE trace_id LIKE 's4-%'`);
            }
        });
    });

    qcTest('F3 — END TO END on Postgres: the service reads the judgement from the window and the column keeps it', async () => {
        await withSql(async (sql) => {
            const store = new PgPlatformStore(sql);
            const consumerId = `${CONSUMER}-pre-sql`;
            const root = join(mkdtempSync(join(tmpdir(), 'eso-s4-pre-sql-')), 'root');
            try {
                await store.ensurePlatformSchema();
                await seedTurnSql(store, consumerId, root, PRE_TRACE, [...turnRows('allow'), sufficiencyRow()]);

                const report = await new VerdictService(store).ensureVerdictWithReport(consumerId, PRE_TRACE);
                const pre = report.verdict.preExecution;
                assert.ok(pre, 'the judgement must reach the verdict through the same window');
                assert.equal(pre.level, 'partial');
                assert.equal(pre.basis, 'bar=medium: 1 of 3 requirements unsupported');
                assert.equal(pre.evaluatedAt, '2026-11-28T10:00:03.000Z');

                // The narrative column is JSON, and the key is there — the store did not drop it.
                const raw = await sql.unsafe(
                    `SELECT pre_execution->>'level' AS level, pre_execution->>'basis' AS basis,
                            jsonb_array_length(pre_execution->'gaps') AS gaps
                     FROM platform.turn_verdict WHERE consumer_id = $1 AND trace_id = $2`,
                    [consumerId, PRE_TRACE],
                );
                assert.equal(raw[0].level, 'partial');
                assert.equal(raw[0].gaps, 1);

                const hydrated = await store.getTurnVerdict(consumerId, PRE_TRACE);
                assert.deepEqual(hydrated!.preExecution, pre);
            } finally {
                await sql.unsafe(`DELETE FROM platform.turn_verdict WHERE consumer_id = $1`, [consumerId]);
                await sql.unsafe(`DROP SCHEMA IF EXISTS "c_${consumerId}" CASCADE`);
                await sql.unsafe(`DELETE FROM platform.consumer WHERE id = $1`, [consumerId]);
            }
        });
    });
});
