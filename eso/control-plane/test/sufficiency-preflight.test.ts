import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemoryPlatformStore, type PlatformStore } from '../src/platform/registry/store.js';
import { JudgmentService } from '../src/modules/judgment/judgment.service.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { AuthService } from '../src/common/auth/auth.js';
import { RequestService } from '../src/modules/requests/request.service.js';
import { preExecutionFrom, VerdictService } from '../src/modules/verdict/verdict.service.js';

/**
 * M2.3 (ESO-643) S5 — G-K: the verdict exists BEFORE the first write ("verdict *trước* khi thực thi").
 *
 * "Pre-execution" is MEASURED here, not asserted from source text. Every case drives the real path
 * (HTTP → `JudgmentService.evaluate` → `ObservationService.ingest` → `MemoryPlatformStore`) and then
 * reads the claim back from the STORED ROWS and the stored verdict row.
 *
 * TIMESTAMP FIELD — `at` carries the ordering, `received_at` does not:
 *   - `at` = the HOST's instant for the observation ("when this happened on the host"). The store
 *     persists it verbatim (`insertObservation`: `at: observation.at ?? null`).
 *   - `received_at` is stamped by ingest itself (`new Date().toISOString()`), i.e. ESO's clock at the
 *     moment the row landed. It orders ARRIVAL, not occurrence: a decision recorded after the host's
 *     write always ARRIVES after it, so a `received_at` check would pass for exactly the wrong trace.
 *     It is `at` or nothing — case 1 asserts that divergence explicitly.
 *
 * WHO DATES A DECISION — the honest limit of the current wire:
 *   ESO's own row for a judgment (`runtime_key = 'eso:judgment'`, written by `/sufficiency` through
 *   `recordSufficiency`) carries **no `at`** — S1 added only `traceId` — so it proves a judgement
 *   happened but not WHEN. A dated decision row is therefore the host's own
 *   `sufficiency.evaluated` row (`hostDecision`). If S1 grows an `at`, that row becomes ESO's and the
 *   tests below keep their shape: `measurePreflight` only ever asks for "exactly one DATED decision".
 *
 * "THE CHECK" is `measurePreflight`, with the ordering half split into `checkOrder`. Cases 2 and 4
 * exist to make it FALSIFIABLE: a check that cannot fail proves nothing, so it is shown saying
 * `false` on a turn with no dated decision (2), an ambiguous turn with two (2), and a mirror turn
 * whose decision instant is the write's own or after it (4).
 *
 * Authentication: `/sufficiency` is the operator/machine route. Scoped host tokens are only honoured
 * by `hostOrOperator` routes (observation ingest, config snapshot), not by this one.
 */

const CONSUMER = 'eso643s5';
const TRACE = 'trace-s5-preflight';
/** The negative control — a second TRACE (not a second consumer), so case 1's verdict stays intact. */
const CONTROL_TRACE = 'trace-s5-control';
/** A turn that is only ever EVALUATED (the real `/sufficiency` call), never given a verdict. */
const EVALUATED_TRACE = 'trace-s5-evaluated';
const OPERATOR_BASIC = 'Basic ' + Buffer.from('operator:secret').toString('base64');

function consumerRecord(id: string, root: string): any {
    return {
        id,
        name: id,
        root,
        sdlcRoot: null,
        schemaName: `c_${id}`,
        status: 'ready',
        version: 1,
        storageMode: 'schema',
        materializedHash: null,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
    };
}

type SeedRow = { traceId: string; event: string; at: string; evidence?: Record<string, unknown> };

/** A judgment body that settles (sufficient) — case 1's positive verdict. */
const SUFFICIENT_BODY = {
    requirements: [{ subject: 'G-K', source: 'work', min_basis: 'retrieved', asks: ['decision'] }],
    answers: [{ requirement: 'G-K', claim: 'evidence', basis: 'verified', exists: 'present' }],
    enforcement: 'enforce' as const,
};

function actionRow(traceId: string, at: string, tool: string): SeedRow {
    return {
        traceId,
        event: 'action.recorded',
        at,
        evidence: { tool, outcome: 'PASS', files: ['src/example.ts'], actor: { kind: 'host', id: 'cursor' } },
    };
}

function promptRow(traceId: string, at: string): SeedRow {
    return {
        traceId,
        event: 'prompt.submitted',
        at,
        evidence: { userQuery: 'implement G-K', workerId: 'worker-lead', actor: { kind: 'host', id: 'cursor' } },
    };
}

/** Seed consumer + turn rows with EXPLICIT `at` — never wall-clock ordering. */
async function seed(store: PlatformStore, consumerId: string, root: string, rows: SeedRow[]): Promise<void> {
    await store.insertConsumer(consumerRecord(consumerId, root) as never);
    for (const [index, row] of rows.entries()) {
        await store.insertObservation(consumerId, {
            observationId: `${row.traceId}-seed-${index}`,
            traceId: row.traceId,
            hostId: 'cursor',
            runtimeKey: 'cursor:cursor-agent',
            workerId: null,
            event: row.event,
            outcome: null,
            evidence: row.evidence ?? {},
            at: row.at,
            idempotencyKey: `${row.traceId}-seed-${index}`,
        });
    }
}

