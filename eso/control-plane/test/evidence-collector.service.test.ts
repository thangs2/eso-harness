import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {  type PlatformStore } from '../src/platform/registry/store.js';
import { EvidenceIngestService, INGEST_LIMITS, type EvidenceRecord } from '../src/modules/ingest/ingest.service.js';
import type { EvidenceLedger } from '../src/modules/ingest/ingest.service.js';
import {
    EvidenceCollectorService,
    collectTurnPrimitives,
    envelopeEventId,
} from '../src/modules/evidence-collector/index.js';
import { TRACE_OBSERVATION_LIMIT } from '../src/modules/verdict/verdict.service.js';
import { InMemoryVerdictObsRepo } from './helpers/in-memory-verdict-obs.repo.js';

/**
 * M2.1 S2 — the thin I/O shell. Each test names the invariant it proves; the non-vacuity gate is
 * the mutation table in the S2 build report (root clamp removed / ingest per read / hashing skipped
 * were each applied to a /tmp copy and the matching test went red).
 *
 * Files are real: a temp consumer root is written to disk and the expected hash is computed here
 * with the same one-liner the service must use (INV-EVCO-10), never with a stub.
 */

const TRACE = 'trace-s2-1';

/** `D-118`: the ingest contract's `event_id` is a UUID; the envelope's projection must satisfy it. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sha256(content: string): string {
    return createHash('sha256').update(content).digest('hex');
}

/** An append-only ledger that also records how many times `ingest` was called. */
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

interface Harness {
    root: string;
    consumerId: string;
    store: InMemoryVerdictObsRepo;
    service: EvidenceCollectorService;
    ledger: SpyLedger;
    /** How many times `ingest` was entered — the assertion AC-5 turns on. */
    ingestCalls: () => number;
    cleanup: () => void;
}

