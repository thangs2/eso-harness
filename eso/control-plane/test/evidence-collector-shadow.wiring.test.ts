import { describe, expect, it } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {  type PlatformStore } from '../src/platform/registry/store.js';
import { EvidenceIngestService, type EvidenceRecord } from '../src/modules/ingest/ingest.service.js';
import type { EvidenceLedger } from '../src/modules/ingest/ingest.service.js';
import {
    TRACE_OBSERVATION_LIMIT,
    VerdictService,
    adjudicate,
    type TurnVerdict,
} from '../src/modules/verdict/verdict.service.js';
// M2.2 (ESO-641): the injection point that turns a collector into `VerdictOptions`.
import { hybridOptions } from '../src/modules/verdict/hybrid-verdict.wiring.js';
import {
    EvidenceCollectorService,
    envelopeEventId,
    type CollectorRecord,
} from '../src/modules/evidence-collector/index.js';
import {
    attachVerdictShadow,
    type ShadowObservations,
    type ShadowReport,
    type VerdictShadowOptions,
} from '../src/modules/evidence-collector/verdict-shadow.wiring.js';
import { InMemoryVerdictObsRepo } from './helpers/in-memory-verdict-obs.repo.js';

/**
 * M2.1 (ESO-640) S3 — the shadow attach point.
 *
 * The slice's one rule: the persisted verdict is byte-identical with and without the collector, and
 * the collector is OFF by default. The AC-4 test below proves it the only way that means anything:
 * the SAME seeded store fixture is run twice — once with no collector, once with the real S2
 * collector — and the two stored rows are compared as JSON bytes and as key sets.
 *
 * The non-vacuity gate is the mutation table in the S3 build report: a shadow field contributed to
 * the verdict / the try-catch removed / the collector defaulted ON each turn a named test red.
 */

const TRACE = 'trace-s3-1';

/**
 * A clock reading the ingest contract accepts: `collectedAt` becomes `occurred_at`, which must not
 * be in the future (`FUTURE_SKEW_MS` = 60s). A fixed past instant also makes the replay comparable.
 */
const COLLECTED_AT = '2026-11-28T10:00:05.000Z';

/**
 * The 10 keys every stored verdict carried before M2.2 (ESO-641). Deliberately NOT named
 * `VERDICT_KEYS`: `TurnVerdict` now also has an OPTIONAL `decidedBy`, so the full key set is no
 * longer one fixed list — it is these ten, plus `decidedBy` iff primitives were consulted
 * (INV-HY-8). A single flat list could only assert one of the two cases and would silently pin the
 * other as absent. `verdictKeys()` below returns the list for the run being made.
 */
const LEGACY_VERDICT_KEYS = [
    'actor',
    'basis',
    'computedAt',
    'consumerId',
    'gaps',
    'level',
    'receiptId',
    'ruleRefs',
    'score',
    'traceId',
];

/**
 * The exact key set a stored verdict must have for a given run. `decidedBy` is present ONLY when a
 * hybrid collector was consulted; with no collector — every case in this file today — the key is
 * absent, so optionality stays real and is asserted as such.
 */
function verdictKeys(hybridConsulted = false): string[] {
    return hybridConsulted ? [...LEGACY_VERDICT_KEYS, 'decidedBy'].sort() : [...LEGACY_VERDICT_KEYS];
}

interface Fixture {
    name: string;
    consumerId: string;
    store: InMemoryVerdictObsRepo;
    root: string;
    /** The verdict's own observation window — what the shadow is handed so it re-reads nothing. */
    observations: () => Promise<ShadowObservations>;
}

/**
 * F-1 — the identity of the turn under test. `seedFixture` seeds a STORE + turn, not a consumer:
 * the consumer id and its root are inputs, so two runs over the same turn are two runs over the
 * SAME consumer on the SAME bytes. They used to be derived from the fixture name
 * (`c-s3-<name>` + a fresh `mkdtempSync`), which made "with collector" and "without collector" two
 * different consumers on two different roots — and then compared their rows as if they were one.
 *
 * The canonical identity is fixed for the whole file: `AC4_CONSUMER` / `AC4_ROOT`.
 */
interface SeedOptions {
    noise?: number;
    /** Defaults to the canonical AC-4 identity (one consumer, one root for every fixture). */
    consumerId?: string;
    root?: string;
}

const AC4_CONSUMER = 'c-s3-ac4';
/** The one root the AC-4 turn's bytes live in; created once, hashed identically by every run. */
const AC4_ROOT = mkdtempSync(join(tmpdir(), 'eso-s3-ac4-'));

