import type { CollectorRecord } from '../evidence-collector/evidence-collector.logic.js';
import { PlatformError } from '../../platform/registry/errors.js';
import { assertConsumerId, type PlatformStore } from '../../platform/registry/store.js';
import type {
    TurnVerdict,
    TurnVerdictGap,
    TurnVerdictLevel,
    TurnVerdictRuleRef,
} from '../../platform/registry/types.js';
import {
    CONTRACT_EVENT_KINDS,
    SUFFICIENCY_LEVELS,
    type ContractEventKind,
} from '../observations/event-contract.js';
import {
    HYBRID_VERDICT_GAPS,
    hybridize,
    isRecord as isCollectorRecord,
    type HybridDecidedBy,
    type HybridOutcome,
} from './hybrid-verdict.logic.js';

/**
 * The observation kind S3 (ESO-643) appends once per judged turn. Resolved through the contract's
 * own kind list, so this module can never silently keep reading a kind the contract dropped.
 */
const SUFFICIENCY_KIND: ContractEventKind | null =
    (CONTRACT_EVENT_KINDS as ReadonlyArray<string>).includes('sufficiency.evaluated')
        ? ('sufficiency.evaluated' as ContractEventKind)
        : null;

/**
 * P2 — verdict & sufficiency core.
 *
 * ESO does not trust the host's claim: it reads the observations of one trace and adjudicates the
 * claim against the evidence contract (P1). The result is append-only (`platform.turn_verdict`) and
 * names every gap as `{code, what, consequence}` — ESO never invents a reason the trace cannot
 * support.
 *
 * Rules (in priority order):
 *   - any `decision.recorded` with verdict `deny`  ⇒ `deny`
 *   - no `decision.recorded` at all                ⇒ `unknown` + gap `HOST_SILENT` + proof gaps
 *   - `decision.recorded.verdict === 'unknown'`    ⇒ `unknown` + proof gaps + host gaps (or `UNSPECIFIED_UNKNOWN`)
 *   - `decision.recorded.verdict === 'partial'`    ⇒ `partial` + proof gaps + host gaps (or `UNSPECIFIED_PARTIAL`)
 *   - otherwise (claim `allow`)                    ⇒ `allow` unless a proof is missing:
 *       evidence.packet missing ⇒ `partial` + `EVIDENCE_MISSING`
 *       actor missing           ⇒ `partial` + `ACTOR_MISSING`
 *       action.recorded missing ⇒ `partial` + `ACTION_MISSING`
 *
 * Score = max(0, 100 - 25 * gaps.length).
 */

export interface VerdictObservation {
    event?: unknown;
    evidence?: unknown;
    [key: string]: unknown;
}

export interface AdjudicationResult {
    level: TurnVerdictLevel;
    basis: string;
    actor: Record<string, unknown> | null;
    gaps: TurnVerdictGap[];
    score: number;
    ruleRefs: TurnVerdictRuleRef[];
}

/** The proof gaps ESO can name. Each carries the consequence for the reader, not just a code. */
export const VERDICT_GAPS: Readonly<Record<string, Readonly<TurnVerdictGap>>> = Object.freeze({
    HOST_SILENT: Object.freeze({
        code: 'HOST_SILENT',
        what: 'no decision.recorded observation in this trace',
        consequence: 'cannot prove why the turn proceeded',
    }),
    EVIDENCE_MISSING: Object.freeze({
        code: 'EVIDENCE_MISSING',
        what: 'no evidence.packet observation in this trace',
        consequence: 'the claim has no evidence packet to verify it against',
    }),
    EVIDENCE_UNVERIFIED: Object.freeze({
        code: 'EVIDENCE_UNVERIFIED',
        what: 'one or more claimed evidence packet items failed server-side verification',
        consequence: 'unverified or forged evidence cannot sustain an allow verdict',
    }),
    ACTOR_MISSING: Object.freeze({
        code: 'ACTOR_MISSING',
        what: 'no actor { kind, id } on any contract observation',
        consequence: 'cannot attribute the turn to a role or identity',
    }),
    ACTION_MISSING: Object.freeze({
        code: 'ACTION_MISSING',
        what: 'no action.recorded observation carrying a tool',
        consequence: 'cannot confirm what the host actually did',
    }),
    UNSPECIFIED_PARTIAL: Object.freeze({
        code: 'UNSPECIFIED_PARTIAL',
        what: 'host claimed partial without naming what is missing (decision.recorded.verdict)',
        consequence: 'partial verdict has no actionable gap detail',
    }),
    UNSPECIFIED_UNKNOWN: Object.freeze({
        code: 'UNSPECIFIED_UNKNOWN',
        what: 'host claimed unknown without naming why (decision.recorded.verdict)',
        consequence: 'unknown verdict cannot be resolved without gap detail',
    }),
    // M2.2 (ESO-641): the three gaps the HYBRID verdict can add, once the collector's observed
    // primitives are consulted beside the host's claim. They are defined in `hybrid-verdict.logic.ts`
    // and listed here so the verdict's gap vocabulary stays one list. The collector's own
    // `CLAIM_UNCHECKABLE` is a DISAGREEMENT code in a different vocabulary and is not reused.
    PRIMITIVES_REFUTE_DENY: HYBRID_VERDICT_GAPS.PRIMITIVES_REFUTE_DENY,
    EVIDENCE_CLAIMED_UNPROVEN: HYBRID_VERDICT_GAPS.EVIDENCE_CLAIMED_UNPROVEN,
    VERDICT_CLAIM_UNCHECKABLE: HYBRID_VERDICT_GAPS.VERDICT_CLAIM_UNCHECKABLE,
});