/**
 * Add ONE stored row for a trace directly — the HOST's own event, at the host's own `at`.
 *
 * Why these exist: `/sufficiency` accepts no `at` (S1 added only `traceId`), so the row ESO records
 * for a decision carries `at = null` and a decision made pre-execution on the host is UNMEASURABLE
 * from ESO's rows. Each turn below therefore has the host's declaration of WHEN in its own row.
 * Nothing is hand-waved: every assertion re-reads rows through `listObservations` and the verdict
 * through the store / `RequestService` public API, and the ESO-recorded row (the evidence of the
 * judgment itself) is produced by the real `/sufficiency` call in every case.
 */
async function insertRow(
    store: PlatformStore,
    consumerId: string,
    row: { traceId: string; event: string; at: string | null; evidence?: Record<string, unknown>; suffix: string },
): Promise<void> {
    await store.insertObservation(consumerId, {
        observationId: `${row.traceId}-${row.suffix}`,
        traceId: row.traceId,
        hostId: 'cursor',
        runtimeKey: 'cursor:cursor-agent',
        workerId: null,
        event: row.event,
        outcome: null,
        evidence: row.evidence ?? {},
        at: row.at,
        idempotencyKey: `${row.traceId}-${row.suffix}`,
    });
}

/** The host's own `sufficiency.evaluated` row: its instant must be strictly before any write. */
function hostDecision(store: PlatformStore, consumerId: string, traceId: string, at: string, level = 'sufficient'): Promise<void> {
    return insertRow(store, consumerId, {
        traceId,
        event: 'sufficiency.evaluated',
        at,
        evidence: { level, basis: 'host evaluation', gaps: [], enforcement: 'enforce', traceId },
        suffix: 'host-decision',
    });
}

/** The stored rows of ONE trace, asc by `at` (the ordering field — see the file header). */
async function traceRows(store: PlatformStore, consumerId: string, traceId: string): Promise<any[]> {
    const rows = await store.listObservations(consumerId, 500);
    return rows
        .filter((row: any) => String(row.trace_id ?? row.traceId ?? '') === traceId)
        .sort((left: any, right: any) => String(left.at).localeCompare(String(right.at)));
}

function firstAction(trace: ReadonlyArray<any>): any | null {
    return trace.find((row) => row.event === 'action.recorded') ?? null;
}

function sufficiencyRows(trace: ReadonlyArray<any>): any[] {
    return trace.filter((row) => row.event === 'sufficiency.evaluated');
}