/** A fresh consumer row on a fresh store, seeding the SAME turn on the SAME root every time. */
async function seedFixture(name: string, options: SeedOptions = {}): Promise<Fixture> {
    const consumerId = options.consumerId ?? AC4_CONSUMER;
    const store = new InMemoryVerdictObsRepo();
    const root = options.root ?? AC4_ROOT;
    const consumer = {
        id: consumerId,
        name: consumerId,
        root,
        sdlcRoot: null,
        schemaName: consumerId,
        status: 'active',
        version: 1,
        storageMode: 'schema',
        materializedHash: null,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
    };
    store.insertConsumer(consumer as any);

    const file = 'src/example.ts';
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), 'export const answer = 42;\n');

    // `listObservations` is newest-first by `received_at`, which the store stamps at INSERT time.
    // Rows of a different trace are therefore written FIRST, so they fill the window BELOW this
    // turn's own rows instead of pushing them out of it.
    await seedNoise(store, consumerId, options.noise ?? 0, name);

    // A full allow turn: decision + packet + action, with a jev the comparator can read.
    const rows: Array<[string, Record<string, unknown>]> = [
        [
            'decision.recorded',
            {
                winner: 'plan',
                verdict: 'allow',
                basis: 'rule core.slp says build then verify',
                refs: [{ kind: 'rule', path: 'agents/rules/core.slp.mdc', line: 42 }],
                actor: { kind: 'host', id: 'cursor', role: 'builder' },
                jev: { mode: 'assert', consent: true, confidence: 0.9, band: 'rule', decision: 'allow', reason: 'slp' },
                schemaVersion: 1,
            },
        ],
        ['evidence.packet', { hash: 'sha256:abc123', actor: { kind: 'host', id: 'cursor' }, specVersion: '1' }],
        ['action.recorded', { tool: 'apply_patch', outcome: 'PASS', files: [file], actor: { kind: 'host', id: 'cursor' } }],
    ];
    for (const [index, [event, evidence]] of rows.entries()) {
        await store.insertObservation(consumerId, {
            observationId: `${TRACE}-obs-${index}`,
            traceId: TRACE,
            hostId: 'cursor',
            runtimeKey: 'cursor:cursor-agent',
            workerId: null,
            event,
            outcome: null,
            evidence,
            at: new Date(Date.UTC(2026, 10, 28, 10, 0, index)).toISOString(),
            idempotencyKey: randomUUID(),
        });
    }

    return {
        name,
        consumerId,
        store,
        root,
        observations: async () => {
            const read = await store.listObservations(consumerId, TRACE_OBSERVATION_LIMIT);
            return { rows: read, limit: TRACE_OBSERVATION_LIMIT };
        },
    };
}

/** Rows of a DIFFERENT trace, each its own trace id: the verdict's filter, not absence, excludes them. */
async function seedNoise(store: InMemoryVerdictObsRepo, consumerId: string, count: number, tag: string): Promise<void> {
    for (let index = 0; index < count; index += 1) {
        await store.insertObservation(consumerId, {
            observationId: `${tag}-noise-${index}`,
            traceId: `${tag}-noise-${index}`,
            hostId: 'cursor',
            runtimeKey: 'cursor:cursor-agent',
            workerId: null,
            event: 'noise.recorded',
            outcome: null,
            evidence: {},
            at: new Date(Date.UTC(2026, 10, 28, 9, 0, 0, index)).toISOString(),
            idempotencyKey: randomUUID(),
        });
    }
}

/**
 * Run one turn the way an attach site would: compute + persist the verdict, then hand the verdict
 * AND its own window to the shadow attach point. Returns the stored row as the store kept it.
 */
async function runTurn(
    fixture: Fixture,
    attach: { options: (verdict: TurnVerdict) => VerdictShadowOptions } | null,
): Promise<{ verdict: TurnVerdict; stored: TurnVerdict | null; shadow: ShadowReport | null }> {
    const service = new VerdictService(fixture.store);
    const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
    const verdict = report.verdict;
    let shadow: ShadowReport | null = null;
    if (attach) {
        const attached = await attachVerdictShadow(
            fixture.consumerId,
            TRACE,
            verdict,
            attach.options(verdict),
        );
        shadow = attached.shadow;
        // The attach point must hand back the very object it was given, never a decorated copy.
        expect(attached.verdict).toBe(verdict);
    }
    const stored = await fixture.store.getTurnVerdict(fixture.consumerId, TRACE);
    return { verdict, stored, shadow };
}

/** An append-only ledger that counts `ingest` entries — one per turn (INV-EVCO-12). */
class SpyLedger implements EvidenceLedger {
    readonly appended: EvidenceRecord[][] = [];
    private readonly byId = new Map<string, EvidenceRecord>();

    async appendBatch(records: ReadonlyArray<EvidenceRecord>) {
        this.appended.push([...records]);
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
}

/** A collector that counts every call AND every store read, so "once per turn" is measured. */
interface CountingCollector {
    collector: EvidenceCollectorService;
    calls: () => number;
    storeReads: () => number;
    lastRecord: () => CollectorRecord | null;
    ledger: SpyLedger;
}

function countingCollector(store: InMemoryVerdictObsRepo): CountingCollector {
    const ledger = new SpyLedger();
    const ingest = new EvidenceIngestService(ledger);
    let calls = 0;
    let reads = 0;
    let last: CollectorRecord | null = null;
    const spyStore = new Proxy(store, {
        get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (property === 'listObservations' && typeof value === 'function') {
                return (...args: unknown[]) => {
                    reads += 1;
                    return (value as (...inner: unknown[]) => unknown).apply(target, args);
                };
            }
            return typeof value === 'function' ? value.bind(target) : value;
        },
    }) as InMemoryVerdictObsRepo;
    const collector = new EvidenceCollectorService(spyStore, ingest);
    const wrapped = {
        collectTurn: async (consumerId: string, traceId: string, opts?: Parameters<EvidenceCollectorService['collectTurn']>[2]) => {
            calls += 1;
            const result = await collector.collectTurn(consumerId, traceId, opts);
            last = result.record;
            return result;
        },
    } as unknown as EvidenceCollectorService;
    return {
        collector: wrapped,
        calls: () => calls,
        storeReads: () => reads,
        lastRecord: () => last,
        ledger,
    };
}