async function harness(options: { root?: string | null; limit?: number } = {}): Promise<Harness> {
    const consumerId = `c-s2-${Math.random().toString(36).slice(2, 10)}`;
    const store = new InMemoryVerdictObsRepo();
    const ledger = new SpyLedger();
    const ingest = new EvidenceIngestService(ledger);
    let calls = 0;
    const spy = {
        ingest: (consumerIdIn: string, body: unknown) => {
            calls += 1;
            return ingest.ingest(consumerIdIn, body);
        },
    } as unknown as EvidenceIngestService;

    let root = options.root === null ? '' : options.root;
    let cleanupRoot = () => {};
    if (root === undefined) {
        const dir = mkdtempSync(join(tmpdir(), 'eso-s2-'));
        root = dir;
        cleanupRoot = () => rmSync(dir, { recursive: true, force: true });
    }
    // Root is a plain row so a consumer may carry `root: ''` (the "no root" case).
    const consumer = {
        id: consumerId,
        name: consumerId,
        root: root as string,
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

    const service = new EvidenceCollectorService(store, spy);
    return { root: root as string, consumerId, store, service, ledger, ingestCalls: () => calls, cleanup: cleanupRoot };
}

/** A store row exactly as `PlatformStore.listObservations` returns it (snake_case). */
function row(id: string, event: string, evidence: Record<string, unknown>, traceId = TRACE): Record<string, unknown> {
    return {
        observation_id: id,
        trace_id: traceId,
        host_id: 'cursor',
        runtime_key: 'cursor:local',
        worker_id: 'worker-lead',
        event,
        outcome: 'PASS',
        evidence,
        at: '2026-11-28T10:00:00.000Z',
        idempotency_key: `key-${id}`,
        received_at: '2026-11-28T10:00:01.000Z',
    };
}

/** Seed through the store's own write shape (camelCase); it stores and returns snake_case rows. */
async function seed(store: InMemoryVerdictObsRepo, consumerId: string, rows: ReadonlyArray<Record<string, unknown>>): Promise<void> {
    for (const raw of rows) {
        const written = await store.insertObservation(consumerId, {
            observationId: raw.observation_id,
            traceId: raw.trace_id,
            hostId: raw.host_id,
            runtimeKey: raw.runtime_key,
            workerId: raw.worker_id,
            event: raw.event,
            outcome: raw.outcome,
            evidence: raw.evidence,
            at: raw.at,
            idempotencyKey: raw.idempotency_key,
        });
        // A store that silently dropped the row would make every "returned 0 rows" assertion vacuous.
        if (!written.created) throw new Error(`seed: observation not stored: ${String(raw.idempotency_key)}`);
    }
}

function filesOf(root: string, files: Record<string, string>): void {
    for (const [rel, content] of Object.entries(files)) {
        const full = join(root, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
    }
}

describe('evidence-collector.service — AC-5 one batched ingest per turn', () => {
    it('INV-EVCO-12: N reads ⇒ exactly ONE ingest call, carrying ONE envelope with N hashed reads', async () => {
        const h = await harness();
        try {
            filesOf(h.root, { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'b\n', 'src/c.ts': 'c\n' });
            await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files: ['src/a.ts', 'src/b.ts', 'src/c.ts'] })]);

            const { record } = await h.service.collectTurn(h.consumerId, TRACE);

            // The count is the assertion: 3 reads, written to the store once, ingested once.
            expect(h.ingestCalls()).toBe(1);
            expect(h.ledger.appended.length).toBe(1);
            expect(h.ledger.appended[0].length).toBe(1);
            expect(record.eventId).toBe(`evc:worker-lead@${TRACE}#0`);
            // The record's own derived id is what the envelope carries, projected to the UUID shape
            // the ingest contract requires — not a fresh UUID, so the replay below still dedupes.
            expect(h.ledger.appended[0][0].eventId).toBe(envelopeEventId(record.eventId));
            expect(UUID_PATTERN.test(h.ledger.appended[0][0].eventId)).toBe(true);
            expect((h.ledger.appended[0][0].payload as any).eventId).toBe(record.eventId);

            expect(record.reads.map((read) => read.claim.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
            expect(record.reads.map((read) => read.observed.sha256)).toEqual([sha256('export const a = 1;\n'), sha256('b\n'), sha256('c\n')]);
            expect(record.reads.every((read) => read.observed.unverifiable === false && read.observed.status === 'hashed')).toBe(true);
            // F-3: ESO's hash is the observed half; the PATH is the host's claim, never ESO's.
            expect(record.reads.every((read) => read.observed.trust === 'eso-observed')).toBe(true);
            expect(record.reads.every((read) => read.claim.trust === 'host-reported')).toBe(true);
            expect(record.reads.every((read) => read.observed.root === h.root)).toBe(true);
        } finally {
            h.cleanup();
        }
    });

    it('AC-5: replaying the same turn re-collects deterministically and the second envelope is a duplicate', async () => {
        const h = await harness();
        try {
            filesOf(h.root, { 'src/a.ts': 'a\n' });
            await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files: ['src/a.ts'] })]);

            // A fixed clock reading: the record is deterministic in its inputs, and a replay of the
            // same turn differs in nothing when the turn's own timestamp is held.
            const collectedAt = '2026-11-28T10:00:00.000Z';
            const first = await h.service.collectTurn(h.consumerId, TRACE, { collectedAt });
            const second = await h.service.collectTurn(h.consumerId, TRACE, { collectedAt });

            expect(h.ingestCalls()).toBe(2);
            expect(second.record.eventId).toBe(first.record.eventId);
            expect(JSON.stringify(second.record)).toBe(JSON.stringify(first.record));
            expect(first.result.accepted).toBe(1);
            expect(first.result.duplicate).toBe(0);
            expect(second.result.accepted).toBe(0);
            expect(second.result.duplicate).toBe(1);
            expect(h.ledger.appended[1][0].eventId).toBe(h.ledger.appended[0][0].eventId);
            expect((await h.ledger.list(h.consumerId)).length).toBe(1);
        } finally {
            h.cleanup();
        }
    });
});