interface ObservationView {
    kind: string;
    evidence: Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    if (typeof value === 'string') {
        try {
            return asRecord(JSON.parse(value));
        } catch {
            return null;
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
}

function observationView(event: VerdictObservation): ObservationView {
    return {
        kind: typeof event?.event === 'string' ? event.event : '',
        evidence: asRecord(event?.evidence) ?? {},
    };
}

/** Actor is only accepted with a non-empty id; internal ESO verifier actors never attribute a host turn. */
function actorFrom(evidences: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> | null {
    for (const evidence of evidences) {
        const actor = asRecord(evidence.actor);
        if (actor && actor.kind !== 'eso' && typeof actor.id === 'string' && actor.id.trim()) return { ...actor };
    }
    return null;
}

/** References the host cited as its rule/basis; unknown fields are dropped, never invented. */
function ruleRefsFrom(evidences: ReadonlyArray<Record<string, unknown>>): TurnVerdictRuleRef[] {
    const refs: TurnVerdictRuleRef[] = [];
    const seen = new Set<string>();
    for (const evidence of evidences) {
        if (!Array.isArray(evidence.refs)) continue;
        for (const entry of evidence.refs) {
            const ref = asRecord(entry);
            if (!ref || typeof ref.kind !== 'string' || !ref.kind.trim()) continue;
            const mapped: TurnVerdictRuleRef = { kind: ref.kind };
            if (typeof ref.path === 'string' && ref.path.trim()) mapped.path = ref.path;
            if (typeof ref.line === 'number' && Number.isFinite(ref.line)) mapped.line = ref.line;
            const key = JSON.stringify(mapped);
            if (seen.has(key)) continue;
            seen.add(key);
            refs.push(mapped);
        }
    }
    return refs;
}

function basisFor(claim: string, evidence: Record<string, unknown>): string {
    const basis = typeof evidence.basis === 'string' && evidence.basis.trim()
        ? evidence.basis.trim()
        : 'no basis recorded by host';
    return `claim=${claim}: ${basis}`;
}

function scoreFor(gaps: ReadonlyArray<TurnVerdictGap>): number {
    return Math.max(0, 100 - 25 * gaps.length);
}

function gap(code: keyof typeof VERDICT_GAPS): TurnVerdictGap {
    return { ...VERDICT_GAPS[code] };
}

function hasToolAction(observations: ReadonlyArray<ObservationView>): boolean {
    return observations.some((item) => item.kind === 'action.recorded'
        && typeof item.evidence.tool === 'string'
        && item.evidence.tool.trim().length > 0);
}

function hasUnverifiedEvidence(observations: ReadonlyArray<ObservationView>): boolean {
    return observations.some((item) => {
        if (item.kind !== 'evidence.verified') return false;
        if (item.evidence.allVerified === false) return true;
        if (Array.isArray(item.evidence.sources)) {
            return item.evidence.sources.some((entry) => {
                const source = asRecord(entry);
                return source !== null && source.verified === false;
            });
        }
        return false;
    });
}

function proofGaps(
    observations: ReadonlyArray<ObservationView>,
    actor: Record<string, unknown> | null,
): TurnVerdictGap[] {
    const gaps: TurnVerdictGap[] = [];
    if (!observations.some((item) => item.kind === 'evidence.packet')) gaps.push(gap('EVIDENCE_MISSING'));
    if (hasUnverifiedEvidence(observations)) gaps.push(gap('EVIDENCE_UNVERIFIED'));
    if (!actor) gaps.push(gap('ACTOR_MISSING'));
    if (!hasToolAction(observations)) gaps.push(gap('ACTION_MISSING'));
    return gaps;
}

/** Explicit gaps supplied by the host on `decision.recorded`; malformed entries are dropped. */
function hostGapsFrom(evidence: Record<string, unknown>): TurnVerdictGap[] {
    if (!Array.isArray(evidence.gaps)) return [];
    const gaps: TurnVerdictGap[] = [];
    for (const entry of evidence.gaps) {
        const record = asRecord(entry);
        if (!record) continue;
        const code = typeof record.code === 'string' ? record.code.trim() : '';
        const what = typeof record.what === 'string' ? record.what.trim() : '';
        const consequence = typeof record.consequence === 'string' ? record.consequence.trim() : '';
        if (!code || !what || !consequence) continue;
        gaps.push({ code, what, consequence });
    }
    return gaps;
}

/**
 * Pure adjudication over the observations of one trace. Never reads the store, never throws for
 * missing data — a missing proof is a gap, not an error.
 */
export function adjudicate(consumerId: string, events: ReadonlyArray<VerdictObservation>): AdjudicationResult {
    void consumerId; // rules are global today; kept in the signature for per-consumer rule packs.
    const observations = (Array.isArray(events) ? events : []).map(observationView);
    const decisionEvidences = observations
        .filter((item) => item.kind === 'decision.recorded')
        .map((item) => item.evidence);
    const allEvidences = observations.map((item) => item.evidence);
    const actor = actorFrom(decisionEvidences) ?? actorFrom(allEvidences);
    const ruleRefs = ruleRefsFrom(decisionEvidences);

    const denied = decisionEvidences.find((evidence) => evidence.verdict === 'deny');
    if (denied) {
        return {
            level: 'deny',
            basis: basisFor('deny', denied),
            actor,
            gaps: [],
            score: scoreFor([]),
            ruleRefs,
        };
    }

    if (decisionEvidences.length === 0) {
        const gaps = [gap('HOST_SILENT'), ...proofGaps(observations, actor)];
        return {
            level: 'unknown',
            basis: 'claim=none: no decision.recorded observation in this trace',
            actor,
            gaps,
            score: scoreFor(gaps),
            ruleRefs: [],
        };
    }

    const unknownClaim = decisionEvidences.find((evidence) => evidence.verdict === 'unknown');
    if (unknownClaim) {
        const hostGaps = hostGapsFrom(unknownClaim);
        const gaps = [
            ...proofGaps(observations, actor),
            ...(hostGaps.length > 0 ? hostGaps : [gap('UNSPECIFIED_UNKNOWN')]),
        ];
        return {
            level: 'unknown',
            basis: basisFor('unknown', unknownClaim),
            actor,
            gaps,
            score: scoreFor(gaps),
            ruleRefs,
        };
    }

    const partialClaim = decisionEvidences.find((evidence) => evidence.verdict === 'partial');
    if (partialClaim) {
        const hostGaps = hostGapsFrom(partialClaim);
        const gaps = [
            ...proofGaps(observations, actor),
            ...(hostGaps.length > 0 ? hostGaps : [gap('UNSPECIFIED_PARTIAL')]),
        ];
        return {
            level: 'partial',
            basis: basisFor('partial', partialClaim),
            actor,
            gaps,
            score: scoreFor(gaps),
            ruleRefs,
        };
    }

    // Claim is allow: ESO only sustains it when the three proofs are present.
    const claim = decisionEvidences[decisionEvidences.length - 1];
    const gaps = proofGaps(observations, actor);
    return {
        level: gaps.length === 0 ? 'allow' : 'partial',
        basis: basisFor('allow', claim),
        actor,
        gaps,
        score: scoreFor(gaps),
        ruleRefs,
    };
}

/**
 * M2.3 (ESO-643) AC-4 — the pre-execution judgement, read off the observations the verdict already
 * holds. S3 appends one `sufficiency.evaluated` observation per judged turn; this turns the LATEST
 * of them into the verdict's `preExecution`.
 *
 * Never throws and never invents: a row whose evidence does not carry a usable `level`/`basis` is
 * SKIPPED (the previous valid judgement, if any, still stands), and gap entries are dropped one by
 * one, so malformed bookkeeping can only make the field smaller — never the request fail. The level
 * vocabulary is resolved from the contract module rather than restated here, so a level the contract
 * stops accepting stops being exposed too.
 */
export function preExecutionFrom(observations: ReadonlyArray<VerdictObservation>, forTrace?: string): TurnVerdict['preExecution'] | null {
    const levels = SUFFICIENCY_LEVELS as ReadonlyArray<string>;
    for (const observation of observations) {
        if (!observation || typeof observation !== 'object') continue;
        if (observation.event !== SUFFICIENCY_KIND) continue;
        const evidence = asRecord(observation.evidence);
        if (!evidence) continue;
        // The judgement must be about THIS turn: S3 stamps `traceId` on every evaluation, and a row
        // that names another turn is not evidence of what happened before this one began.
        const stamped = typeof evidence.traceId === 'string' ? evidence.traceId.trim() : '';
        if (!stamped) continue;
        // …and it must name THIS turn. Without this the reader adopted any sufficiency row that happened
        // to be newest in the window — a judgement about a different trace would be reported as this
        // turn's pre-execution decision (found by verify, ESO-643).
        if (forTrace !== undefined && stamped !== forTrace.trim()) continue;
        const level = typeof evidence.level === 'string' ? evidence.level.trim() : '';
        if (!level || !levels.includes(level)) continue;
        const basis = typeof evidence.basis === 'string' ? evidence.basis.trim() : '';
        if (!basis) continue;

        const observationRecord = observation as Record<string, unknown>;
        return {
            level,
            gaps: preExecutionGaps(evidence.gaps),
            basis,
            // `at` ONLY — never `received_at`. `received_at` is stamped by ingest, AFTER the host may
            // already have written, so substituting it would make "decided before the first write"
            // unprovable while still LOOKING like a timestamp. A row without `at` yields `null`, and a
            // null `evaluatedAt` is the honest answer: "a judgement exists, we do not know when".
            evaluatedAt: isoOrNull(observationRecord.at),
        };
    }
    return null;
}

/** `SufficiencyGap.what`/`consequence` are optional in the contract but required on a verdict gap. */
function preExecutionGaps(value: unknown): TurnVerdictGap[] {
    if (!Array.isArray(value)) return [];
    const gaps: TurnVerdictGap[] = [];
    for (const entry of value) {
        const record = asRecord(entry);
        if (!record) continue;
        const code = typeof record.code === 'string' ? record.code.trim() : '';
        if (!code) continue;
        gaps.push({
            code,
            what: typeof record.what === 'string' ? record.what.trim() : '',
            consequence: typeof record.consequence === 'string' ? record.consequence.trim() : '',
        });
    }
    return gaps;
}

/** The observation's own clock (`at`), normalised; `null` when the row carries no usable stamp. */
function isoOrNull(value: unknown): string | null {
    if (!(typeof value === 'string' || value instanceof Date)) return null;
    const parsed = value instanceof Date ? value : new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** Highest observation limit both stores accept (Memory and BunSql both cap at 500). */
export const TRACE_OBSERVATION_LIMIT = 500;

/**
 * M2.1 (ESO-640) S3: the computed row plus whether the observation window was clipped. `degraded`
 * is a REPORT about the read, never a verdict field, so it is not persisted (INV-EVCO-22).
 */
export interface VerdictReport {
    verdict: TurnVerdict;
    /** True iff the store returned the whole window (INV-EVCO-21) — absent proofs may be unseen. */
    degraded: boolean;
    /** Rows the store returned for the window, counted BEFORE the trace filter. */
    rowsReturned: number;
    /**
     * The very rows this verdict was adjudicated from — the store's return, before the trace filter.
     * Exposed so an attach site can hand the shadow the window the verdict was COMPUTED from instead
     * of querying the store again, which would be a second, possibly different, window
     * (INV-EVCO-24). It is `[]` on the stored short-circuit: no window was read, nothing was
     * computed, so there is no window to shadow from.
     */
    rows: ReadonlyArray<VerdictObservation>;
}

/**
 * M2.2 (ESO-641) — what the verdict service needs from the evidence collector to hybridize, and
 * NOTHING more. Structural on purpose: the collector module never imports the verdict module, so
 * the dependency stays injectable (and absent) instead of a singleton.
 *
 * `collectTurn` is the one entry point; `derivedLevelOf` is handed over rather than imported so the
 * service reads the collector's DECLARED mapping instead of growing a second copy of it.
 */
export interface HybridCollector {
    collectTurn(
        consumerId: string,
        traceId: string,
        opts: { observations: unknown[]; limit: number },
    ): Promise<{ record: CollectorRecord; result?: unknown }>;
}

/**
 * How the hybrid is wired. Absent (the default) ⇒ the verdict service never imports, reads or calls
 * the collector, and every rule below is EXACTLY today's (INV-HY-7).
 */
export interface VerdictOptions {
    /** The injected collector. `null`/`undefined` ⇒ the hybrid is OFF. */
    collector?: HybridCollector | null;
    /**
     * Reports a collector failure. The hybrid NEVER rethrows one: a failed collection is a missing
     * observation, and the claim verdict is persisted unchanged (a failure may not become a demotion).
     */
    onHybridError?: (error: unknown) => void;
}

export interface VerdictStore {
    getConsumer(id: string): any;
    getTurnVerdict(consumerId: string, traceId: string): any;
    listObservations(consumerId: string, limit?: number): any;
    insertTurnVerdict(verdict: any): any;
}

export class VerdictService {
    private readonly collector: HybridCollector | null;
    private readonly onHybridError: (error: unknown) => void;

    constructor(private readonly store: VerdictStore, options: VerdictOptions = {}) {
        this.collector = options.collector ?? null;
        this.onHybridError = options.onHybridError ?? (() => {});
    }

    /**
     * Idempotent: the stored row wins. Otherwise compute from the trace observations, append once,
     * and return the row the store kept (a concurrent writer may have won the insert).
     */
    async ensureVerdict(consumerId: string, traceId: string): Promise<TurnVerdict> {
        const reported = await this.ensureVerdictWithReport(consumerId, traceId);
        return reported.verdict;
    }

    /**
     * The same verdict, plus the observation window it was read from. Computes and persists through
     * the single `compute` path `ensureVerdict` uses, so both return the identical row; nothing here
     * is written beyond `compute`'s own insert (INV-EVCO-20/22).
     */
    async ensureVerdictWithReport(consumerId: string, traceId: string): Promise<VerdictReport> {
        return this.compute(consumerId, traceId);
    }

    /** The one read + adjudicate + append path. Both public entry points go through it. */
    private async compute(consumerId: string, traceId: string): Promise<VerdictReport> {
        const id = assertConsumerId(consumerId);
        const trace = typeof traceId === 'string' ? traceId.trim() : '';
        if (!trace) throw new PlatformError('NOT_FOUND', 'Request not found: empty request id');

        const consumer = await this.store.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);

        const stored = await this.store.getTurnVerdict(id, trace);
        if (stored) return { verdict: stored, degraded: false, rowsReturned: 0, rows: [] };

        const rows = await this.store.listObservations(id, TRACE_OBSERVATION_LIMIT);
        // The window is returned on the report AS READ — the same objects the filter below cuts, so
        // the shadow reduces the identical rows this verdict was adjudicated from (INV-EVCO-24).
        const window: VerdictObservation[] = rows.map((row) => ({ ...row }));
        // INV-EVCO-21: the window is judged on the FULL return, BEFORE the trace filter cuts it.
        const rowsReturned = rows.length;
        const degraded = rowsReturned >= TRACE_OBSERVATION_LIMIT;
        const traceRows = rows.filter((row) => String(row?.trace_id ?? row?.traceId ?? '') === trace);
        if (traceRows.length === 0) throw new PlatformError('NOT_FOUND', `Request not found: ${trace}`);

        const result = adjudicate(id, traceRows.map((row) => ({ event: row?.event, evidence: row?.evidence })));

        // M2.3 (ESO-643) AC-4: the pre-execution judgement, read off the SAME rows, in the SAME
        // order the store returned them (newest-first, INV-EVCO-24 — never a second read). It is
        // DESCRIPTIVE: it is carried beside the verdict and never enters `adjudicate`.
        const preExecution = preExecutionFrom(traceRows, trace);

        // M2.2 (ESO-641): the claim verdict is already decided above; the hybrid only reads it, reads
        // the collector's primitives, and applies the pinned table. With no collector — the default —
        // `hybridize` is a pass-through that adds no key, and the insert below is byte-identical.
        const collected = await this.collectForHybrid(id, trace, window);
        // G-49 — operator ruling (option A only): the hybrid grades on the FULL record, and `degraded`
        // keeps its original meaning — the observation WINDOW was clipped (`rowsReturned >= limit`),
        // so absent primitives may be rows ESO never saw.
        //
        // Payload truncation is deliberately NOT folded in. It is a storage limit of this service, not
        // a fact about the turn: the host read the files, ESO hashed them, and ESO then shortened the
        // list to fit 64 KB. Folding it in fires INV-HY-5 and demotes a turn whose proof is complete —
        // punishing the agent for our infrastructure. The stored row still says it was cut
        // (`degraded.at`, `readsDropped`, `by: 'payload-budget'`) beside the complete counts, so an
        // auditor sees WHY the detail is shorter without the verdict pretending the proof is absent.
        const hybrid = hybridize(
            result,
            collected?.record ?? null,
            { degraded, consulted: collected?.record != null },
        );
        const decidedBy: HybridDecidedBy | null = hybrid.decidedBy ?? null;

        const verdict = await this.store.insertTurnVerdict({
            traceId: trace,
            consumerId: id,
            ...result,
            // The level is the hybrid's; the basis/actor/ruleRefs stay the claim's own — but when the
            // hybrid changed the outcome, the claim's `basis` alone would mislead a reader: a refuted
            // deny would still read `claim=deny: …` beside a gap saying the deny is unsupported (G-20).
            // Append the hybrid's reason rather than replacing the claim's, so both halves are visible.
            basis: hybrid.changed
                ? `${result.basis} | hybrid: ${hybrid.reason}`
                : result.basis,
            level: hybrid.level,
            gaps: hybrid.gaps,
            score: scoreFor(hybrid.gaps),
            // INV-HY-8: written ONLY when primitives were consulted. Absent is not `'claim'`.
            ...(decidedBy ? { decidedBy } : {}),
            // INV-ESO-OPT-ABSENT: written ONLY when this turn was judged. Same rule as `decidedBy`
            // above — no observation ⇒ no key, never `null`/`{}` — so an unjudged turn's row is
            // byte-identical to what it was before S4.
            ...(preExecution ? { preExecution } : {}),
            receiptId: null,
            computedAt: new Date().toISOString(),
        });
        return { verdict, degraded, rowsReturned, rows: window };
    }

    /**
     * Collect this turn's primitives from the SAME window the verdict was adjudicated from
     * (INV-EVCO-24 — no second `listObservations`), so the hybrid cannot be decided on a different
     * read than the claim. No collector ⇒ `null` and nothing is called.
     *
     * A failure is reported and swallowed: the record is `null`, `consulted` is `false`, and the
     * claim verdict is persisted unchanged. An error is never a demotion and never an upgrade.
     */
    private async collectForHybrid(
        consumerId: string,
        traceId: string,
        window: ReadonlyArray<VerdictObservation>,
    ): Promise<{ record: CollectorRecord } | null> {
        const collector = this.collector;
        if (!collector) return null;
        try {
            const collected = await collector.collectTurn(consumerId, traceId, {
                observations: window.map((row) => ({ ...row })),
                limit: TRACE_OBSERVATION_LIMIT,
            });
            const record = collected?.record;
            // F-1 (QC-2): the service and the policy must agree on what "consulted" means. A bare
            // `typeof record === 'object'` accepts an ARRAY and shape-valid non-records (e.g.
            // `{packet:{present:true}}`), which the policy's `isRecord` rejects — so a custom collector
            // could stamp `decidedBy` and move a level on something that is not a record. Reject those
            // here too; the shipped collector always returns a full record, so this only tightens a seam.
            return isCollectorRecord(record) ? { record } : null;
        } catch (error) {
            try {
                this.onHybridError(error);
            } catch {
                // The reporter is an observer; a throwing reporter must not fail the request.
            }
            return null;
        }
    }
}