describe('S3 — AC-4: the stored verdict is byte-identical with and without the collector', () => {
    it('ONE turn, two runs: identical JSON bytes, identical key set, collector ON vs OFF', async () => {
        const withCollector = await seedFixture('byte');
        const spy = countingCollector(withCollector.store);
        const ran = await runTurn(withCollector, {
            options: (verdict) => ({ collector: spy.collector, collectedAt: COLLECTED_AT, observations: undefined }),
        });
        expect(ran.shadow?.persisted).toBe(true);
        expect(spy.calls()).toBe(1);

        // F-1: the SAME turn — one consumer, one root, one trace — on a fresh store. Before this,
        // the second run was a different consumer (`c-s3-byte` × `mkdtempSync`) and the comparison
        // below was between two different turns.
        const withoutCollector = await seedFixture('byte');
        expect(withoutCollector.consumerId).toBe(withCollector.consumerId);
        expect(withoutCollector.root).toBe(withCollector.root);
        const plain = await runTurn(withoutCollector, null);

        // The turn is the same turn: same consumer id on both stored rows, same trace.
        expect((ran.stored as TurnVerdict).consumerId).toBe(AC4_CONSUMER);
        expect((plain.stored as TurnVerdict).consumerId).toBe(AC4_CONSUMER);
        expect((ran.stored as TurnVerdict).traceId).toBe(TRACE);
        expect((plain.stored as TurnVerdict).traceId).toBe(TRACE);
        expect(withCollector.consumerId).toBe(AC4_CONSUMER);
        expect(withCollector.root).toBe(AC4_ROOT);

        expect(plain.shadow).toBeNull();
        expect(ran.stored).not.toBeNull();
        expect(plain.stored).not.toBeNull();

        // `computedAt` is the verdict's own wall clock (it is not input to anything); it is the ONLY
        // field a shadow could plausibly shift, so pin it to a known value and compare in three steps.
        const pin = (row: TurnVerdict | null) => ({ ...(row as TurnVerdict), computedAt: 'PINNED' });

        // (a) field by field, key by key: identical.
        expect(Object.keys(ran.stored as object).sort()).toEqual(Object.keys(plain.stored as object).sort());
        // No collector is consulted on this path, so the row is the 10-key pre-hybrid shape: the
        // optional `decidedBy` is ABSENT, not defaulted to `null` or `'claim'` (INV-HY-8).
        expect(Object.keys(ran.stored as object).sort()).toEqual(verdictKeys(false));
        expect(Object.keys(ran.stored as object)).not.toContain('decidedBy');
        expect(pin(ran.stored)).toEqual(pin(plain.stored));

        // (b) byte-identical JSON once the single volatile field is pinned.
        expect(JSON.stringify(pin(ran.stored))).toBe(JSON.stringify(pin(plain.stored)));
        expect(JSON.stringify(pin(ran.verdict))).toBe(JSON.stringify(pin(plain.verdict)));

        // (c) nothing EXCEPT `computedAt` may differ — a shadow that touched any other field would
        // show up here as a second differing key. The extra `computedAt` key is the point of the test.
        //
        // ESO-644: this used to assert `differingKeys` was EXACTLY `['computedAt']`, i.e. it demanded
        // the two runs land in different milliseconds. `computedAt` is `new Date().toISOString()`, which
        // has millisecond precision, so when the two runs fall inside the same millisecond the key does
        // NOT differ and the list comes back empty — a flake that showed up roughly once in 15 full-suite
        // runs and never when this file ran alone. The intent was never "the clock must move"; it was
        // "the collector must not touch anything else", which holds in both cases.
        const differingKeys: string[] = [];
        for (const key of Object.keys(plain.stored as object).sort()) {
            const left = JSON.stringify((ran.stored as Record<string, unknown>)[key]);
            const right = JSON.stringify((plain.stored as Record<string, unknown>)[key]);
            if (left !== right) differingKeys.push(key);
        }
        expect(differingKeys.every((key) => key === 'computedAt')).toBe(true);

        // And the collector really did run against THIS turn — same trace, same consumer — so the
        // equality is not vacuous.
        const collected = spy.lastRecord() as CollectorRecord;
        expect(collected.turn.traceId).toBe(TRACE);
        expect(collected.consumer.id).toBe(AC4_CONSUMER);
        expect(collected.consumer.root).toBe(AC4_ROOT);
    });

    it('F-1: the shadow reduces the verdict\'s OWN window, not a re-read of the store (INV-EVCO-24)', async () => {
        const fixture = await seedFixture('window');
        const service = new VerdictService(fixture.store);
        const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);

        // `compute()` hands back the rows it adjudicated, counted before the trace filter.
        expect(report.rows.length).toBe(report.rowsReturned);
        expect(report.rows.filter((row) => String(row?.trace_id) === TRACE).length).toBe(3);

        // Prove the shadow is attached to THAT window and not to the store as it is now: write a
        // row AFTER the verdict was computed, outside this trace. A re-read (newest-first) would
        // take it and the record's window would disagree with the verdict's by one row.
        await fixture.store.insertObservation(fixture.consumerId, {
            observationId: `${TRACE}-late`,
            traceId: 'trace-written-after-the-verdict',
            hostId: 'cursor',
            runtimeKey: 'cursor:cursor-agent',
            workerId: null,
            event: 'action.recorded',
            outcome: null,
            evidence: { tool: 'Bash', files: [] },
            at: new Date(Date.UTC(2026, 10, 28, 11, 0, 0)).toISOString(),
            idempotencyKey: randomUUID(),
        });
        const afterInsert = await fixture.store.listObservations(fixture.consumerId, TRACE_OBSERVATION_LIMIT);
        expect(afterInsert.length).toBe(report.rows.length + 1);

        const spy = countingCollector(fixture.store);
        await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, {
            collector: spy.collector,
            observations: { rows: report.rows, limit: TRACE_OBSERVATION_LIMIT },
            collectedAt: COLLECTED_AT,
        });

        const record = spy.lastRecord() as CollectorRecord;
        // The record's window is the verdict's window — the late row is NOT in it.
        expect(record.observationWindow.rowsReturned).toBe(report.rowsReturned);
        expect(record.observationWindow.rowsInTrace).toBe(3);
        expect(record.observationWindow.rowsOutsideTrace).toBe(report.rowsReturned - 3);
        // And no store read was performed by the collector: the window travelled, it was not fetched.
        expect(spy.storeReads()).toBe(0);
    });

    it('the collector consumes the verdict\'s own window: one store read for the whole turn (INV-EVCO-24)', async () => {
        const fixture = await seedFixture('once');
        const spy = countingCollector(fixture.store);
        const service = new VerdictService(fixture.store);
        const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        const readsAfterVerdict = spy.storeReads();
        expect(readsAfterVerdict).toBe(0); // the collector has not run yet

        // F-1: the window is the verdict's OWN — the rows `compute()` adjudicated — never a re-read.
        const observations: ShadowObservations = { rows: report.rows, limit: TRACE_OBSERVATION_LIMIT };
        await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, {
            collector: spy.collector,
            observations,
            collectedAt: COLLECTED_AT,
        });

        // Handed the rows, the collector performs no store read of its own.
        expect(spy.storeReads()).toBe(0);
        expect(spy.calls()).toBe(1);
        expect(spy.ledger.appended.length).toBe(1);
        // One envelope per turn (INV-EVCO-12), keyed on the UUID projection (D-118, S2 residual).
        const record = spy.lastRecord() as CollectorRecord;
        expect(record.eventId.startsWith('evc:')).toBe(true);
        expect(spy.ledger.appended[0][0].eventId).toBe(envelopeEventId(record.eventId));
        expect(spy.ledger.appended[0][0].eventId).not.toBe(record.eventId);
    });
});