describe('evidence-collector.service — INV-EVCO-11 the consumer root is a clamp', () => {
    it('traversal: ../../etc/passwd is recorded unverifiable and its bytes are NEVER read', async () => {
        const h = await harness();
        try {
            // A real file outside the root, whose hash must never appear in the record.
            const outside = join(h.root, '..', `outside-${Math.random().toString(36).slice(2, 8)}.txt`);
            writeFileSync(outside, 'host secret\n');
            try {
                await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files: [outside] })]);

                const { record } = await h.service.collectTurn(h.consumerId, TRACE);

                expect(record.reads.length).toBe(1);
                const read = record.reads[0];
                expect(read.observed.sha256).toBeNull();
                expect(read.observed.unverifiable).toBe(true);
                expect(read.observed.status).toBe('unverifiable');
                expect(read.observed.reason).toBe('sha256-missing');
                // Clamped by the reducer, and the hash of the outside file is nowhere in the record.
                expect(read.claim.path.startsWith('..')).toBe(false);
                expect(JSON.stringify(record)).not.toContain(sha256('host secret\n'));
            } finally {
                rmSync(outside, { force: true });
            }
        } finally {
            h.cleanup();
        }
    });

    it('traversal: a relative ../../etc/passwd row is unverifiable and no system file is hashed', async () => {
        const h = await harness();
        try {
            await seed(h.store, h.consumerId, [
                row('o1', 'action.recorded', { tool: 'Read', files: ['../../etc/passwd'] }),
                row('o2', 'law.loaded', { path: '/etc/passwd' }),
            ]);

            const { record } = await h.service.collectTurn(h.consumerId, TRACE);

            // Both rows collapse to the same root-relative path, so they are ONE primitive; the
            // reducer's occurrence counting is S1's rule and is not re-asserted here.
            expect(record.reads.length).toBe(1);
            const read = record.reads[0];
            expect(read.observed.sha256).toBeNull();
            expect(read.observed.unverifiable).toBe(true);
            expect(read.observed.reason).toBe('sha256-missing');
            expect(read.claim.sources.length).toBe(1);
            // The absolute path collapses to a root-relative fact (`etc/passwd` INSIDE the root),
            // never the real `/etc/passwd` bytes.
            expect(read.claim.path).toBe('etc/passwd');
            expect(existsSync(join(h.root, 'etc/passwd'))).toBe(false);
        } finally {
            h.cleanup();
        }
    });

    it('a symlink inside the root pointing outside it is unverifiable (real path is checked)', async () => {
        const h = await harness();
        try {
            const outside = join(h.root, '..', `secret-${Math.random().toString(36).slice(2, 8)}.txt`);
            writeFileSync(outside, 'link target\n');
            try {
                symlinkSync(outside, join(h.root, 'escape.txt'));
                await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files: ['escape.txt'] })]);

                const { record } = await h.service.collectTurn(h.consumerId, TRACE);

                expect(record.reads[0].observed.sha256).toBeNull();
                expect(record.reads[0].observed.unverifiable).toBe(true);
                expect(JSON.stringify(record)).not.toContain(sha256('link target\n'));
            } finally {
                rmSync(outside, { force: true });
            }
        } finally {
            h.cleanup();
        }
    });

    it('INV-EVCO-15: a file that does not exist is recorded unverifiable, never thrown', async () => {
        const h = await harness();
        try {
            await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files: ['src/gone.ts'] })]);

            const { record, result } = await h.service.collectTurn(h.consumerId, TRACE);

            expect(record.reads.length).toBe(1);
            expect(record.reads[0].claim.path).toBe('src/gone.ts');
            expect(record.reads[0].observed.sha256).toBeNull();
            expect(record.reads[0].observed.unverifiable).toBe(true);
            expect(result.accepted).toBe(1);
        } finally {
            h.cleanup();
        }
    });

    it('INV-EVCO-15: a read that becomes missing after collection is unverifiable, never dropped', async () => {
        const h = await harness();
        try {
            filesOf(h.root, { 'src/a.ts': 'a\n' });
            await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files: ['src/a.ts'] })]);
            rmSync(join(h.root, 'src/a.ts'));

            const { record } = await h.service.collectTurn(h.consumerId, TRACE);

            expect(record.reads.length).toBe(1);
            expect(record.reads[0].claim.path).toBe('src/a.ts');
            expect(record.reads[0].observed.sha256).toBeNull();
            expect(record.reads[0].observed.unverifiable).toBe(true);
            // The read primitive the host row implies still exists (1 read + 1 call), and the record
            // says why ESO could not hash it.
            expect(record.empty.primitives).toBe(2);
            expect(record.empty.empty).toBe(false);
            expect(record.reads[0].observed.reason).toBe('sha256-missing');
        } finally {
            h.cleanup();
        }
    });
});