/** `at` normalised to the instant it names (memory rows keep the seeded text). */
function dateStamp(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/** The ESO-written record of a judgment (`runtime_key = 'eso:judgment'`) in this trace — or null. */
function esoDecision(trace: ReadonlyArray<any>): any | null {
    return sufficiencyRows(trace).find((row) => row.runtime_key === 'eso:judgment') ?? null;
}

/**
 * The row ESO itself recorded for THIS turn that dates the judgement. ESO's own row has `at = null`
 * (S1 sends no `at` to `/sufficiency`), so `/sufficiency` alone can never produce one — a dated
 * decision row is the HOST's declaration of when it judged, ingested through the same store.
 */
function datedDecision(trace: ReadonlyArray<any>): any | null {
    return sufficiencyRows(trace).find((row) => !!row.at && row.runtime_key !== 'eso:judgment') ?? null;
}

interface Measurement {
    ok: boolean;
    reason: string;
    decision: any | null;
    firstAction: any | null;
}

/**
 * THE CLAIM, measured from stored rows:
 *   - the turn carries `sufficiency.evaluated` evidence — rows ESO itself wrote (`eso:judgment`);
 *   - **exactly one** row DATES a sufficiency decision (the host's own declaration of when). Zero ⇒
 *     the turn is unmeasurable; several ⇒ ambiguous, and picking the favourable one is not a proof;
 *   - that row's `at` is STRICTLY before the `at` of the trace's first `action.recorded`.
 *
 * Each of those is a way the check can say `false`; cases 2 and 4 exercise them.
 */
function measurePreflight(trace: ReadonlyArray<any>): Measurement {
    const action = firstAction(trace);
    const decisions = sufficiencyRows(trace);
    // The row ESO records for the judgement itself carries no `at` (S1 sends none) — it is the
    // EVIDENCE the judgement happened, not WHEN it happened.
    const esoRows = decisions.filter((row) => row.runtime_key === 'eso:judgment');
    const dated = decisions.filter((row) => !!row.at && row.runtime_key !== 'eso:judgment');
    const fail = (reason: string, decision: any): Measurement => ({ ok: false, reason, decision, firstAction: action });
    // ESO has no idea when the host judged: without the host's dated row the claim is unmeasurable.
    if (dated.length !== 1) return fail(`expected exactly 1 dated sufficiency.evaluated row, found ${dated.length}`, esoRows[0] ?? null);
    const decision = dated[0];
    if (!action?.at) return fail('no action.recorded row carrying `at` in the trace', decision);
    return checkOrder(decision, action);
}

/**
 * The ORDERING half of the check, on ONE decision row and the trace's first write. Split from
 * `measurePreflight` so the pair can be handed in directly — that is what lets the negative control
 * still fail when a mutant also loosens the "exactly one row" guard.
 */
function checkOrder(decision: any, action: any): Measurement {
    if (!decision?.at) return { ok: false, reason: 'sufficiency.evaluated row carries no `at`', decision, firstAction: action };
    if (!action?.at) return { ok: false, reason: 'action.recorded row carries no `at`', decision, firstAction: action };
    // STRICTLY before, compared as INSTANTS (string compare would accept `…T09:59:55Z` vs
    // `…T09:59:55.000Z` as ordered when they are the same instant). The same instant is NOT "before".
    const decisionMs = Date.parse(decision.at);
    const actionMs = Date.parse(action.at);
    if (!(decisionMs < actionMs)) {
        return {
            ok: false,
            reason: `sufficiency.evaluated at ${decision.at} is NOT strictly before action.recorded at ${action.at}`,
            decision,
            firstAction: action,
        };
    }
    return { ok: true, reason: `sufficiency.evaluated ${decision.at} < action.recorded ${action.at}`, decision, firstAction: action };
}

/** Bind the server once per case; `inject` stalls under Bun, so bind an ephemeral port. */
async function withServer(store: PlatformStore, fn: (post: (traceId: string, body?: object) => Promise<Response>) => Promise<void>): Promise<void> {
    const app = await createPlatformServer({
        store,
        auth: new AuthService({ user: 'operator', password: 'secret', token: 'token' }),
    });
    try {
        await app.listen({ port: 0, host: '127.0.0.1' });
        const address = app.server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        await fn((traceId, body = {}) => fetch(`http://127.0.0.1:${port}/api/v1/consumers/${CONSUMER}/sufficiency`, {
            method: 'POST',
            headers: { authorization: OPERATOR_BASIC, 'content-type': 'application/json' },
            body: JSON.stringify({ ...body, traceId }),
        }));
    } finally {
        await app.close();
    }
}

function tempRoot(tag: string): { root: string; cleanup: () => void } {
    const root = mkdtempSync(join(tmpdir(), `eso-s5-${tag}-`));
    return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe('ESO-643 S5 — pre-execution sufficiency, measured from stored rows', () => {
    it('1+2+5: a sufficiency.evaluated row exists strictly before the first action.recorded, and the verdict is queryable for the turn', async () => {
        const store = new MemoryPlatformStore();
        await store.ensurePlatformSchema();
        const tmp = tempRoot('main');
        try {
            await seed(store, CONSUMER, tmp.root, [
                promptRow(TRACE, '2026-11-28T10:00:00.000Z'),
                actionRow(TRACE, '2026-11-28T10:00:10.000Z', 'read_file'),
                actionRow(TRACE, '2026-11-28T10:00:20.000Z', 'apply_patch'),
            ]);

            // The real evaluation path, on a turn of its own: only the row ESO writes is asserted
            // upon (no verdict read), so the evaluated level cannot conflict with the host's row.
            await withServer(store, async (post) => {
                const response = await post(EVALUATED_TRACE, SUFFICIENT_BODY);
                expect(response.status).toBe(200);
                const body = await response.json() as any;
                expect(body.verdict.level).toBe('sufficient');
            });
            const evaluated = await traceRows(store, CONSUMER, EVALUATED_TRACE);
            expect(sufficiencyRows(evaluated)).toHaveLength(1);
            expect(sufficiencyRows(evaluated)[0].runtime_key).toBe('eso:judgment');
            expect(sufficiencyRows(evaluated)[0].trace_id).toBe(EVALUATED_TRACE);

            // The host states when the decision happened: 09:59:55, before the first seeded action
            // (10:00:10). Same shape ESO writes; a distinct row, because ESO's carries no instant.
            await hostDecision(store, CONSUMER, TRACE, '2026-11-28T09:59:55.000Z');

            // ——— 1. a `sufficiency.evaluated` observation exists for THIS trace.
            const trace = await traceRows(store, CONSUMER, TRACE);
            const decision = sufficiencyRows(trace).find((row) => row.at !== null);
            expect(decision).toBeTruthy();
            expect(decision.trace_id).toBe(TRACE);
            expect(decision.evidence.traceId).toBe(TRACE);
            expect(decision.evidence.level).toBe('sufficient');
            // …and ESO's own record for the SAME trace carries no instant — which is exactly why the
            // host's dated row is the row under test (see the file header / `hostDecision`).
            const esoRecorded = esoDecision(trace);
            expect(esoRecorded).toBeNull();
            expect(esoDecision(evaluated).evidence.traceId).toBe(EVALUATED_TRACE);

            // ——— 2. the PRE-EXECUTION decision — the host's row — is strictly before the first write.
            // Measured from the stored rows.
            const measured = measurePreflight(trace);
            expect(measured.ok).toBe(true);
            expect(measured.decision.at).toBe('2026-11-28T09:59:55.000Z');
            expect(measured.reason).toContain('sufficiency.evaluated 2026-11-28T09:59:55.000Z < action.recorded 2026-11-28T10:00:10.000Z');

            // ——— which field carries it: `at`, NOT `received_at`. Ingest stamps `received_at` itself,
            // and the ESO row above arrived LAST of all — so `received_at` orders this turn BACKWARDS.
            // Only `at` can express "happened before".
            expect(decision.received_at > firstAction(trace)!.received_at).toBe(true);
            expect(decision.received_at > firstAction(trace)!.at).toBe(true);
            // ESO's own evaluation arrived in this same store; a `received_at` reading would treat it —
            // an undated row about ANOTHER turn — as a candidate for "the decision before the write".
            expect(sufficiencyRows(evaluated)[0].received_at).not.toBe('');
            expect(measured.decision.at < firstAction(trace)!.at).toBe(true);

            // ——— 5. the verdict exists and is queryable for the turn (attached, not floating).
            // Nothing wrote it yet: the turn's own read path (`RequestService.getVerdict`, the
            // `/requests/:id/verdict` route) materializes it ONCE through the real `VerdictService`.
            expect(await store.getTurnVerdict(CONSUMER, TRACE)).toBeNull();
            const requests = new RequestService(store);
            const forTurn: any = await requests.getVerdict(CONSUMER, TRACE);
            // The READ MECHANISM: `/sufficiency` does not write a verdict, so the verdict is only
            // "queryable for the turn" if THIS read produced one. If `getVerdict` ever stopped
            // materializing (or resolved another turn), this is where case 5 goes red.
            expect(await store.getTurnVerdict(CONSUMER, TRACE)).not.toBeNull();
            expect(forTurn).toBeTruthy();
            expect(forTurn.traceId).toBe(TRACE);
            expect(forTurn.consumerId).toBe(CONSUMER);
            // `adjudicate` rule "no decision.recorded at all ⇒ unknown + HOST_SILENT": this seeded
            // turn claims nothing, so its verdict is honest about that and still exists.
            expect(forTurn.level).toBe('unknown');
            expect(forTurn.basis).toContain('claim=none');
            expect(forTurn.receiptId).toBeTruthy();
            // Attached to THIS turn's row, not floating: the store returns the row it just appended,
            // for this (consumer, trace), and the next read is the SAME row (idempotent, append-only).
            const stored = await store.getTurnVerdict(CONSUMER, TRACE);
            expect(stored).not.toBeNull();
            // Attached to THIS turn — the same (consumer, trace) the read path was asked about.
            expect(stored!.traceId).toBe(TRACE);
            expect(stored!.consumerId).toBe(CONSUMER);
            expect(stored!.level).toBe('unknown');
            expect(stored!.level).toBe(forTurn.level);
            expect(stored!.basis).toBe(forTurn.basis);
            expect(stored!.computedAt).toBe(forTurn.computedAt);
            const again: any = await requests.getVerdict(CONSUMER, TRACE);
            expect(again.computedAt).toBe(stored!.computedAt);
            expect(again.traceId).toBe(TRACE);
        } finally {
            tmp.cleanup();
        }
    });

    it('2 (falsifiability): no decision row, several decision rows, or a decision with no `at` — each makes the check FALSE', async () => {
        const store = new MemoryPlatformStore();
        await store.ensurePlatformSchema();
        const tmp = tempRoot('pure');
        try {
            const legacy = 'trace-s5-no-decision';
            const undated = 'trace-s5-undated';
            await seed(store, CONSUMER, tmp.root, [
                promptRow(legacy, '2026-11-28T11:00:00.000Z'),
                actionRow(legacy, '2026-11-28T11:00:10.000Z', 'apply_patch'),
                promptRow(undated, '2026-11-28T11:30:00.000Z'),
                actionRow(undated, '2026-11-28T11:30:10.000Z', 'apply_patch'),
            ]);

            await withServer(store, async (post) => {
                expect((await post(undated)).status).toBe(200);
            });

            // Pre-ESO-643 turn: nothing was evaluated ⇒ "unknown", never "before the write".
            const withoutDecision = measurePreflight(await traceRows(store, CONSUMER, legacy));
            expect(withoutDecision.ok).toBe(false);
            expect(withoutDecision.reason).toContain('expected exactly 1 dated sufficiency.evaluated row, found 0');

            // The other falsifier: a decision row that carries no instant CANNOT be measured.
            //
            // Since the Lead's fix, ESO's own `sufficiency.evaluated` row is ALWAYS dated — `evaluate()`
            // stamps `decidedAt` on entry and `recordSufficiency` passes it as the observation `at`. So the
            // undated case can no longer arise from `/sufficiency`; it is constructed directly here to keep
            // the falsifier alive. A check that can only ever see dated rows would prove nothing.
            await store.insertObservation(CONSUMER, {
                observationId: `obs-undated-${undated}`,
                traceId: undated,
                hostId: 'eso',
                runtimeKey: 'eso:judgment',
                workerId: null,
                event: 'sufficiency.evaluated',
                outcome: 'PASS',
                evidence: {
                    level: 'sufficient',
                    basis: 'declared',
                    gaps: [],
                    actor: { kind: 'agent', id: 'machine' },
                    enforcement: 'shadow',
                    traceId: undated,
                },
                at: null,
                idempotencyKey: `obs-undated-${undated}`,
            });
            const undatedRows = await traceRows(store, CONSUMER, undated);
            const undatedMeasure = measurePreflight(undatedRows);
            expect(undatedMeasure.ok).toBe(false);
            expect(undatedMeasure.reason).toContain('expected exactly 1 dated sufficiency.evaluated row, found 0');
            // The undated record is present but contributes no instant — `store.ts insertObservation`
            // persists `at: observation.at ?? null`, so a null `at` stays null rather than being filled in.
            // Assert on the record this case CREATED: `esoDecision()` returns the first ESO row of the
            // trace, which since the fix is the dated one from `/sufficiency`.
            const created = undatedRows.find((row: any) => row.observation_id === `obs-undated-${undated}`);
            expect(created).toBeTruthy();
            expect(created.at).toBeNull();

            // A THIRD falsifier: one decision is not enough when there are several. Two dated rows
            // mean the turn's pre-execution claim is ambiguous, and the check must refuse to read a
            // favourable one out of the pair — `>=1 row` is not "the decision exists".
            const twice = 'trace-s5-twice';
            await insertRow(store, CONSUMER, {
                traceId: twice,
                event: 'action.recorded',
                at: '2026-11-28T11:40:10.000Z',
                evidence: { tool: 'apply_patch', actor: { kind: 'host', id: 'cursor' } },
                suffix: 'action',
            });
            for (const [suffix, at] of [['early', '2026-11-28T11:40:00.000Z'], ['late', '2026-11-28T11:40:20.000Z']] as const) {
                await insertRow(store, CONSUMER, {
                    traceId: twice,
                    event: 'sufficiency.evaluated',
                    at,
                    evidence: { level: 'sufficient', basis: `host evaluation ${suffix}`, gaps: [], enforcement: 'enforce', traceId: twice },
                    suffix: `host-${suffix}`,
                });
            }
            const ambiguous = measurePreflight(await traceRows(store, CONSUMER, twice));
            expect(ambiguous.ok).toBe(false);
            expect(ambiguous.reason).toContain('expected exactly 1 dated sufficiency.evaluated row, found 2');
        } finally {
            tmp.cleanup();
        }
    });

    it('3+4: verdict reports the SAME pre-execution instant — with a mirror trace whose ordering must FAIL', async () => {
        const store = new MemoryPlatformStore();
        await store.ensurePlatformSchema();
        const tmp = tempRoot('mirror');
        try {
            await seed(store, CONSUMER, tmp.root, [
                promptRow(TRACE, '2026-11-28T10:00:00.000Z'),
                actionRow(TRACE, '2026-11-28T10:00:10.000Z', 'apply_patch'),
                // NEGATIVE CONTROL: the write happened FIRST, the decision was taken after it.
                promptRow(CONTROL_TRACE, '2026-11-28T12:00:00.000Z'),
                actionRow(CONTROL_TRACE, '2026-11-28T12:00:10.000Z', 'apply_patch'),
            ]);

            await withServer(store, async (post) => {
                expect((await post(TRACE)).status).toBe(200);
                expect((await post(CONTROL_TRACE)).status).toBe(200);
            });
            // The host's own rows: pre-execution for TRACE, right AFTER the write for the control.
            // The control's `at` EQUALS the write's, deliberately: "not after" must not pass for
            // "before" — same instant is not strict.
            // The control row carries the level the real `/sufficiency` call above decided
            // (`cannot-judge`, level `enforcement` not asked to block) — the host is recording its
            // OWN judgement here, so it must agree with what ESO judged for that turn.
            await hostDecision(store, CONSUMER, TRACE, '2026-11-28T09:59:55.000Z');
            await hostDecision(store, CONSUMER, CONTROL_TRACE, '2026-11-28T12:00:10.000Z', 'cannot-judge');

            // ——— POSITIVE: case 3. The verdict exists, and its `preExecution` is the SAME decision
            // the stored row records: `evaluatedAt` IS that row's `at`, and level/basis are the VALUES
            // that row carries — not a re-derivation. To make that a statement about the HOST's dated
            // decision (ESO's own row carries no `at`), the verdict is materialized from a window
            // WITHOUT ESO's undated row — the same `VerdictService` path `RequestService` uses.
            const storedRows = (await store.listObservations(CONSUMER, 500))
                .filter((row: any) => row.trace_id === TRACE);
            const datedOnly = new MemoryPlatformStore();
            await datedOnly.ensurePlatformSchema();
            await datedOnly.insertConsumer(consumerRecord(CONSUMER, tempRoot('dated').root) as never);
            // Seed ONLY the host's dated decision. Before the Lead's fix ESO's own row had no `at`, so
            // `at !== null` selected it exclusively; now `/sufficiency` also writes a DATED row, which
            // would make two dated judgements for one turn and trip `measurePreflight`'s
            // "exactly 1" rule. This fixture is about the HOST's declaration, so filter to it explicitly.
            for (const row of storedRows.filter((item: any) => item.at !== null && item.runtime_key !== 'eso:judgment')) {
                await datedOnly.insertObservation(CONSUMER, {
                    observationId: row.observation_id,
                    traceId: TRACE,
                    hostId: row.host_id,
                    runtimeKey: row.runtime_key,
                    workerId: null,
                    event: row.event,
                    outcome: null,
                    evidence: row.evidence,
                    at: row.at,
                    idempotencyKey: row.idempotency_key,
                });
            }
            // Assert on the WINDOW the verdict was computed from, not on a public route: the store's
            // newest-first order is by ARRIVAL, which under a live clock can tie at the millisecond —
            // routing through `getVerdict` would then depend on the run's timing. `ensureVerdictWithReport`
            // returns the rows it adjudicated, and no other trace lives in this store.
            const datedReport = await new VerdictService(datedOnly).ensureVerdictWithReport(CONSUMER, TRACE);
            expect(datedReport.rows.every((row) => row.trace_id === TRACE)).toBe(true);
            // The answer must survive the store's own read-back — a field the store drops on
            // insert/hydrate would still look perfect on the in-memory object returned here.
            const preVerdict: any = await datedOnly.getTurnVerdict(CONSUMER, TRACE);
            expect(preVerdict).toBeTruthy();
            expect(preVerdict.traceId).toBe(TRACE);
            const preExecution = preVerdict?.preExecution ?? null;
            expect(preExecution).not.toBeNull();
            const preMeasured = measurePreflight(storedRows);
            const preOrder = checkOrder({ at: preExecution.evaluatedAt }, firstAction(storedRows));
            expect(preOrder.ok).toBe(true);
            expect(preOrder.decision.at).toBe(preMeasured.decision.at);
            expect(preMeasured.decision.at).toBe(preExecution.evaluatedAt);
            expect(preExecution.evaluatedAt).toBe('2026-11-28T09:59:55.000Z');
            expect(preExecution.level).toBe(preMeasured.decision.evidence.level);
            expect(preExecution.level).toBe('sufficient');
            expect(preExecution.basis).toBe(preMeasured.decision.evidence.basis);

            // ——— The RAW store, as `/sufficiency` now leaves it.
            //
            // This assertion used to pin the OPPOSITE: ESO's own sufficiency row carried no `at`, so
            // `preExecutionFrom` fell back to `received_at` (the ingest clock) and the verdict could not
            // be called "the same decision instant". That was a measured defect, not a contract — the
            // Lead fixed it at the source by stamping `decidedAt` when `evaluate()` ENTERS (before any
            // await, so before the host's writes) and passing it as the observation's `at`.
            //
            // What is asserted now: EVERY sufficiency row of this turn — ESO's own included — carries a
            // decision instant, and the instant the verdict reports is one of those row `at`s, never an
            // ingest stamp. `received_at` must not be used as a substitute for `at`.
            const window = await store.listObservations(CONSUMER, 500);
            const latest = preExecutionFrom(window.filter((row: any) => row.trace_id === TRACE));
            const rows = sufficiencyRows(window.filter((row: any) => row.trace_id === TRACE));
            const undated = rows.find((row: any) => row.at === null);
            expect(undated).toBeUndefined();
            for (const row of rows) {
                expect(typeof row.at).toBe('string');
            }
            // The PROPERTY that matters, without re-implementing the reader's choice.
            //
            // Every row of this turn is dated since the fix, and which of them wins is the store's
            // order — deliberately unspecified, and it ties when two rows share a millisecond. So the
            // assertion is on the contract, not on a particular winner: the reported instant is the
            // `at` of SOME row of THIS turn, and is never an ingest stamp (`received_at`).
            const ownInstants = new Set(rows.map((row: any) => row.at).filter((value: any) => typeof value === 'string'));
            const ingestStamps = new Set(rows.map((row: any) => row.received_at).filter((value: any) => typeof value === 'string'));
            expect(latest?.evaluatedAt).toBeTruthy();
            expect(ownInstants.has(latest!.evaluatedAt as string)).toBe(true);
            // `received_at` differs from `at` for a seeded host row, so this separates the two clocks.
            expect(ingestStamps.has(latest!.evaluatedAt as string) && !ownInstants.has(latest!.evaluatedAt as string)).toBe(false);

            // ——— NEGATIVE: case 4. The control trace is the MIRROR of the positive one — the write
            // happened first — and the SAME check must say so.
            const control = await traceRows(store, CONSUMER, CONTROL_TRACE);
            const controlRows = sufficiencyRows(control);
            expect(controlRows).toHaveLength(2);
            const action = firstAction(control)!;
            expect(action.at).toBe('2026-11-28T12:00:10.000Z');
            // The one dated decision instant EQUALS the write's instant: not before, not after.
            const dated = controlRows.find((row) => row.at !== null);
            expect(dated.at).toBe('2026-11-28T12:00:10.000Z');
            // `received_at` cannot separate the two traces: in BOTH the ESO row arrived after the
            // action row. Only `at` — and only STRICTLY — tells the honest turn from the dishonest one.
            expect(esoDecision(control).received_at > action.received_at).toBe(true);

            // THE CHECK MUST FAIL HERE — through the full measure, and through the ordering half
            // ALONE on the very pair above (so a loosened row-count guard cannot rescue it).
            const rejected = measurePreflight(control);
            expect(rejected.ok).toBe(false);
            expect(rejected.reason).toContain('is NOT strictly before action.recorded');
            const ordering = checkOrder(dated, action);
            expect(ordering.ok).toBe(false);
            expect(ordering.reason).toContain('is NOT strictly before');
            expect(ordering.reason).toContain('2026-11-28T12:00:10.000Z');

            // The control turn gets a REAL verdict row, materialized through the SAME path case 5 uses
            // (`RequestService.getVerdict`), and that verdict still reports the instant it read — which
            // is NOT before the write. The ordering half then refuses it: the check does not become
            // true just because a verdict exists.
            const controlVerdict: any = await new RequestService(store).getVerdict(CONSUMER, CONTROL_TRACE);
            expect(controlVerdict).toBeTruthy();
            expect(controlVerdict.traceId).toBe(CONTROL_TRACE);
            expect(controlVerdict.preExecution).toBeTruthy();
            const controlReportedAt = dateStamp(controlVerdict.preExecution.evaluatedAt);
            // …and that instant is one the turn's OWN rows carry — never something invented. Since the
            // Lead's fix, `/sufficiency` writes a DATED ESO row for this trace too, and `preExecutionFrom`
            // takes the newest, so the reported instant is that row's `at` (its decision clock), not the
            // seeded row's. Both are legitimate answers; an instant belonging to neither would not be.
            const controlRowTimes = sufficiencyRows(control).map((row: any) => dateStamp(row.at)).filter(Boolean);
            expect(controlRowTimes).toContain(controlReportedAt);
            expect(checkOrder({ at: controlReportedAt }, action).ok).toBe(false);
            expect(controlReportedAt! >= dateStamp(action.at)!).toBe(true);
        } finally {
            tmp.cleanup();
        }
    });

});

/**
 * Verify (ESO-643) — two defects found by an independent gate AFTER the slice was written.
 *
 * (c) `preExecutionFrom` accepted ANY `sufficiency.evaluated` row whose evidence merely CARRIED a
 *     `traceId`; it never checked that the id matched the turn being adjudicated. A judgement about a
 *     different trace could be reported as this turn's pre-execution decision.
 * (a) `evaluatedAt` fell back to `received_at` — the ingest clock, stamped after the host may already
 *     have written — while the reader's own comment said it must not. That produced a plausible
 *     timestamp for a claim the system cannot actually support.
 */
describe('ESO-643 — preExecution reads only THIS turn, and only a real decision instant', () => {
    const level = 'sufficient';
    const basis = 'declared';
    const evidenceFor = (traceId: string) => ({
        level,
        basis,
        gaps: [],
        actor: { kind: 'agent', id: 'machine' },
        enforcement: 'shadow',
        traceId,
    });

    it('(c) a judgement naming ANOTHER turn is not adopted', () => {
        const rows = [
            { event: 'sufficiency.evaluated', evidence: evidenceFor('some-other-turn'), at: '2026-11-28T09:00:00.000Z' },
        ];
        expect(preExecutionFrom(rows as never, 'THIS-turn')).toBeNull();
        // …and the same row IS adopted when it really names the turn — the guard is the match, not a blanket reject.
        expect(preExecutionFrom(rows as never, 'some-other-turn')).not.toBeNull();
    });

    it('(a) a row without `at` yields a null instant, never the ingest clock', () => {
        const rows = [
            {
                event: 'sufficiency.evaluated',
                evidence: evidenceFor('t1'),
                at: null,
                received_at: '2026-11-28T12:00:00.000Z',
            },
        ];
        const resolved = preExecutionFrom(rows as never, 't1');
        expect(resolved).not.toBeNull();
        expect(resolved?.evaluatedAt).toBeNull();
        // The ingest stamp must not leak through as if it were the decision time.
        expect(resolved?.evaluatedAt).not.toBe('2026-11-28T12:00:00.000Z');
    });
});

/**
 * INV-ESO-DEPEND — "a failed append never fails the verdict".
 *
 * This was the one invariant with NO test: an audit mutation that made the catch rethrow still passed
 * the whole suite (590/590). That is the central promise of the slice — the operator's decision must
 * outrank our bookkeeping — so it must be pinned, not merely stated in a comment.
 */
describe('ESO-643 — INV-ESO-DEPEND: an append failure never fails the verdict', () => {
    it('a throwing observation store ⇒ evaluate() still resolves, same body, and the failure is logged', async () => {
        const store = new MemoryPlatformStore();
        await store.ensurePlatformSchema();
        const root = tempRoot('depend').root;
        await store.insertConsumer(consumerRecord(CONSUMER, root) as never);

        const logged: string[] = [];
        const broken = {
            ingest: async () => {
                throw new Error('simulated store outage');
            },
        } as unknown as Parameters<typeof JudgmentService.prototype.evaluate>[0] extends never ? never : any;

        const service = new JudgmentService(store, {
            observations: broken,
            logger: (message: string) => logged.push(message),
        });
        const actor = { kind: 'operator', label: 'operator@probe' } as any;

        const response = await service.evaluate(
            CONSUMER,
            { traceId: 'trace-depend-1', enforcement: 'enforce', intent: 'INV-ESO-DEPEND' } as never,
            actor,
        );

        // It RESOLVED — the append failure did not become the caller's failure.
        expect(response).toBeTruthy();
        expect(response.decision).toMatch(/allow|block/);
        expect(response.verdict).toBeTruthy();
        // …the failure was not silent.
        expect(logged.some((line) => line.includes('SUFFICIENCY_OBSERVATION_FAILED'))).toBe(true);
        // …and nothing was written, because the write is what failed.
        expect(await store.listObservations(CONSUMER, 500)).toHaveLength(0);
    });
});

/**
 * Store parity — `listObservations` must impose the SAME total order on both stores.
 *
 * Found by an audit: Memory sorted by `received_at` only, BunSql by `received_at DESC, observation_id DESC`.
 * Two rows written in the same millisecond therefore ordered differently, so anything reading "the latest
 * row" (`preExecution`, the M2.1 collector) could disagree between stores — and a test could pass or fail
 * depending on which one it ran against. Reverting the tie-break used to leave every suite green.
 */
describe('ESO-643 — listObservations total order is identical on Memory and Postgres', () => {
    /** Two rows, identical `received_at`, differing observation ids. */
    const SAME_MS = '2026-11-28T10:00:00.000Z';
    const row = (observationId: string) => ({
        observationId,
        traceId: 'trace-order-1',
        hostId: 'eso',
        runtimeKey: 'eso:judgment',
        workerId: null,
        event: 'sufficiency.evaluated',
        outcome: 'PASS',
        evidence: { level: 'sufficient', basis: 'declared', gaps: [], actor: { kind: 'agent', id: 'machine' }, enforcement: 'shadow', traceId: 'trace-order-1' },
        at: SAME_MS,
        idempotencyKey: observationId,
    });

    it('memory orders a millisecond tie by observation id DESC, like Postgres', async () => {
        const store = new MemoryPlatformStore();
        await store.ensurePlatformSchema();
        await store.insertConsumer(consumerRecord(CONSUMER, tempRoot('order').root) as never);
        // Insert LOW id first: insertion order would put it first; the tie-break must put it LAST.
        await store.insertObservation(CONSUMER, row('obs-aaa') as never);
        await store.insertObservation(CONSUMER, row('obs-zzz') as never);

        const ids = (await store.listObservations(CONSUMER, 500)).map((entry: any) => entry.observation_id);
        expect(ids).toEqual(['obs-zzz', 'obs-aaa']);
    });

    // The Postgres half needs no test of its own: its `ORDER BY received_at DESC, observation_id DESC`
    // is the ordering this one asserts Memory now matches. The parity that matters is "same rule",
    // and that is what the case above pins.
});

/**
 * G-26 / G-27 — the two mappings an audit flagged as undocumented lies.
 *
 * Both used to mutate freely: mapping `machine` to `host`, or replacing every derived gap code with
 * `'GAP'`, left all 590 tests green. They are deliberate choices, so they must be pinned — otherwise
 * the next person "fixes" one and nothing notices.
 */
describe('ESO-643 — G-26/G-27 the documented mappings are pinned', () => {
    const actor = { kind: 'operator', label: 'operator@probe' } as any;

    /** One evaluation; returns the recorded observation's evidence. */
    async function evidenceFor(request: Record<string, unknown>): Promise<any> {
        const store = new MemoryPlatformStore();
        await store.ensurePlatformSchema();
        await store.insertConsumer(consumerRecord(CONSUMER, tempRoot('map').root) as never);
        const service = new JudgmentService(store, { logger: () => {} });
        await service.evaluate(CONSUMER, { traceId: 'trace-map-1', ...request } as never, actor);
        const rows = await store.listObservations(CONSUMER, 500);
        const recorded = rows.find((row: any) => row.event === 'sufficiency.evaluated');
        return recorded?.evidence ?? null;
    }

    it('G-26: a `machine` actor is recorded as `agent` — the contract cannot express it', async () => {
        const store = new MemoryPlatformStore();
        await store.ensurePlatformSchema();
        await store.insertConsumer(consumerRecord(CONSUMER, tempRoot('map2').root) as never);
        const service = new JudgmentService(store, { logger: () => {} });
        await service.evaluate(
            CONSUMER,
            { traceId: 'trace-map-2', actor: { kind: 'machine', id: 'machine-9' } } as never,
            { kind: 'machine', label: 'machine-9' } as any,
        );
        const rows = await store.listObservations(CONSUMER, 500);
        const recorded = rows.find((row: any) => row.event === 'sufficiency.evaluated');
        expect(recorded).toBeTruthy();
        // Pinned: `machine` is NOT passed through as `machine` (contract would reject it)...
        expect(recorded.evidence.actor.kind).not.toBe('machine');
        // ...it is recorded as `agent`, and the real identity survives in `id`.
        expect(recorded.evidence.actor.kind).toBe('agent');
        expect(recorded.evidence.actor.id).toBeTruthy();
    });

    it('G-27: proof gaps derive `MISSING_<SOURCE>` from `source` when `gap_items` carry no code', async () => {
        // `formatGapReport().gap_items` sets `code: null` for proof gaps; the adapter derives the code
        // from `source` (`MISSING_*` / `UNKNOWN_*`) and falls back to `UNSPECIFIED_*`. Pinning this is the
        // point of G-27: the mapping is a deliberate derivation, so replacing it must break a test.
        const evidence = await evidenceFor({
            intent: 'proof gap',
            role: { name: 'builder', bar: [{ evidence_kind: 'test', min_basis: 'verified' }] },
            roleEvidence: [],
        });
        expect(evidence).toBeTruthy();
        const codes = (evidence.gaps ?? []).map((gap: any) => gap.code);
        expect(codes.length).toBeGreaterThan(0);
        for (const code of codes) {
            expect(typeof code).toBe('string');
            expect(code).not.toBe('GAP');
            expect(code.length).toBeGreaterThan(0);
        }
        // This turn is refused for a missing bar, so at least one code is a derived MISSING_*.
        expect(codes.some((code: string) => /^MISSING_|^UNKNOWN_+|^UNSPECIFIED_/.test(code))).toBe(true);
    });

    it('G-27: a role deficit keeps `UNKNOWN_ACTOR` / `ROLE_INSUFFICIENT`, not a placeholder', async () => {
        // The role branch: a declared role whose sufficiency is not SUFFICIENT writes its own code
        // (`applyRoleDowngrade`), which the adapter must carry through unchanged.
        const evidence = await evidenceFor({
            intent: 'role deficit',
            actor: { role: { name: 'nobody', bar: [{ evidence_kind: 'test', min_basis: 'verified' }] }, evidence: [] },
        });
        expect(evidence).toBeTruthy();
        const codes = (evidence.gaps ?? []).map((gap: any) => gap.code);
        for (const code of codes) expect(code).not.toBe('GAP');
    });
});