describe('S3 — AC-4 base behaviour: the stored row wins, the insert is complete, the filter follows the limit', () => {
    /**
     * F-4 — AC-4's identity is only meaningful over the behaviour a shadow could perturb. These
     * three below pin that behaviour, and each goes RED when it is broken (see the mutation table):
     * the stored-row short-circuit (M5b), the insert payload (M5c), the filter-after-limit (M5a).
     */
    it('ensureVerdict on an already-stored verdict returns THE STORED ROW and does not re-insert (M5b)', async () => {
        const fixture = await seedFixture('shortcircuit');
        const service = new VerdictService(fixture.store);
        const first = await service.ensureVerdict(fixture.consumerId, TRACE);

        // Instrument the store: a second insert or a second window read is the defect under test.
        const calls = { insert: 0, listObservations: 0, getTurnVerdict: 0 };
        const spyStore = new Proxy(fixture.store, {
            get(target, property, receiver) {
                const value = Reflect.get(target, property, receiver);
                if (typeof value !== 'function') return value;
                return (...args: unknown[]) => {
                    if (property === 'insertTurnVerdict') calls.insert += 1;
                    if (property === 'listObservations') calls.listObservations += 1;
                    if (property === 'getTurnVerdict') calls.getTurnVerdict += 1;
                    return (value as (...inner: unknown[]) => unknown).apply(target, args);
                };
            },
        }) as InMemoryVerdictObsRepo;
        const again = new VerdictService(spyStore);

        const second = await again.ensureVerdict(fixture.consumerId, TRACE);
        const reported = await again.ensureVerdictWithReport(fixture.consumerId, TRACE);

        // THE STORED ROW: field-for-field and byte-for-byte the one the first call persisted.
        expect(second).toEqual(first);
        expect(JSON.stringify(second)).toBe(JSON.stringify(first));
        expect(reported.verdict).toEqual(first);
        expect(JSON.stringify(reported.verdict)).toBe(JSON.stringify(first));

        // No re-insert, no re-adjudication: the short-circuit returns before reading the window.
        expect(calls.insert).toBe(0);
        expect(calls.listObservations).toBe(0);
        expect(calls.getTurnVerdict).toBe(2);
        expect((fixture.store as any).turnVerdicts.size).toBe(1);
        const stored = await fixture.store.getTurnVerdict(fixture.consumerId, TRACE);
        expect(JSON.stringify(stored)).toBe(JSON.stringify(first));

        // A stored verdict has no window: nothing was read, so `rows` is empty and the report says
        // `degraded: false`/`rowsReturned: 0` rather than inventing a window.
        expect(reported.rows).toEqual([]);
        expect(reported.rowsReturned).toBe(0);
        expect(reported.degraded).toBe(false);
    });

    it('the insert payload is complete field-for-field, on the first call (M5c)', async () => {
        const fixture = await seedFixture('payload');
        const submitted: Array<Record<string, unknown>> = [];
        const spyStore = new Proxy(fixture.store, {
            get(target, property, receiver) {
                const value = Reflect.get(target, property, receiver);
                if (property !== 'insertTurnVerdict' || typeof value !== 'function') {
                    return typeof value === 'function' ? value.bind(target) : value;
                }
                return (payload: Record<string, unknown>) => {
                    submitted.push({ ...payload });
                    return (value as (inner: unknown) => Promise<TurnVerdict>).call(target, payload);
                };
            },
        }) as InMemoryVerdictObsRepo;

        const report = await new VerdictService(spyStore).ensureVerdictWithReport(fixture.consumerId, TRACE);

        // Exactly one insert, and its payload is the base implementation's payload: every verdict
        // key present, nothing added, nothing missing (the shadow never contributes a field).
        expect(submitted.length).toBe(1);
        expect(Object.keys(submitted[0]).sort()).toEqual(verdictKeys(false));
        // The shadow contributes nothing, and the hybrid is not wired here: no decidedBy either.
        expect(Object.keys(submitted[0])).not.toContain('decidedBy');
        expect(submitted[0]).toMatchObject({
            traceId: TRACE,
            consumerId: AC4_CONSUMER,
            receiptId: null,
        });
        // The adjudication fields are the pure `adjudicate` result over this very window, verbatim.
        const result = adjudicate(AC4_CONSUMER, report.rows.map((row) => ({ event: row?.event, evidence: row?.evidence })));
        expect({
            level: submitted[0].level,
            basis: submitted[0].basis,
            actor: submitted[0].actor,
            gaps: submitted[0].gaps,
            score: submitted[0].score,
            ruleRefs: submitted[0].ruleRefs,
        }).toEqual(result);
        expect(result.level).toBe('allow');
        expect(submitted[0].score).toBe(100);
        // `computedAt` is ESO's clock, not the host's: a parseable instant, never a supplied value.
        expect(typeof submitted[0].computedAt).toBe('string');
        expect(Number.isNaN(Date.parse(String(submitted[0].computedAt)))).toBe(false);
        // And the row the store kept is the payload it was given, plus nothing.
        expect(JSON.stringify(report.verdict)).toBe(JSON.stringify(await fixture.store.getTurnVerdict(AC4_CONSUMER, TRACE)));
    });

    it('the window is counted BEFORE the trace filter: out-of-trace rows are in rowsReturned (M5a)', async () => {
        const NOISE = 5;
        const fixture = await seedFixture('filter', { noise: NOISE });
        const report = await new VerdictService(fixture.store).ensureVerdictWithReport(fixture.consumerId, TRACE);

        // The window holds every row, this turn's three included.
        expect(report.rows.length).toBe(NOISE + 3);
        expect(report.rowsReturned).toBe(NOISE + 3);
        // The count is on the RAW return: the noise rows are counted even though the filter drops
        // them below. This is exactly what reverses if the count is taken after the filter.
        expect(report.rows.filter((row) => String(row?.trace_id) === TRACE).length).toBe(3);
        expect(report.rowsReturned).toBeGreaterThan(3);
        expect(report.degraded).toBe(false);

        // The verdict itself is adjudicated ONLY from the three in-trace rows.
        expect(report.verdict.level).toBe('allow');
        expect(report.verdict.traceId).toBe(TRACE);
        const noiseEvidence = report.rows.filter((row) => String(row?.trace_id) !== TRACE).map((row) => row?.evidence);
        for (const evidence of noiseEvidence) expect(report.verdict.basis).not.toContain(JSON.stringify(evidence));
    });
});