describe('evidence-collector.service — degenerate consumers and windows', () => {
    it('a consumer with no root does not throw; reads stay in the record as unverifiable', async () => {
        const h = await harness({ root: null });
        try {
            await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files: ['src/a.ts'] })]);

            const { record, result } = await h.service.collectTurn(h.consumerId, TRACE);

            expect(record.consumer.root).toBe('');
            expect(record.reads.length).toBe(1);
            expect(record.reads[0].observed.sha256).toBeNull();
            expect(record.reads[0].observed.unverifiable).toBe(true);
            expect(result.accepted).toBe(1);
        } finally {
            h.cleanup();
        }
    });

    it('INV-EVCO-26: zero observations ⇒ exactly one envelope, empty:true', async () => {
        const h = await harness();
        try {
            const { record } = await h.service.collectTurn(h.consumerId, TRACE);

            expect(h.ingestCalls()).toBe(1);
            expect(h.ledger.appended.length).toBe(1);
            expect(h.ledger.appended[0].length).toBe(1);
            expect(record.empty.empty).toBe(true);
            expect(record.empty.primitives).toBe(0);
            expect(record.reads).toEqual([]);
            expect(record.observationWindow.rowsReturned).toBe(0);
            expect(record.observationWindow.degraded).toBe(false);
        } finally {
            h.cleanup();
        }
    });

    it('INV-EVCO-04: the store returning exactly `limit` rows ⇒ window.degraded true and CLAIM_UNCHECKABLE', async () => {
        const h = await harness();
        try {
            filesOf(h.root, { 'out.txt': 'x\n' });
            // Two rows of this turn, two of another: the window is full before the trace filter runs.
            // 3 rows of THIS turn (one of them the jev claim) and 1 of another: the window is full
            // before the trace filter runs, so absent primitives may be unseen rows.
            await seed(h.store, h.consumerId, [
                row('o0', 'action.recorded', { tool: 'Read', files: ['out.txt'] }),
                row('o1', 'decision.recorded', { jev: { mode: 'shadow', consent: true, band: 'confirm', decision: 'confirm' } }),
                row('o2', 'action.recorded', { tool: 'Bash', files: [] }),
                row('o3', 'action.recorded', { tool: 'Bash', files: [] }, 'trace-other'),
            ]);

            const { record } = await h.service.collectTurn(h.consumerId, TRACE, { limit: 4 });

            expect(record.observationWindow.limit).toBe(4);
            expect(record.observationWindow.rowsReturned).toBe(4);
            expect(record.observationWindow.rowsInTrace).toBe(3);
            expect(record.observationWindow.rowsOutsideTrace).toBe(1);
            expect(record.observationWindow.degraded).toBe(true);
            expect(record.disagreement.map((entry) => entry.code)).toContain('CLAIM_UNCHECKABLE');

            // One row fewer than the limit is a complete window, not a clipped one.
            const complete = await h.service.collectTurn(h.consumerId, TRACE, { limit: 5 });
            expect(complete.record.observationWindow.rowsReturned).toBe(4);
            expect(complete.record.observationWindow.degraded).toBe(false);
            expect(complete.record.disagreement.map((entry) => entry.code)).not.toContain('CLAIM_UNCHECKABLE');
        } finally {
            h.cleanup();
        }
    });

    it('INV-EVCO-04: the default window is the highest limit both stores accept', async () => {
        const h = await harness();
        try {
            const { record } = await h.service.collectTurn(h.consumerId, TRACE);
            expect(record.observationWindow.limit).toBe(TRACE_OBSERVATION_LIMIT);
            expect(TRACE_OBSERVATION_LIMIT).toBe(500);
        } finally {
            h.cleanup();
        }
    });

    it('the rows are counted BEFORE the trace filter, so other turns fill the window', async () => {
        const h = await harness();
        try {
            for (let index = 0; index < 3; index += 1) {
                await seed(h.store, h.consumerId, [row(`x${index}`, 'action.recorded', { tool: 'Bash', files: [] }, 'trace-other')]);
            }
            await seed(h.store, h.consumerId, [row('t1', 'action.recorded', { tool: 'Bash', files: [] }, TRACE)]);

            const { record } = await h.service.collectTurn(h.consumerId, TRACE, { limit: 4 });

            expect(record.observationWindow.rowsReturned).toBe(4);
            expect(record.observationWindow.rowsInTrace).toBe(1);
            expect(record.calls.map((call) => call.tool)).toEqual(['Bash']);
            expect(record.calls[0].occurrences).toBe(1);
        } finally {
            h.cleanup();
        }
    });
});