describe('S3 — INV-EVCO-22: the shadow never touches the returned verdict object', () => {
    it('the returned verdict keeps exactly the persisted key set after a successful shadow run', async () => {
        const fixture = await seedFixture('keys');
        const spy = countingCollector(fixture.store);
        const service = new VerdictService(fixture.store);
        const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        const before = JSON.stringify(report.verdict);
        const keysBefore = Object.keys(report.verdict).sort();

        const observed = { rows: report.rows, limit: TRACE_OBSERVATION_LIMIT };
        const attached = await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, {
            collector: spy.collector,
            observations: observed,
            collectedAt: COLLECTED_AT,
        });

        expect(Object.keys(attached.verdict as object).sort()).toEqual(keysBefore);
        expect(Object.keys(attached.verdict as object).sort()).toEqual(verdictKeys(false));
        expect(Object.keys(attached.verdict as object)).not.toContain('decidedBy');
        expect(JSON.stringify(attached.verdict)).toBe(before);
        // No report field leaked onto the verdict.
        for (const leaked of ['degraded', 'rowsReturned', 'shadow', 'disagreement', 'collected']) {
            expect((attached.verdict as Record<string, unknown>)[leaked]).toBeUndefined();
        }
    });
});

describe('S3 — INV-EVCO-23: a shadow failure never changes the verdict, the row, or the error', () => {
    it('a collector that throws ⇒ same verdict returned and the row still inserted', async () => {
        const fixture = await seedFixture('throws');
        const service = new VerdictService(fixture.store);
        const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        // Baseline: the same fixture with no collector at all.
        const clean = await runTurn(await seedFixture('throws'), null);
        const warnings: string[] = [];
        let calls = 0;

        const attached = await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, {
            collector: {
                collectTurn: async () => {
                    calls += 1;
                    throw new Error('collector exploded');
                },
            },
            collectedAt: COLLECTED_AT,
            logger: { warn: (message) => warnings.push(message) },
        });

        expect(calls).toBe(1);
        expect(attached.verdict).toBe(report.verdict);
        expect(attached.shadow.persisted).toBe(false);
        expect(attached.shadow.error).toContain('collector exploded');
        // Observable in logs only.
        expect(warnings.length).toBe(1);
        expect(warnings[0]).toContain('collector exploded');
        // The row is still there and unchanged — and equals the no-collector baseline field by field.
        const stored = await fixture.store.getTurnVerdict(fixture.consumerId, TRACE);
        expect(JSON.stringify(stored)).toBe(JSON.stringify(report.verdict));
        expect((fixture.store as any).turnVerdicts.size).toBe(1);
        const pin = (row: TurnVerdict | null) => ({ ...(row as TurnVerdict), computedAt: 'PINNED' });
        expect(pin(stored)).toEqual(pin(clean.stored));
        expect(JSON.stringify(pin(stored))).toBe(JSON.stringify(pin(clean.stored)));
    });

    it('the verdict path itself still throws its own error when the trace is absent', async () => {
        const fixture = await seedFixture('absent');
        const service = new VerdictService(fixture.store);
        let calls = 0;
        const attempt = async () => {
            try {
                return await service.ensureVerdict(fixture.consumerId, 'trace-never-seen');
            } catch (error) {
                // Shadow must not intervene: the error is the verdict's own NOT_FOUND.
                expect((error as { code?: string }).code).toBe('NOT_FOUND');
                throw error;
            }
        };
        let caught: unknown = null;
        try {
            await attempt();
        } catch (error) {
            caught = error;
        }
        expect(caught).not.toBeNull();
        expect(calls).toBe(0);
        expect((fixture.store as any).turnVerdicts.size).toBe(0);
    });
});

describe('S3 — INV-EVCO-25: the collector is OFF by default', () => {
    it('no collector (undefined) ⇒ never invoked, nothing ingested, no report', async () => {
        const fixture = await seedFixture('off');
        const spy = countingCollector(fixture.store);
        // Prove the spy WOULD count if called: this is the same object the ON case uses.
        expect(spy.calls()).toBe(0);

        const service = new VerdictService(fixture.store);
        const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        const attached = await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, {});

        expect(spy.calls()).toBe(0);
        expect(spy.ledger.appended.length).toBe(0);
        expect(attached.verdict).toBe(report.verdict);
        expect(attached.shadow).toEqual({ attempted: false, persisted: false, disagreement: [], error: null });

        // `null` is the same as absent.
        const nulled = await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, { collector: null });
        expect(nulled.shadow.attempted).toBe(false);
        expect(spy.calls()).toBe(0);
    });

    it('a constructor with no collector produces the identical verdict the plain service does', async () => {
        const fixture = await seedFixture('ctor');
        const service = new VerdictService(fixture.store);
        const verdict = await service.ensureVerdict(fixture.consumerId, TRACE);
        expect(Object.keys(verdict).sort()).toEqual(verdictKeys(false));
        // INV-HY-7: optionality stays REAL — with no collector the key is simply not there.
        expect(Object.prototype.hasOwnProperty.call(verdict, 'decidedBy')).toBe(false);
    });

    /**
     * M2.2 (ESO-641) — the OTHER half of the optional key. Every case above runs with no collector,
     * so `verdictKeys(true)` would otherwise be untested arithmetic. This one wires a hybrid
     * collector through `hybridOptions`: the SAME store fixture then stores an 11th key, and it is
     * `decidedBy`. Both halves together are what "optional" means for `TurnVerdict`.
     */
    it('with a hybrid collector wired, the SAME turn stores decidedBy — the key is the only difference', async () => {
        const withoutCollector = await seedFixture('hybrid');
        const plain = await withoutCollector.store.getTurnVerdict(withoutCollector.consumerId, TRACE);
        expect(plain).toBeNull(); // seeded, not yet computed
        const plainReport = await new VerdictService(withoutCollector.store)
            .ensureVerdictWithReport(withoutCollector.consumerId, TRACE);
        expect(Object.keys(plainReport.verdict).sort()).toEqual(verdictKeys(false));

        const withCollector = await seedFixture('hybrid');
        const hybrid = new VerdictService(withCollector.store, hybridOptions({
            // An empty record: no packet, no reads, no jev. `derivedLevelOf` reads it as `none`.
            collector: {
                collectTurn: async (): Promise<{ record: CollectorRecord }> => ({ record: { disagreement: [] } as unknown as CollectorRecord }),
            },
        }));
        const hybridReport = await hybrid.ensureVerdictWithReport(withCollector.consumerId, TRACE);
        // The fixture's claim is a full allow and an empty record derives `none` ⇒ the hybrid demotes
        // to partial and names it; the point here is only the KEY SET and the decider.
        expect(Object.keys(hybridReport.verdict).sort()).toEqual(verdictKeys(true));
        expect(Object.keys(hybridReport.verdict)).toContain('decidedBy');
        expect(hybridReport.verdict.decidedBy).toBe('both');
        expect(hybridReport.verdict.level).toBe('partial');

        // Apart from the decision the hybrid owns, the two rows are the same turn on the same bytes.
        const stored = await withCollector.store.getTurnVerdict(withCollector.consumerId, TRACE);
        expect(Object.keys(stored as object).sort()).toEqual(verdictKeys(true));
        // G-20: `basis` joins the set the hybrid owns — when it changes the outcome it appends its
        // reason to the claim's basis, so the claim's rationale is preserved and the contradiction
        // is stated rather than hidden.
        const owned = new Set(['level', 'gaps', 'score', 'decidedBy', 'basis']);
        for (const key of Object.keys(plainReport.verdict) as Array<keyof TurnVerdict>) {
            if (owned.has(key) || key === 'computedAt') continue;
            expect(JSON.stringify((stored as TurnVerdict)[key])).toBe(JSON.stringify(plainReport.verdict[key]));
        }
        // `actor` / `ruleRefs` / `receiptId` are the claim's and must not move. `basis` is NOT in this
        // list since G-20: when the hybrid changes the outcome it appends its reason, so the stored
        // basis starts with the claim's but is not equal to it.
        for (const key of ['actor', 'ruleRefs', 'receiptId'] as const) {
            expect(JSON.stringify((stored as TurnVerdict)[key])).toBe(JSON.stringify(plainReport.verdict[key]));
        }
        expect(String((stored as TurnVerdict).basis)).toMatch(/ \| hybrid: [A-Z_]+$/);
    });
});