describe('evidence-collector.service — the claim and the citations the shell hands over', () => {
    it('a claim citing a malformed call still reaches CLAIM_WITHOUT_PRIMITIVES (cited, not primitives)', async () => {
        const h = await harness();
        try {
            // `tool` missing ⇒ the reducer cannot make a call primitive, but the host did cite a call.
            await seed(h.store, h.consumerId, [
                row('o1', 'action.recorded', { files: [] }),
                row('o2', 'decision.recorded', { jev: { mode: 'active', consent: true, band: 'open', decision: 'ask' } }),
            ]);

            const { record } = await h.service.collectTurn(h.consumerId, TRACE);

            expect(record.calls).toEqual([]);
            expect(record.cited.calls).toBe(1);
            expect(record.empty.primitives).toBe(0);
            expect(record.disagreement.map((entry) => entry.code)).toContain('CLAIM_WITHOUT_PRIMITIVES');
        } finally {
            h.cleanup();
        }
    });

    it('an unhashable read is cited and flagged, so READ_NOT_VERIFIABLE names it', async () => {
        const h = await harness();
        try {
            await seed(h.store, h.consumerId, [
                row('o1', 'action.recorded', { tool: 'Read', files: ['src/missing.ts'] }),
                row('o2', 'decision.recorded', { jev: { mode: 'shadow', consent: true, band: 'confirm', decision: 'confirm' } }),
            ]);

            const { record } = await h.service.collectTurn(h.consumerId, TRACE);

            expect(record.cited.reads).toBe(1);
            expect(record.disagreement.map((entry) => entry.code)).toContain('READ_NOT_VERIFIABLE');
        } finally {
            h.cleanup();
        }
    });
});

describe('evidence-collector.service — F-6 the payload cliff is a truncation, never a silent drop', () => {
    /** Realistic consumer-relative paths: long enough to matter, short enough to be real. */
    function readPaths(count: number): string[] {
        return Array.from({ length: count }, (_, index) =>
            `src/services/billing/invoices/invoice-${String(index).padStart(4, '0')}.service.ts`);
    }

    async function withReads(count: number) {
        const h = await harness();
        await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files: readPaths(count) })]);
        const { record, result, truncated, persisted } = await h.service.collectTurn(h.consumerId, TRACE, { collectedAt: '2026-11-28T10:00:00.000Z' });
        return { h, record, result, truncated, persisted };
    }

    /** The persisted record for a turn of `count` reads, plus the service's own truncation verdict. */
    async function collect(count: number) {
        const h = await harness();
        try {
            await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files: readPaths(count) })]);
            const collected = await h.service.collectTurn(h.consumerId, TRACE, { collectedAt: '2026-11-28T10:00:00.000Z' });
            return { h, ...collected };
        } catch (error) {
            h.cleanup();
            throw error;
        }
    }

    /**
     * Measure the cliff instead of hardcoding it: the largest read count the service can persist
     * without marking the record degraded, for THESE paths. A fixed number would rot the moment the
     * record shape or the paths change; this finds the same boundary the ingest contract enforces.
     * The predicate is the service's own `truncated`, not a re-measured byte count — the budget has
     * headroom for the degraded marker itself, so a byte comparison would find a different edge.
     */
    async function largestFitting(): Promise<{ fits: number; over: number }> {
        let lo = 1;
        let hi = 500;
        let fits = 1;
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            const probe = await collect(mid);
            const fit = probe.truncated === null;
            probe.h.cleanup();
            if (fit) {
                fits = mid;
                lo = mid;
            } else {
                hi = mid - 1;
            }
        }
        return { fits, over: fits + 1 };
    }

    it('at the boundary the record still fits, is not degraded, and ingests (accepted: 1)', async () => {
        const { fits } = await largestFitting();
        const { h, record, result, truncated } = await withReads(fits);
        try {
            const bytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
            expect(bytes).toBeLessThanOrEqual(INGEST_LIMITS.maxEventBytes);
            // The boundary is REAL, not trivially satisfied: one more read would not have fit.
            expect(Buffer.byteLength(JSON.stringify({ ...record, reads: [...record.reads, ...record.reads.slice(0, 1)] }), 'utf8'))
                .toBeGreaterThan(INGEST_LIMITS.maxEventBytes);
            expect(truncated).toBeNull();
            expect(record.degraded).toEqual({ trust: 'eso-observed', at: false, by: null, readsDropped: 0, callsDropped: 0, packetItemsDropped: 0 });
            // The whole turn is stored: nothing was withheld and nothing was dropped.
            expect(record.reads.length).toBe(fits);
            // Primitives = the reads PLUS the one call primitive the action row reduces to.
            expect(record.empty.primitives).toBe(fits + 1);
            expect(result.accepted).toBe(1);
            expect(h.ledger.appended.length).toBe(1);
            expect((h.ledger.appended[0][0].payload as any).reads.length).toBe(fits);
        } finally {
            h.cleanup();
        }
    });

    it('one read over the boundary is TRUNCATED with degraded:true, counts kept, and still ingested', async () => {
        // ONE read past the measured boundary is the smallest over-limit turn there is.
        const { over: justOver } = await largestFitting();
        const over = await withReads(justOver);
        try {
            const { h, record, result, truncated, persisted } = over;
            // G-49 (A+B) — `record` is now the FULL graded record; `persisted` is the fitted copy the
            // store received. The contract bound applies to what is STORED, never to what is graded.
            const bytes = Buffer.byteLength(JSON.stringify((over as any).persisted ?? record), 'utf8');
            // The persisted payload fits the contract...
            expect(bytes).toBeLessThanOrEqual(INGEST_LIMITS.maxEventBytes);
            // ...it is explicitly SHORT rather than silently short...
            expect(truncated).not.toBeNull();
            expect(record.degraded).toMatchObject({ trust: 'eso-observed', at: true, by: 'payload-budget' });
            // ...the COUNTS are complete (they are what a reader compares)...
            expect(record.empty.primitives).toBe(justOver + 1);
            expect(record.cited.reads).toBe(justOver);
            expect(record.degraded.by).toBe('payload-budget');
            // ...the STORED item list is capped, and the record says by how much. The graded copy
            // keeps every read (G-49 A+B), so the cap is asserted on `persisted`.
            expect(persisted.reads.length).toBeLessThan(justOver);
            expect(persisted.reads.length + persisted.degraded.readsDropped).toBe(justOver);
            expect(persisted.degraded.readsDropped).toBeGreaterThan(0);
            expect(record.reads.length).toBe(justOver);
            // ...and the turn is PERSISTED, not dropped: one envelope, accepted.
            expect(result.accepted).toBe(1);
            expect(h.ledger.appended.length).toBe(1);
            expect((h.ledger.appended[0][0].payload as any).degraded.at).toBe(true);
        } finally {
            over.h.cleanup();
        }
    });

    it('the truncation never changes what the comparator decided: a clipped record is still compared in full', async () => {
        // A claim asserting evidence on a turn with 260 reads: claim.band=auto is not sustainable,
        // so CLAIM_OVERSTATED must be present — computed on the FULL record, before truncation.
        const h = await harness();
        try {
            await seed(h.store, h.consumerId, [
                row('o1', 'action.recorded', { tool: 'Read', files: readPaths(260) }),
                row('o2', 'decision.recorded', { jev: { mode: 'active', consent: true, band: 'auto', decision: 'auto' } }),
            ]);
            const { record, persisted } = await h.service.collectTurn(h.consumerId, TRACE, { collectedAt: '2026-11-28T10:00:00.000Z' });
            // G-49 (A+B): the graded record SAYS it was truncated, while the stored copy is the one
            // held to the byte contract.
            expect(record.degraded.at).toBe(true);
            expect(persisted.degraded.at).toBe(true);
            expect(Buffer.byteLength(JSON.stringify(persisted), 'utf8')).toBeLessThanOrEqual(INGEST_LIMITS.maxEventBytes);
            // …and the graded record is the FULL one, so the comparator saw every read.
            expect(record.reads.length).toBeGreaterThan(persisted.reads.length);
            // Every read here is unhashable (no files on disk), so band=auto cannot be sustained.
            expect(record.disagreement.map((entry) => entry.code)).toContain('CLAIM_OVERSTATED');
        } finally {
            h.cleanup();
        }
    });

    it('the reported `truncated` is null on an ordinary turn', async () => {
        const h = await harness();
        try {
            await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files: ['src/a.ts'] })]);
            const { truncated, record } = await h.service.collectTurn(h.consumerId, TRACE);
            expect(truncated).toBeNull();
            expect(record.degraded.at).toBe(false);
        } finally {
            h.cleanup();
        }
    });
});