describe('S3 — AC-3 / INV-EVCO-21: degraded is evaluated before the trace filter', () => {
    /**
     * The window is `noise + 3` rows deep. `windowOf(limit - 3)` fills it exactly (degraded);
     * `windowOf(limit - 4)` leaves it one short. Both keep the turn's three rows inside the window.
     */
    async function windowOf(noise: number) {
        const fixture = await seedFixture(`cap${noise}`, { noise });
        const rows = await fixture.store.listObservations(fixture.consumerId, TRACE_OBSERVATION_LIMIT);
        // The fixture is what makes the assertion meaningful: the real rows ARE inside the window.
        expect(rows.filter((row) => String(row?.trace_id) === TRACE).length).toBe(3);
        expect(rows.length).toBe(Math.min(noise + 3, TRACE_OBSERVATION_LIMIT));
        return new VerdictService(fixture.store).ensureVerdictWithReport(fixture.consumerId, TRACE);
    }

    it('rowsReturned === TRACE_OBSERVATION_LIMIT ⇒ degraded true', async () => {
        const atCap = await windowOf(TRACE_OBSERVATION_LIMIT - 3);
        expect(atCap.rowsReturned).toBe(TRACE_OBSERVATION_LIMIT);
        expect(atCap.degraded).toBe(atCap.rowsReturned >= TRACE_OBSERVATION_LIMIT);
        expect(atCap.degraded).toBe(true);
        // The trace filter still found the real row: the verdict is unchanged, not degraded.
        expect(atCap.verdict.level).toBe('allow');
    });

    it('rowsReturned === TRACE_OBSERVATION_LIMIT - 1 ⇒ degraded false', async () => {
        const below = await windowOf(TRACE_OBSERVATION_LIMIT - 4);
        expect(below.rowsReturned).toBe(TRACE_OBSERVATION_LIMIT - 1);
        expect(below.degraded).toBe(below.rowsReturned >= TRACE_OBSERVATION_LIMIT);
        expect(below.degraded).toBe(false);
    });

    it('degraded is decided BEFORE the trace filter: out-of-trace rows count toward the cap', async () => {
        // Every noise row is OUTSIDE the trace, yet a full window still reads degraded — which is
        // only true if the count is taken on the raw return (INV-EVCO-21), not on `traceRows`.
        const atCap = await windowOf(TRACE_OBSERVATION_LIMIT - 3);
        expect(atCap.degraded).toBe(true);
        expect(atCap.verdict.level).toBe('allow');
        const again = await windowOf(TRACE_OBSERVATION_LIMIT - 3);
        expect(again.degraded).toBe(true);
    });

    it('degraded stays out of the persisted row even when the window is clipped', async () => {
        const fixture = await seedFixture('capped', { noise: TRACE_OBSERVATION_LIMIT - 3 });
        const report = await new VerdictService(fixture.store).ensureVerdictWithReport(fixture.consumerId, TRACE);
        expect(report.degraded).toBe(true);
        expect(Object.keys(report.verdict).sort()).toEqual(verdictKeys(false));
        const stored = await fixture.store.getTurnVerdict(fixture.consumerId, TRACE);
        expect(JSON.stringify(stored)).toBe(JSON.stringify(report.verdict));
    });
});