describe('evidence-collector.service — INV-EVCO-13/14 the shell adds no rule of its own', () => {
    it('the service record equals the pure reducer over the same input, by construction', async () => {
        const h = await harness();
        try {
            filesOf(h.root, { 'src/a.ts': 'a\n' });
            // `action.recorded.path` with no `files`: the reducer does not read it, so the shell is
            // the only contributor of this read primitive — the case this test pins.
            await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', path: 'src/a.ts' })]);

            const { record } = await h.service.collectTurn(h.consumerId, TRACE, { collectedAt: '2026-11-28T10:00:00.000Z' });
            const expected = collectTurnPrimitives({
                consumerId: h.consumerId,
                consumerRoot: h.root,
                turn: { traceId: TRACE, workerId: 'worker-lead', hostStep: 0 },
                collectedAt: '2026-11-28T10:00:00.000Z',
                observationWindow: { limit: TRACE_OBSERVATION_LIMIT, rowsReturned: 1 },
                observations: await h.store.listObservations(h.consumerId, TRACE_OBSERVATION_LIMIT),
                reads: [{ path: 'src/a.ts', sha256: sha256('a\n') }],
                calls: [],
                claimJev: null,
                packetItems: [],
                packet: { present: false, specVersion: null },
                cited: { reads: 1, calls: 1, packetItems: 0 },
                primitiveCount: 1,
            });

            // Everything except the four fields ESO's own measurement owns is the reducer's, byte
            // for byte — the shell adds no rule of its own (INV-EVCO-13).
            const strip = (value: any) => JSON.stringify({
                ...value,
                reads: value.reads.map((read: any) => ({ ...read, observed: { ...read.observed, sha256: undefined, unverifiable: undefined, reason: undefined, status: undefined, root: undefined } })),
                disagreement: undefined,
            });
            expect(strip(record)).toBe(strip(expected));
            // And it is NON-vacuous: that same input WITHOUT the hash (what the host rows alone
            // give the reducer) is unverifiable, which is what ESO's read is there to fix.
            const withoutHash = collectTurnPrimitives({
                consumerId: h.consumerId,
                consumerRoot: h.root,
                turn: { traceId: TRACE, workerId: 'worker-lead', hostStep: 0 },
                collectedAt: '2026-11-28T10:00:00.000Z',
                observationWindow: { limit: TRACE_OBSERVATION_LIMIT, rowsReturned: 1 },
                observations: [],
                reads: [{ path: 'src/a.ts', sha256: null }],
                calls: [],
                claimJev: null,
                packetItems: [],
                packet: { present: false, specVersion: null },
            });
            expect(withoutHash.reads[0].observed.sha256).toBeNull();
            expect(record.reads[0].observed.sha256).toBe(sha256('a\n'));
            expect(record.reads[0].observed.unverifiable).toBe(false);
        } finally {
            h.cleanup();
        }
    });

    it('INV-EVCO-14: no module singleton — two instances over two stores stay independent', async () => {
        const one = await harness();
        const two = await harness();
        try {
            await seed(one.store, one.consumerId, [row('o1', 'action.recorded', { tool: 'Bash', files: ['../../x'] })]);

            const collected = await one.service.collectTurn(one.consumerId, TRACE);
            const untouched = await two.service.collectTurn(two.consumerId, TRACE);

            expect(collected.record.consumer.id).toBe(one.consumerId);
            expect((collected.record.turn as any).traceId).toBe(TRACE);
            expect(untouched.record.consumer.id).toBe(two.consumerId);
            expect(untouched.record.reads).toEqual([]);
            expect(two.ingestCalls()).toBe(1);
        } finally {
            one.cleanup();
            two.cleanup();
        }
    });

    it('INV-EVCO-13: every record field the reducer does not own still comes from it', async () => {
        const h = await harness();
        try {
            await seed(h.store, h.consumerId, [row('o1', 'evidence.packet', {
                items: [{ id: 'i1', kind: 'file', hash: sha256('a\n') }],
                specVersion: '1',
            })]);

            const { record } = await h.service.collectTurn(h.consumerId, TRACE);

            expect(record.event).toBe('evidence.collected');
            expect(record.schemaVersion).toBe(1);
            expect(record.packet.present).toBe(true);
            expect(record.packet.items.map((item) => item.id)).toEqual(['i1']);
            // INV-EVCO-09's packet contract: no path is invented for a packet item.
            expect(record.packet.items[0].path).toBeUndefined();
            // The packet's own rows are cited once, not twice (row count and shell count agree).
            expect(record.cited.packetItems).toBe(1);
        } finally {
            h.cleanup();
        }
    });
});

/**
 * G-49 (operator ruling: option A) — a truncated turn is GRADED on its full proof.
 *
 * `fitToBudget` exists so ingest does not reject an oversized envelope. It was never meant to decide
 * what the verdict is based on, yet `collectTurn` used to return the fitted copy, so the hybrid graded
 * a turn by a shorter list than the one that was compared. A read-only turn whose reads were dropped
 * derived `none`, and claim `allow` became `partial` + EVIDENCE_CLAIMED_UNPROVEN — the verdict saying
 * the host cited evidence nothing proved, when the proof existed and ESO deleted it for space.
 *
 * This pins the split: `record` is complete (graded), `persisted` is fitted (stored).
 */
describe('G-49 — the graded record keeps every proof the stored one drops', () => {
    it('a read-only turn over the byte budget still grades on the read it has', async () => {
        const h = await harness();
        try {
            // Enough reads to force truncation; the point is `record` vs `persisted`, not the count.
            const files = Array.from({ length: 260 }, (_, index) =>
                `src/services/billing/invoices/invoice-${String(index).padStart(4, '0')}.service.ts`);
            await seed(h.store, h.consumerId, [row('o1', 'action.recorded', { tool: 'Read', files })]);
            const { record, persisted, truncated } = await h.service.collectTurn(h.consumerId, TRACE, { collectedAt: '2026-11-28T10:00:00.000Z' });
            expect(truncated).not.toBeNull();
            // The graded copy keeps everything it compared…
            expect(record.reads.length).toBe(260);
            // …and the stored copy says, in the record itself, that it is shorter and by how much.
            expect(persisted.reads.length).toBeLessThan(260);
            expect(persisted.degraded).toMatchObject({ at: true, by: 'payload-budget' });
            expect(persisted.degraded.readsDropped).toBe(260 - persisted.reads.length);
            // The counts survive truncation, so an auditor can still see what was measured —
            // compared against the GRADED record rather than a hardcoded number, because the turn
            // contributes one extra primitive beyond the reads (the action row itself).
            expect(persisted.cited.reads).toBe(record.cited.reads);
            expect(persisted.empty.primitives).toBe(record.empty.primitives);
            expect(persisted.empty.primitives).toBeGreaterThan(260);
        } finally {
            h.cleanup();
        }
    });
});