describe('S3 — AC-4: the disagreement the comparator found reaches the report', () => {
    it('a store the collector can read yields a persisted record whose disagreement is surfaced', async () => {
        const fixture = await seedFixture('disagree');
        // A claim asserting consent=true with evidence the turn does not back: the comparator names it.
        const spy = countingCollector(fixture.store);
        const service = new VerdictService(fixture.store);
        const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        const observed = { rows: report.rows, limit: TRACE_OBSERVATION_LIMIT };
        const attached = await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, {
            collector: spy.collector,
            observations: observed,
            collectedAt: COLLECTED_AT,
        });
        const record = spy.lastRecord() as CollectorRecord;
        expect(attached.shadow.persisted).toBe(true);
        expect(attached.shadow.disagreement).toEqual(record.disagreement.map((item) => item.code).filter((code) => code.length > 0));
        // The record still travels with its own `disagreement` field (S2), unchanged by the attach.
        expect(Array.isArray(record.disagreement)).toBe(true);
    });
});

describe('S3 — N-1/N-2: a window that cannot be trusted is refused, never faked', () => {
    it('N-1: an EMPTY window is refused — silence is not evidence (INV-EVCO-26)', async () => {
        const fixture = await seedFixture('n1');
        const service = new VerdictService(fixture.store);
        const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        let calls = 0;
        const collector = {
            collectTurn: async () => {
                calls += 1;
                throw new Error('the collector must never be called with an empty window');
            },
        };

        const attached = await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, {
            collector,
            // What a stored-verdict short-circuit hands over: `rows: []`.
            observations: { rows: [], limit: 500 },
        });

        expect(calls).toBe(0);
        expect(attached.shadow.attempted).toBe(false);
        expect(attached.shadow.persisted).toBe(false);
        expect(attached.shadow.error).toBe('NO_OBSERVATION_WINDOW');
        // The verdict is untouched either way.
        expect(attached.verdict).toBe(report.verdict);
    });

    it('N-1: the real short-circuit path yields no window, so no record is invented', async () => {
        const fixture = await seedFixture('n1b');
        const service = new VerdictService(fixture.store);
        await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        // Second call takes the stored-row short-circuit.
        const replay = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        expect(replay.rows).toEqual([]);
        expect(replay.rowsReturned).toBe(0);

        let calls = 0;
        const attached = await attachVerdictShadow(fixture.consumerId, TRACE, replay.verdict, {
            collector: { collectTurn: async () => { calls += 1; throw new Error('never'); } },
            observations: { rows: replay.rows, limit: 500 },
        });
        expect(calls).toBe(0);
        expect(attached.shadow.error).toBe('NO_OBSERVATION_WINDOW');
    });

    it('N-2: rows exceeding the claimed limit is refused — a wrong pair fabricates degraded', async () => {
        const fixture = await seedFixture('n2');
        const service = new VerdictService(fixture.store);
        const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        expect(report.rows.length).toBeGreaterThan(2);
        let calls = 0;
        const collector = {
            collectTurn: async () => { calls += 1; throw new Error('inconsistent window must not be collected'); },
        };

        const attached = await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, {
            collector,
            observations: { rows: report.rows, limit: 2 },
        });

        expect(calls).toBe(0);
        expect(attached.shadow.attempted).toBe(false);
        expect(attached.shadow.error).toBe('INCONSISTENT_OBSERVATION_WINDOW');
        expect(attached.verdict).toBe(report.verdict);
    });

    it('N-2: a consistent window is still collected exactly once', async () => {
        const fixture = await seedFixture('n2b');
        const service = new VerdictService(fixture.store);
        const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        let calls = 0;
        const attached = await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, {
            collector: { collectTurn: async () => { calls += 1; return { record: { disagreement: [] } }; } },
            observations: { rows: report.rows, limit: 500 },
        });
        expect(calls).toBe(1);
        expect(attached.shadow.attempted).toBe(true);
        expect(attached.shadow.persisted).toBe(true);
    });
});

describe('S3 — R1 (QC-2): a mutating collector cannot rewrite the report window', () => {
    it('the rows handed to the collector are copies, not the report\'s live objects', async () => {
        const fixture = await seedFixture('r1');
        const service = new VerdictService(fixture.store);
        const report = await service.ensureVerdictWithReport(fixture.consumerId, TRACE);
        expect(report.rows.length).toBeGreaterThan(0);

        const before = JSON.stringify(report.rows);
        let handed: unknown[] = [];
        const collector = {
            collectTurn: async (_c: string, _t: string, opts?: { observations?: unknown[] }) => {
                handed = Array.isArray(opts?.observations) ? opts!.observations : [];
                // Hostile collector: rewrite every row it was handed, in place.
                for (const row of handed as Array<Record<string, unknown>>) {
                    row['event'] = 'decision.recorded';
                    row['evidence'] = { verdict: 'deny' };
                }
                return { record: { disagreement: [] } };
            },
        };

        const attached = await attachVerdictShadow(fixture.consumerId, TRACE, report.verdict, {
            collector,
            observations: { rows: report.rows, limit: 500 },
        });

        // The collector really did mutate what it received...
        expect(handed.length).toBeGreaterThan(0);
        expect((handed[0] as Record<string, unknown>)['event']).toBe('decision.recorded');
        // ...and the report's window is untouched.
        expect(JSON.stringify(report.rows)).toBe(before);
        expect(attached.verdict).toBe(report.verdict);
    });
});
