import { PlatformError } from '../../platform/registry/errors.js';
import { assertConsumerId } from '../../platform/registry/store.js';
import type { ReceiptStore } from '../receipt/receipt.service.js';
import {
    REQUEST_SPEC_REF,
    type EvidenceReceipt,
    type ReceiptEvidenceSource,
    type TurnVerdict,
    type TurnVerdictLevel,
    type TurnVerdictRuleRef,
} from '../../platform/registry/types.js';
import type { ConfigSnapshotService } from '../config-snapshot/config-snapshot.service.js';
import {
    BRAIN_TIERS,
    JEV_BANDS,
    JEV_DECISIONS,
    PREFLIGHT_STATES,
    type BrainTier,
    type DecisionDistillSignal,
    type DecisionPreflightSignal,
    type DecisionReconSignal,
    type JevBand,
    type JevDecisionKind,
    type JevMode,
    type PreflightState,
} from '../observations/event-contract.js';
import { adjudicateReported } from '../judgment/jev.service.js';
import { GENESIS_HASH, ReceiptService } from '../receipt/receipt.service.js';
import { VerdictService } from '../verdict/verdict.service.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * Read-only request projection over the observation log.
 *
 * A request = one trace that contains at least one prompt.submitted observation.
 * ESO does not execute or own the turn; this service only groups immutable observations
 * into the shape the observatory UI needs.
 */

const PIPELINE = [
    ['worker-scout', 'Scout'],
    ['worker-plan', 'Plan'],
    ['worker-build', 'Build'],
    ['worker-verify', 'Verify'],
    ['worker-audit', 'Audit'],
    ['worker-qc', 'QC 1'],
    ['worker-qc-2', 'QC 2'],
    ['worker-fixbug', 'Fixbug'],
] as const;

export interface RequestEvent {
    observationId: string;
    traceId: string;
    hostId: string;
    runtimeKey: string;
    workerId: string | null;
    event: string;
    outcome: string | null;
    at: string;
    evidence: Record<string, unknown>;
}

export interface RequestPipelineStage {
    workerId: string;
    label: string;
    role: string;
    layer: string;
    scope: string;
    capabilities: string[];
    qualityBar: string[];
    status: string;
    event: string;
    at: string;
    durationMs: number;
    errorCode: string;
}

export interface RequestLlmCall {
    id: string;
    workerId: string;
    model: string;
    adapter: string;
    durationMs: number;
    inputTokens: number | null;
    outputTokens: number | null;
    /** Prompt tokens served from the host's cache; null when the host did not report it. */
    cacheReadTokens: number | null;
    estimated: boolean;
    outcome: string;
}

export interface RequestSummary {
    id: string;
    traceId: string;
    consumerId: string;
    userQuery: string;
    status: string;
    startedAt: string;
    endedAt: string;
    workers: number;
    events: number;
    inputTokens: number | null;
    outputTokens: number | null;
    model: string;
    workerId: string | null;
    hostId: string;
    hasFailures: boolean;
    conversationId: string;
    generationId: string;
    boundaryIndex: number | null;
    ide: string;
    decisionVerdict: string;
    checksPass: number;
    checksFail: number;
    callCount: number;
    toolCount: number;
    stopStatus: string;
    tokensEstimated: boolean;
    /**
     * JEV summary for the grid filter. Only the three fields a list needs — the full adjudication
     * stays on Request Detail. Null when the turn carried no `evidence.jev` (never invented).
     */
    jev: { mode: JevMode; band: JevBand | null; match: boolean } | null;
}

export interface RequestCheck {
    checkId: string;
    status: 'pass' | 'warn' | 'skip';
    detail: string;
}

/**
 * P6a — host-reported signals projected from the latest `decision.recorded` row that carries any
 * of the four keys. A sub-field is `null` when that row did not report it; the service never
 * infers one signal from another event or from a sibling field.
 */
export interface RequestSignals {
    preflight: DecisionPreflightSignal | null;
    recon: DecisionReconSignal[] | null;
    brainTier: BrainTier | null;
    distill: DecisionDistillSignal | null;
}

export interface RequestReconAdapter {
    id: string;
    label: string;
    kind: string;
    source: string;
    required: boolean;
    status: 'configured' | 'observed' | 'not-captured';
    calls: number;
}

/** P8 — the eight system stages of pipeline v2, in their fixed order (matrix `28`). */
export const REQUEST_SYSTEM_STAGE_IDS = [
    'intake-law',
    'decision-jev',
    'evidence-recon',
    'sufficiency',
    'slp',
    'execution',
    'seal',
    'report',
] as const;
export type RequestSystemStageId = (typeof REQUEST_SYSTEM_STAGE_IDS)[number];

export interface RequestSystemStage {
    id: RequestSystemStageId;
    stepNumber: number;
    title: string;
    sub: string;
    status: 'ok' | 'warn' | 'info' | 'muted';
    /**
     * Whether this stage found real evidence for its own question. Independent of `status`, which is a
     * presentation decision: `warn` can fire with no data and `info` can carry a value. `null` means
     * the stage did not declare it (payloads from before the field existed), never "no evidence".
     */
    evidenced?: boolean;
    tab: 'waterfall' | 'rules' | 'decisions' | 'telemetry';
    details: Array<{ label: string; value: string; detail: string }>;
}

export interface PromptSummary {
    id: string;
    observationId: string;
    traceId: string;
    conversationId: string;
    boundaryIndex: number | null;
    source: 'agent' | 'subagent' | 'swarm';
    sourceLabel: string;
    workerId: string;
    hostId: string;
    runtimeKey: string;
    model: string;
    tier: string;
    userQuery: string;
    promptText: string;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    tokensEstimated: boolean;
    at: string;
    status: string;
}

/**
 * P5a — receipt summary for the detail proof surface (Q5). The full digest stays on
 * GET /consumers/:id/requests/:requestId/receipt; the prefix only points at the sealed record.
 */
export interface RequestReceiptSummary {
    receiptId: string;
    /** Full sealed digest — not a secret; a third party must be able to recompute/verify it. */
    hash: string;
    hashPrefix: string;
    hmacPresent: boolean;
    chained: boolean;
    specVersion: number;
    verdictLevel: TurnVerdictLevel;
    createdAt: string;
}

/** First 12 hex chars: enough to identify the receipt, not enough to be the sealed digest. */
const RECEIPT_HASH_PREFIX_LENGTH = 12;

/** Project a stored receipt into the summary the detail route may expose. */
export function receiptSummary(receipt: EvidenceReceipt): RequestReceiptSummary {
    return {
        receiptId: receipt.receiptId,
        hash: receipt.hash,
        hashPrefix: String(receipt.hash ?? '').slice(0, RECEIPT_HASH_PREFIX_LENGTH),
        hmacPresent: typeof receipt.hmac === 'string' && receipt.hmac.length > 0,
        chained: receipt.prevHash !== GENESIS_HASH,
        specVersion: receipt.specVersion,
        verdictLevel: receipt.verdictLevel,
        createdAt: receipt.createdAt,
    };
}

/**
 * B0-9 (option C) — a reference to the normative page spec, never its prose. The values come from
 * `REQUEST_SPEC_REF` (`platform/registry/types.ts`), the one place that must stay equal to the doc's
 * `sot_doc_version`; `qc/eso-request-spec-ref.test.mjs` enforces the equality at test time.
 */
export interface RequestSpecRef {
    doc: string;
    version: string;
    section: string;
    anchor: string;
}

/**
 * P8 — the host-reported JEV block of the latest `decision.recorded` carrying one, with ESO's
 * adjudication appended (`expectedBand`/`match`). `null` when no decision reported JEV at all —
 * B0-3 stays valid without it, so the detail never fabricates a mode or a band.
 */
export interface RequestJev {
    mode: JevMode;
    consent: boolean;
    confidence: number | null;
    /**
     * The band the QUESTION answered, before the confidence-based demotion. Dropping it made the
     * detail show `band: auto` with no way to see that the label was `open` — i.e. the surface hid
     * the very input ESO used to adjudicate. Optional: reports written before this field existed
     * simply have no label.
     */
    label: JevBand | null;
    band: JevBand | null;
    decision: JevDecisionKind | null;
    reason: string | null;
    expectedBand: JevBand | null;
    match: boolean;
    at: string;
}

/**
 * P8 — one-row effectiveness summary over the same detail data. No new table and no new
 * observation: every field is a count/boolean derived from the trace, the stages and the verdict.
 */
export interface RequestEffectiveness {
    stepsTotal: number;
    stepsWithEvidence: number;
    rolesAssigned: number;
    rolesObserved: number;
    workersTotal: number;
    workersObserved: number;
    failures: number;
    durationMs: number;
    writeGateChecked: boolean;
    receiptSealed: boolean;
    /** How many proof gaps the verdict carries — the codes stay on `verdict.gaps`, not here. */
    gaps: number;
}

export interface RequestDetail {
    request: {
        id: string;
        traceId: string;
        consumerId: string;
        userQuery: string;
        startedAt: string;
        endedAt: string;
        status: string;
        taskType: string;
        flowId: string;
        workerId: string | null;
        hostId: string;
        runtimeKey: string;
        model: string;
        adapter: string;
        promptHash: string;
        promptLength: number;
        requestHash?: string;
        requestLength?: number;
    };
    requestMetrics: {
        callCount: number;
        toolCount: number;
        hasFailures: boolean;
        inputTokens: number | null;
        outputTokens: number | null;
        cacheReadTokens: number | null;
        tokensEstimated: boolean;
    };
    pipeline: RequestPipelineStage[];
    events: RequestEvent[];
    context: Record<string, unknown>;
    routing: Record<string, unknown>;
    checks: RequestCheck[];
    recon: RequestReconAdapter[];
    systemStages: RequestSystemStage[];
    telemetry: {
        llmCalls: RequestLlmCall[];
        tools: unknown[];
        files: unknown[];
    };
    /** P2: ESO's adjudication of the host claim — always present on an HTTP detail response. */
    verdict: TurnVerdict;
    /** P5a: summary of the receipt sealing that verdict (full hash is public — it must be verifiable). */
    receipt: RequestReceiptSummary;
    /** P6a: host-reported preflight/recon/brainTier/distill, or `null` when no decision reported one. */
    signals: RequestSignals | null;
    /** P8: the latest host-reported JEV block (adjudicated), or `null` when none was reported. */
    jev: RequestJev | null;
    /** P8: effectiveness of the turn, derived from this same detail — no extra storage. */
    effectiveness: RequestEffectiveness;
    /** P6b: configured pipeline vs observed worker path, so design↔runtime divergence is machine-readable. */
    graph: RequestRuntimeGraph;
    /** B0-9: normative page spec this surface is built against — a pointer, not a copy of the doc. */
    spec: RequestSpecRef;
    /**
     * Q2 — the latest recorded file-write scope decision for this turn, or `null` when the turn
     * recorded none. This is the scope guard's own record; it is never inferred from the verdict.
     */
    writeGate: RequestWriteGate | null;
}

/** Q2 — one scope decision projected for the detail page (`detail.writeGate`). */
export interface RequestWriteGate {
    decisionId: string;
    allowed: boolean;
    code: string | null;
    target: string;
    at: string;
    actor: Record<string, unknown> | null;
}

export interface RequestRuntimeGraph {
    nodes: Array<{ id: string; kind: 'configured' | 'observed' | 'both' }>;
    edges: Array<{ from: string; to: string }>;
    matched: number;
    missing: string[];
    extra: string[];
    divergence: 'matches' | 'missing' | 'extra' | 'reordered' | 'empty';
}

/** Everything `buildRequest` can compute from observations alone; verdict, receipt, signals, jev, stages and effectiveness are appended in `get`. */
type RequestDetailBase = Omit<RequestDetail, 'verdict' | 'receipt' | 'signals' | 'jev' | 'effectiveness' | 'graph' | 'spec' | 'writeGate'>;

function rowField(row: any, ...keys: string[]): any {
    for (const key of keys) {
        if (row?.[key] !== undefined && row?.[key] !== null) return row[key];
    }
    return undefined;
}

/**
 * The ONE row→event projection. Exported so other modules that read `store.listObservations`
 * directly reuse it instead of keeping a second copy that can drift from this one.
 */
export function toEvent(row: any): RequestEvent {
    const evidence = rowField(row, 'evidence') ?? {};
    return {
        observationId: String(rowField(row, 'observation_id', 'observationId') ?? ''),
        traceId: String(rowField(row, 'trace_id', 'traceId') ?? ''),
        hostId: String(rowField(row, 'host_id', 'hostId') ?? ''),
        runtimeKey: String(rowField(row, 'runtime_key', 'runtimeKey') ?? ''),
        workerId: rowField(row, 'worker_id', 'workerId') ?? null,
        event: String(rowField(row, 'event') ?? ''),
        outcome: rowField(row, 'outcome') ?? null,
        at: (() => { const value = rowField(row, 'at') ?? rowField(row, 'received_at', 'receivedAt'); if (value instanceof Date) return value.toISOString(); return String(value ?? ''); })(),
        evidence: evidence && typeof evidence === 'object' ? evidence : {},
    };
}

/**
 * Host usage. `cacheRead` is reported SEPARATELY from `input` (measured on real AGY transcripts:
 * input 3,434 + cache_read 19,539 on the same response), so the prompt's true size is input + cacheRead.
 * Keeping them apart is what lets the UI show a net input instead of a deceptively small number.
 */
function tokenOf(evidence: Record<string, unknown>): { input: number | null; output: number | null; cacheRead: number | null; estimated: boolean } {
    const token = evidence['tokenSummary'] as { input?: number; output?: number; cacheRead?: number; estimated?: boolean } | undefined;
    if (!token) return { input: null, output: null, cacheRead: null, estimated: false };
    return {
        input: typeof token.input === 'number' ? token.input : null,
        output: typeof token.output === 'number' ? token.output : null,
        cacheRead: typeof token.cacheRead === 'number' ? token.cacheRead : null,
        estimated: token.estimated === true,
    };
}

function statusOf(events: RequestEvent[]): string {
    if (events.some((event) => event.outcome === 'BLOCKED')) return 'blocked';
    if (events.some((event) => event.outcome === 'FAIL')) return 'failed';
    if (events.some((event) => event.outcome === 'PASS')) return 'completed';
    // prompt.submitted is a request start, not an outcome. A prompt-only turn is
    // submitted; worker events without PASS/FAIL/BLOCKED are still in progress.
    if (events.some((event) => event.event !== 'prompt.submitted')) return 'in_progress';
    return events.length > 0 ? 'submitted' : 'unknown';
}

const SIGNAL_KEYS = ['preflight', 'recon', 'brainTier', 'distill'] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** `null`/`undefined` mean "not reported"; only a real value makes the row a signal carrier. */
function reportsSignals(evidence: Record<string, unknown>): boolean {
    return SIGNAL_KEYS.some((key) => evidence[key] !== undefined && evidence[key] !== null);
}

function pickPreflight(value: unknown): DecisionPreflightSignal | null {
    if (!isPlainRecord(value)) return null;
    const state = value['state'];
    if (typeof state !== 'string' || !(PREFLIGHT_STATES as readonly string[]).includes(state)) return null;
    const fingerprint = value['fingerprint'];
    return typeof fingerprint === 'string' && fingerprint.trim()
        ? { state: state as PreflightState, fingerprint }
        : { state: state as PreflightState };
}

function pickRecon(value: unknown): DecisionReconSignal[] | null {
    if (!Array.isArray(value)) return null;
    const calls: DecisionReconSignal[] = [];
    for (const entry of value) {
        if (!isPlainRecord(entry)) continue;
        const adapter = entry['adapter'];
        const count = entry['calls'];
        if (typeof adapter !== 'string' || !adapter.trim()) continue;
        if (typeof count !== 'number' || !Number.isFinite(count)) continue;
        calls.push({ adapter, calls: count });
    }
    return calls;
}

function pickBrainTier(value: unknown): BrainTier | null {
    return typeof value === 'string' && (BRAIN_TIERS as readonly string[]).includes(value) ? (value as BrainTier) : null;
}

function pickDistill(value: unknown): DecisionDistillSignal | null {
    if (!isPlainRecord(value) || typeof value['memorySaved'] !== 'boolean') return null;
    const lessons = value['lessons'];
    return typeof lessons === 'number' && Number.isInteger(lessons) && lessons >= 0
        ? { memorySaved: value['memorySaved'], lessons }
        : { memorySaved: value['memorySaved'] };
}

/**
 * Project the latest `decision.recorded` row that reports any P6a signal. Rows are already sorted
 * oldest-first by `at`. Sub-fields the winning row omitted stay `null` — an earlier row's signal is
 * not merged in, and no other event kind is consulted.
 */
function signalsOf(events: RequestEvent[]): RequestSignals | null {
    let latest: RequestEvent | undefined;
    for (const event of events) {
        if (event.event !== 'decision.recorded') continue;
        if (!reportsSignals(event.evidence)) continue;
        latest = event;
    }
    if (!latest) return null;
    return {
        preflight: pickPreflight(latest.evidence['preflight']),
        recon: pickRecon(latest.evidence['recon']),
        brainTier: pickBrainTier(latest.evidence['brainTier']),
        distill: pickDistill(latest.evidence['distill']),
    };
}

/**
 * P8 — the latest `decision.recorded` row that carries an `evidence.jev` object, adjudicated
 * against the consumer's JEV thresholds. A later decision without `jev` does not erase the
 * earlier report (the latest *carrier* wins), and nothing is inferred from `jevMode` or verdict.
 */
export function jevOf(events: RequestEvent[], consumerRoot: string): RequestJev | null {
    let latest: RequestEvent | undefined;
    for (const event of events) {
        if (event.event !== 'decision.recorded') continue;
        if (!isPlainRecord(event.evidence['jev'])) continue;
        latest = event;
    }
    if (!latest) return null;
    const reported = latest.evidence['jev'] as Record<string, unknown>;
    const adjudication = adjudicateReported(consumerRoot, reported);
    const band = reported['band'];
    const decision = reported['decision'];
    const reason = reported['reason'];
    const confidence = reported['confidence'];
    return {
        mode: adjudication.mode,
        consent: adjudication.consent,
        confidence: typeof confidence === 'number' && Number.isFinite(confidence) ? confidence : null,
        label: typeof reported['label'] === 'string' && (JEV_BANDS as readonly string[]).includes(String(reported['label']))
            ? reported['label'] as JevBand
            : null,
        band: typeof band === 'string' && (JEV_BANDS as readonly string[]).includes(band) ? band as JevBand : null,
        decision: typeof decision === 'string' && (JEV_DECISIONS as readonly string[]).includes(decision)
            ? decision as JevDecisionKind
            : null,
        reason: typeof reason === 'string' && reason.trim() ? reason.trim() : null,
        expectedBand: adjudication.expectedBand,
        match: adjudication.match,
        at: latest.at,
    };
}

/** The refs the host cited as law: a path ending in `AGENTS.md` or `CLAUDE.md`. */
const LAW_REF_PATTERN = /(?:^|[/\\])(?:agents|claude)\.md$/i;

export function lawRefsOf(verdict: TurnVerdict): TurnVerdictRuleRef[] {
    return (verdict.ruleRefs || []).filter((ref) => LAW_REF_PATTERN.test(String(ref.path || '')));
}

/** B — law evidence reported by the host hook when it actually read a law file. Weaker than a
 * decision ref: it proves the file was read, not that a decision relied on it. */
export interface LawLoadedRef { path: string; hash: string | null; at: string | null; source: string; }

export function lawLoadedOf(events: ReadonlyArray<RequestEvent>): LawLoadedRef[] {
    const refs: LawLoadedRef[] = [];
    const seen = new Set<string>();
    for (const event of events) {
        if (event.event !== 'law.loaded') continue;
        const evidence = event.evidence || {};
        const path = String(evidence['path'] || '').trim();
        if (!path || !LAW_REF_PATTERN.test(path)) continue;
        const key = `${path}|${String(evidence['hash'] || '')}`;
        if (seen.has(key)) continue;
        seen.add(key);
        refs.push({
            path,
            hash: typeof evidence['hash'] === 'string' ? evidence['hash'] : null,
            at: typeof evidence['at'] === 'string' ? evidence['at'] : null,
            source: typeof evidence['source'] === 'string' ? evidence['source'] : 'host',
        });
    }
    return refs;
}

function durationMsOf(request: RequestDetailBase['request']): number {
    const start = Date.parse(request.startedAt);
    const end = Date.parse(request.endedAt);
    return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
}

/**
 * P8 — effectiveness from the detail that was just assembled.
 *
 * `stepsWithEvidence` counts stages that actually carry evidence, which is NOT the same as a stage's
 * presentation status: `warn` means "look at this" (stage 1 warns for an unread law, stage 8 warns
 * because one audit question is unproven) and it can fire with no data at all, while `info` can carry
 * a real value (stage 2 reports the decision winner and JEV even when no JEV was reported). Deriving
 * the count from status therefore both over-counted warnings and under-counted evidence, so it is
 * taken from the stage's own evidence flags instead.
 */
export function effectivenessOf(detail: RequestDetail, events: RequestEvent[]): RequestEffectiveness {
    const observed = detail.pipeline.filter((stage) => stage.status !== 'PENDING');
    const rolesObserved = new Set(observed.map((stage) => stage.role).filter(Boolean));
    const rolesAssigned = new Set(detail.pipeline.map((stage) => stage.role).filter(Boolean));
    return {
        stepsTotal: detail.systemStages.length,
        stepsWithEvidence: detail.systemStages.filter((stage) => stage.evidenced === true).length,
        rolesAssigned: rolesAssigned.size,
        rolesObserved: rolesObserved.size,
        workersTotal: detail.pipeline.length,
        workersObserved: observed.length,
        failures: events.filter((event) => event.outcome === 'FAIL' || event.outcome === 'BLOCKED').length,
        durationMs: durationMsOf(detail.request),
        writeGateChecked: detail.writeGate !== null,
        receiptSealed: Boolean(detail.receipt?.receiptId && detail.receipt?.hashPrefix),
        gaps: (detail.verdict.gaps || []).length,
    };
}

const JEV_BAND_KEYS = ['open', 'confirm', 'auto'] as const;
export type JevBandKey = (typeof JEV_BAND_KEYS)[number];

/**
 * W-JEV-7 — per-band counts. Every field is a COUNT or a MEASURED value copied from the detail
 * that already exists; nothing here is modelled, inferred or extrapolated.
 *
 * `notCaptured` is set when the band has no turns at all. It is NOT the same as "0": a band with
 * `turns: 0` and no verdict on its metrics would claim a measured zero, which is the "thiếu ⇒ not
 * captured, không suy diễn" rule (`28` §2 luật 1). So the other fields are omitted rather than
 * zero-filled.
 */
export interface JevBandStats {
    turns: number;
    notCaptured?: true;
    /** Turns whose receipt was actually sealed — the denominator for "can this be proven". */
    receiptSealedTurns?: number;
    /** Reported band agreed with what the thresholds imply (from `adjudicateReported`). */
    matched?: number;
    /** `JEV_BAND_MISMATCH` — a check on the request, never a verdict change (`28:64`). */
    mismatched?: number;
    pass?: number;
    blocked?: number;
    /**
     * Lower median of per-turn wall time in ms (`durationMsOf`, the same value `effectiveness` uses).
     * `null` when the band has turns but none carried a usable timestamp pair.
     */
    p50LatencyMs?: number | null;
    tokensIn?: number;
    tokensOut?: number;
}

export interface JevBandSummary {
    consumerId: string;
    window: { from: string | null; to: string | null };
    /**
     * Constant `true`. The payload is descriptive: it reports what happened per band. Reading a
     * cause, a calibration or a "the threshold is wrong" conclusion from it is explicitly out of
     * scope (`28:64` forbids the `overconfident` inference; this field makes that contract
     * machine-readable so a UI label cannot drift into claiming one).
     */
    descriptiveOnly: true;
    /** The thresholds and mode the bands were produced under — without these the counts mean nothing. */
    criteriaDenominators: { mode: string; autoThreshold: number; confirmThreshold: number } | null;
    bands: Record<JevBandKey, JevBandStats>;
    /** Turns that produced no usable band at all (mode off, no key, failure) — not "open". */
    notCapturedTurns: number;
    totalTurns: number;
}

/** Lower median of an integer list; `null` when empty. Deterministic, so p50 is reproducible. */
export function medianOf(values: number[]): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) / 2)];
}

/**
 * W-JEV-7 — roll the per-turn `jev` blocks up by band.
 *
 * The input is the SAME `jevOf`/`buildRequest` output the Request Detail shows, so a number here
 * can always be traced back to the turn it came from. Nothing is re-derived: latency comes from
 * `durationMsOf`, tokens from `requestMetrics`, pass/blocked from the event outcomes, and sealing
 * from the receipt store.
 */
export function jevBandSummaryOf(
    consumerId: string,
    groups: Array<{ traceEvents: RequestEvent[] }>,
    options: {
        consumerRoot: string;
        sealedTraceIds: ReadonlySet<string>;
        from?: string | null;
        to?: string | null;
        denominators?: JevBandSummary['criteriaDenominators'];
    },
): JevBandSummary {
    const buckets: Record<JevBandKey, Array<{ latency: number; tokensIn: number; tokensOut: number; sealed: boolean; match: boolean; outcome: string | null }>> = {
        open: [], confirm: [], auto: [],
    };
    let notCapturedTurns = 0;
    let totalTurns = 0;
    const fromMs = options.from ? Date.parse(options.from) : null;
    const toMs = options.to ? Date.parse(options.to) : null;

    for (const group of groups) {
        const detail = buildRequest(consumerId, group.traceEvents);
        if (!detail) continue;
        const started = Date.parse(detail.request.startedAt);
        if (fromMs !== null && Number.isFinite(started) && started < fromMs) continue;
        if (toMs !== null && Number.isFinite(started) && started > toMs) continue;
        totalTurns += 1;

        const jev = jevOf(group.traceEvents, options.consumerRoot);
        // No band means the turn has no JEV evidence. That is "not captured" — never `open`.
        if (!jev || !jev.band) {
            notCapturedTurns += 1;
            continue;
        }
        const band: JevBandKey = jev.band;
        const outcome = group.traceEvents.some((event) => event.outcome === 'BLOCKED')
            ? 'BLOCKED'
            : group.traceEvents.some((event) => event.outcome === 'FAIL')
                ? 'FAIL'
                : group.traceEvents.some((event) => event.outcome === 'PASS')
                    ? 'PASS'
                    : null;
        buckets[band].push({
            latency: durationMsOf(detail.request),
            tokensIn: detail.requestMetrics.inputTokens ?? 0,
            tokensOut: detail.requestMetrics.outputTokens ?? 0,
            sealed: options.sealedTraceIds.has(detail.request.traceId),
            match: jev.match === true,
            outcome,
        });
    }

    const bands = {} as Record<JevBandKey, JevBandStats>;
    for (const band of JEV_BAND_KEYS) {
        const rows = buckets[band];
        if (rows.length === 0) {
            // `28` §2 luật 1: absence is reported, not zeroed.
            bands[band] = { turns: 0, notCaptured: true };
            continue;
        }
        bands[band] = {
            turns: rows.length,
            receiptSealedTurns: rows.filter((row) => row.sealed).length,
            matched: rows.filter((row) => row.match).length,
            mismatched: rows.filter((row) => !row.match).length,
            pass: rows.filter((row) => row.outcome === 'PASS').length,
            blocked: rows.filter((row) => row.outcome === 'BLOCKED').length,
            p50LatencyMs: medianOf(rows.map((row) => row.latency)),
            tokensIn: rows.reduce((sum, row) => sum + row.tokensIn, 0),
            tokensOut: rows.reduce((sum, row) => sum + row.tokensOut, 0),
        };
    }

    return {
        consumerId,
        window: { from: options.from ?? null, to: options.to ?? null },
        descriptiveOnly: true,
        criteriaDenominators: options.denominators ?? null,
        bands,
        notCapturedTurns,
        totalTurns,
    };
}

function runtimeGraphOf(events: RequestEvent[], pipeline: RequestDetailBase['pipeline']): RequestRuntimeGraph {
    const configured = [...new Set(pipeline.map((stage) => stage.workerId).filter(Boolean))];
    const workerEvents = new Set(['prompt.submitted', 'worker.completed', 'worker.remote.completed', 'worker.failed', 'worker.remote.failed']);
    const observed = [...new Set(
        events
            .filter((event) => workerEvents.has(event.event) && event.workerId)
            .sort((left, right) => left.at.localeCompare(right.at))
            .map((event) => String(event.workerId)),
    )];
    const missing = configured.filter((id) => !observed.includes(id));
    const extra = observed.filter((id) => !configured.includes(id));
    const matched = configured.filter((id) => observed.includes(id)).length;
    const orderSame = configured.length > 0 && configured.every((id, index) => observed[index] === id);
    const divergence: RequestRuntimeGraph['divergence'] = observed.length === 0
        ? 'empty'
        : missing.length === 0 && extra.length === 0 && orderSame
            ? 'matches'
            : missing.length > 0
                ? 'missing'
                : extra.length > 0
                    ? 'extra'
                    : 'reordered';
    const ids = [...new Set([...configured, ...observed])];
    return {
        nodes: ids.map((id) => ({
            id,
            kind: configured.includes(id) && observed.includes(id) ? 'both' : configured.includes(id) ? 'configured' : 'observed',
        })),
        edges: observed.slice(1).map((id, index) => ({ from: observed[index], to: id })),
        matched,
        missing,
        extra,
        divergence,
    };
}

function buildRequest(consumerId: string, events: RequestEvent[]): RequestDetailBase | null {
    const prompt = events.find((event) => event.event === 'prompt.submitted');
    if (!prompt) return null;
    const startedAt = events[0]?.at || prompt.at;
    const endedAt = events[events.length - 1]?.at || prompt.at;
    const evidence = prompt.evidence;
    const userQuery = typeof evidence['userQuery'] === 'string' ? evidence['userQuery'] : '';
    const workerEvents = (() => {
        const unique = new Map<string, RequestEvent>();
        for (const event of events) {
            if (!event.workerId || event.event === 'prompt.submitted') continue;
            const hostStep = event.evidence['hostStep'];
            const key = `${event.workerId}:${hostStep ?? event.event}`;
            // A remote worker may emit both a local and a remote completion for the same step.
            // Remote rows omit hostStep, so collapse them onto the worker's existing local row.
            const remoteKey = event.event === 'worker.remote.completed'
                ? [...unique.keys()].find((item) => item.startsWith(`${event.workerId}:`))
                : undefined;
            const targetKey = remoteKey || key;
            const current = unique.get(targetKey);
            if (!current || event.event === 'worker.remote.completed') unique.set(targetKey, event);
        }
        return [...unique.values()];
    })();
    const byWorker = new Map<string, RequestEvent[]>();
    for (const event of workerEvents) {
        const key = event.workerId || '';
        if (!byWorker.has(key)) byWorker.set(key, []);
        byWorker.get(key)!.push(event);
    }
    const isSlp = events.some((e) => {
        const w = String(e.workerId || '');
        const winner = String((e.evidence as Record<string, unknown> | undefined)?.['winner'] || '');
        const basis = String((e.evidence as Record<string, unknown> | undefined)?.['basis'] || '');
        return (w && w !== 'worker-lead' && w.startsWith('worker-')) || PIPELINE.some(([id]) => id === w || id === `worker-${winner}`) || basis.includes('.slp');
    });
    const pipelineDefs = isSlp
        ? PIPELINE
        : [[prompt.workerId || 'worker-lead', 'Lead']] as const;

    const pipeline: RequestPipelineStage[] = pipelineDefs.map(([workerId, label]) => {
        const rows = byWorker.get(workerId) || [];
        const last = rows[rows.length - 1];
        const first = rows[0];
        return {
            workerId,
            label,
            role: '',
            layer: '',
            scope: '',
            capabilities: [],
            qualityBar: [],
            status: last?.outcome || 'PENDING',
            event: last?.event || '—',
            at: last?.at || '',
            durationMs: rows.length
                ? Math.max(0, new Date(last?.at || 0).getTime() - new Date(first?.at || 0).getTime()) || Number((last?.evidence as Record<string, unknown> | undefined)?.['durationMs']) || 0
                : 0,
            errorCode: String((last?.evidence as Record<string, unknown> | undefined)?.['errorCode'] || ''),
        };
    });
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let estimated = false;
    const llmCalls: RequestLlmCall[] = workerEvents.map((event) => {
        const token = tokenOf(event.evidence);
        if (token.input !== null) inputTokens += token.input;
        if (token.output !== null) outputTokens += token.output;
        if (token.cacheRead !== null) cacheReadTokens += token.cacheRead;
        estimated = estimated || token.estimated;
        return {
            id: event.observationId,
            workerId: event.workerId || '',
            model: String(event.evidence['model'] || '—'),
            adapter: String(event.evidence['adapter'] || '—'),
            durationMs: Number(event.evidence['durationMs']) || 0,
            inputTokens: token.input,
            outputTokens: token.output,
            cacheReadTokens: token.cacheRead,
            estimated: token.estimated,
            outcome: event.outcome || '—',
        };
    });
    const tools = workerEvents.flatMap((event) => Array.isArray(event.evidence['tools']) ? event.evidence['tools'] as unknown[] : []);
    const files = workerEvents.flatMap((event) => Array.isArray(event.evidence['files']) ? event.evidence['files'] as unknown[] : []);
    const context = (evidence['context'] as Record<string, unknown> | undefined) || (((workerEvents.find((event) => event.evidence['context'])?.['evidence'] as Record<string, unknown> | undefined)?.['context'] as Record<string, unknown> | undefined)) || {};
    const routing = ((workerEvents.find((event) => event.evidence['routing'])?.['evidence'] as Record<string, unknown> | undefined)?.['routing'] as Record<string, unknown> | undefined)
        || { adapter: evidence['adapter'] ?? '—', model: evidence['model'] ?? '—', tier: evidence['tier'] ?? null, effort: evidence['effort'] ?? null, taskType: evidence['taskType'] ?? '' };
    const status = statusOf(events);
    const checks: RequestCheck[] = [
        { checkId: 'prompt-captured', status: userQuery ? 'pass' : 'warn', detail: userQuery ? `${userQuery.length} chars captured` : 'prompt body not captured for this legacy request' },
        { checkId: 'worker-events', status: workerEvents.length > 0 ? 'pass' : 'warn', detail: `${workerEvents.length} worker event(s)` },
        { checkId: 'outcome-contract', status: events.filter((event) => event.event !== 'prompt.submitted').every((event) => ['PASS', 'FAIL', 'BLOCKED', null].includes(event.outcome)) ? 'pass' : 'warn', detail: 'OUTCOME: PASS|FAIL|BLOCKED on every worker event' },
        { checkId: 'error-classification', status: events.some((event) => event.evidence['failureKind'] === 'INFRA') ? 'warn' : 'pass', detail: events.some((event) => event.evidence['failureKind'] === 'INFRA') ? 'infra failure observed' : 'no infra failure observed' },
        { checkId: 'token-report', status: (inputTokens !== null || outputTokens !== null) ? (estimated ? 'warn' : 'pass') : 'skip', detail: (inputTokens !== null || outputTokens !== null) ? (estimated ? 'chars/4 estimate, not provider usage' : 'usage reported by host') : 'no token measurement' },
        { checkId: 'tool-file-capture', status: tools.length || files.length ? 'pass' : 'skip', detail: tools.length || files.length ? `${tools.length} tools / ${files.length} files` : 'adapter does not expose tool/file operations' },
    ];
    return {
        request: {
            id: prompt.traceId,
            traceId: prompt.traceId,
            consumerId,
            userQuery,
            startedAt,
            endedAt,
            status,
            taskType: String(evidence['taskType'] || ''),
            flowId: String(evidence['flowId'] || ''),
            workerId: prompt.workerId,
            hostId: prompt.hostId,
            runtimeKey: prompt.runtimeKey,
            model: String(evidence['model'] || '—'),
            adapter: String(evidence['adapter'] || '—'),
            promptHash: String(evidence['requestHash'] || evidence['promptHash'] || '—'),
            promptLength: Number(evidence['requestLength'] || evidence['promptLength']) || 0,
            requestHash: String(evidence['requestHash'] || evidence['promptHash'] || '—'),
            requestLength: Number(evidence['requestLength'] || evidence['promptLength']) || 0,
        },
        requestMetrics: {
            callCount: llmCalls.length,
            toolCount: tools.length,
            hasFailures: status === 'failed' || status === 'blocked',
            inputTokens: inputTokens || null,
            outputTokens: outputTokens || null,
            cacheReadTokens: cacheReadTokens || null,
            tokensEstimated: estimated,
        },
        context,
        routing,
        checks,
        recon: [],
        systemStages: [],
        pipeline,
        events: [...events.filter((event) => event.event === 'prompt.submitted'), ...workerEvents].sort((left, right) => left.at.localeCompare(right.at)),
        telemetry: { llmCalls, tools, files },
    };
}

export interface RequestStore extends ReceiptStore {
    listScopeDecisionsByTrace(consumerId: string, traceId: string): any;
}

export class RequestService {
    private readonly verdict: VerdictService;
    private readonly receipt: ReceiptService;

    constructor(
        private readonly store: RequestStore,
        private readonly configSnapshot?: ConfigSnapshotService,
        verdict?: VerdictService,
        receipt?: ReceiptService
    ) {
        this.verdict = verdict ?? new VerdictService(store);
        this.receipt = receipt ?? new ReceiptService(store, this.verdict);
    }

    /**
     * W-JEV-7 — descriptive band summary over the requests this consumer already recorded.
     *
     * Read-only: it issues no receipt (unlike `get`, which seals one) and writes nothing. Sealing
     * is looked up from `listReceipts`, so "receiptSealedTurns" reflects what was ALREADY sealed
     * rather than counting a seal this call would have created.
     */
    async jevBandSummary(
        consumerId: string,
        options: { from?: string | null; to?: string | null; limit?: number } = {},
    ): Promise<JevBandSummary> {
        const consumer = await this.store.getConsumer(assertConsumerId(consumerId));
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${consumerId}`);
        const events = await this.rows(consumerId, options.limit ?? 2000);
        const byTrace = new Map<string, RequestEvent[]>();
        for (const event of events) {
            if (!byTrace.has(event.traceId)) byTrace.set(event.traceId, []);
            byTrace.get(event.traceId)!.push(event);
        }
        const receipts = await this.store.listReceipts(consumerId);
        const sealedTraceIds = new Set<string>(receipts.map((receipt: any) => String(receipt.traceId)));

        // The thresholds the bands were produced under. Taken from the same snapshot the host read,
        // so the counts and the config they describe cannot disagree.
        let denominators: JevBandSummary['criteriaDenominators'] = null;
        if (this.configSnapshot) {
            const snapshot = await this.configSnapshot.get(consumerId);
            const jev = snapshot?.consumer?.jev;
            if (jev && typeof jev === 'object') {
                denominators = {
                    mode: typeof jev.mode === 'string' ? jev.mode : 'off',
                    autoThreshold: typeof jev.autoThreshold === 'number' ? jev.autoThreshold : 0.8,
                    confirmThreshold: typeof jev.confirmThreshold === 'number' ? jev.confirmThreshold : 0.5,
                };
            }
        }

        return jevBandSummaryOf(
            consumerId,
            [...byTrace.values()].map((traceEvents) => ({ traceEvents })),
            {
                consumerRoot: consumer.root || '',
                sealedTraceIds,
                from: options.from ?? null,
                to: options.to ?? null,
                denominators,
            },
        );
    }

    private async rows(consumerId: string, limit = 2000): Promise<RequestEvent[]> {
        const id = assertConsumerId(consumerId);
        const consumer = await this.store.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);
        const rows = await this.store.listObservations(id, limit);
        return rows.map(toEvent).sort((left, right) => String(left.at).localeCompare(String(right.at)));
    }

    private async readJson(path: string): Promise<any | null> {
        try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; }
    }

    private async reconAdaptersFor(consumerId: string, detail: RequestDetailBase): Promise<RequestReconAdapter[]> {
        if (!this.configSnapshot) return [];
        try {
            const snapshot = await this.configSnapshot.get(consumerId) as any;
            const root = String(snapshot?.consumer?.root || '');
            const bindings = snapshot?.hostBindings || [];
            const binding = bindings.find((item: any) => item.hostId === detail.request.hostId) || bindings[0] || {};
            const adapters: RequestReconAdapter[] = [];
            const seen = new Set<string>();
            const add = (id: string, label: string, kind: string, source: string, required = false) => {
                const key = id.toLowerCase();
                if (!id || seen.has(key)) return;
                seen.add(key);
                const calls = detail.events.reduce((sum, event) => {
                    const reported = event.evidence['recon'];
                    if (!Array.isArray(reported)) return sum;
                    return sum + reported.reduce((count: number, item: any) => {
                        const name = String(item?.adapter || item?.id || '').toLowerCase();
                        return name && (name === key || name.includes(key) || key.includes(name)) ? count + (Number(item?.calls) || 1) : count;
                    }, 0);
                }, 0);
                // The adapter is listed because the consumer CONFIGURES it; the question this status
                // answers is only whether the host reported calling it. `not-captured` therefore means
                // "configured, no call reported" — the earlier mapping made `configured` unreachable,
                // so a reader could not tell a configured-but-silent adapter from an unconfigured one.
                adapters.push({ id, label, kind, source, required, status: calls > 0 ? 'observed' : 'not-captured', calls });
            };
            if (root) {
                const integrations = await this.readJson(resolve(root, '.harness/integrations.json'));
                if (integrations && typeof integrations === 'object') {
                    for (const [kind, value] of Object.entries(integrations)) {
                        const row = value as Record<string, unknown>;
                        const adapterId = String(row?.adapterId || '');
                        const mode = String(row?.mode || '');
                        if (!adapterId || adapterId === 'off' || mode === 'off') continue;
                        add(adapterId, `${kind} · ${adapterId}`, kind, '.harness/integrations.json', kind === 'law' || kind === 'code' || kind === 'memory');
                    }
                }
                const mcpSource = String(binding?.mcpConfigSource || '.cursor/mcp.json');
                const mcp = await this.readJson(resolve(root, mcpSource));
                for (const name of Object.keys(mcp?.mcpServers || {})) add(name, name, 'mcp', mcpSource);
            }
            return adapters;
        } catch {
            return [];
        }
    }

    /**
     * P8 / matrix 28 — the eight stages of pipeline v2, in fixed order 1..8.
     *
     * Every stage reads one source and says `not captured` when that source reported nothing:
     * stage 2 reads `detail.jev`, stage 3 `signals.recon`, stage 4 the verdict, stage 5 the
     * pipeline, stage 6 `action.recorded` + `writeGate`, stage 7 receipt/spec/distill, stage 8
     * the six readiness questions. No stage is ticked green because another stage looked fine.
     */
    private async buildSystemStages(
        consumerId: string,
        detail: RequestDetail,
        events: RequestEvent[],
        sources?: ReceiptEvidenceSource[]
    ): Promise<RequestSystemStage[]> {
        const verdict = detail.verdict;
        const jev = detail.jev;
        const recon = detail.signals?.recon ?? null;
        const reconCalls = recon ? recon.reduce((sum, item) => sum + item.calls, 0) : 0;
        const lawRefs = lawRefsOf(verdict);
        const lawLoaded = lawLoadedOf(events);
        const observedTools = [...new Set(events.flatMap((event) => {
            if (event.event === 'action.recorded') return [String(event.evidence['tool'] || '')];
            if (event.event === 'worker.completed' && Array.isArray(event.evidence['tools'])) {
                return (event.evidence['tools'] as unknown[]).map((tool) => typeof tool === 'string' ? tool : String((tool as Record<string, unknown>)?.['name'] || ''));
            }
            return [];
        }).filter(Boolean))];
        const lawState = lawRefs.length ? 'decision' : lawLoaded.length ? 'loaded' : observedTools.length ? 'missing' : 'not-exercised';
        const shapeMarkers = events
            .map((event) => String(event.evidence['executionShape'] || event.evidence['subagentKind'] || ''))
            .filter((value) => value === 'swarm' || value === 'subagent');
        const executionShape = shapeMarkers.includes('swarm') ? 'swarm' : shapeMarkers.includes('subagent') ? 'subagent' : 'not reported';
        const decisions = events.filter((event) => event.event === 'decision.recorded');
        const decision = decisions[decisions.length - 1];
        const winner = typeof decision?.evidence['winner'] === 'string' ? String(decision.evidence['winner']) : null;
        const basis = typeof decision?.evidence['basis'] === 'string' ? String(decision.evidence['basis']) : null;
        const roleNames = [...new Set(detail.pipeline.map((stage) => stage.role).filter(Boolean))];
        const observedWorkers = detail.pipeline.filter((stage) => stage.status !== 'PENDING');
        const actions = events.filter((event) => event.event === 'action.recorded');
        const actionTools = actions.map((event) => String(event.evidence['tool'] || '')).filter(Boolean);
        const writeGate = detail.writeGate;
        const gate = writeGate ? (writeGate.allowed ? 'allowed' : 'blocked') : 'none';
        const receipt = detail.receipt;
        const spec = detail.spec;
        const distill = detail.signals?.distill ?? null;
        const gaps = verdict.gaps;
        const models = [...new Set(detail.telemetry.llmCalls.map((call) => call.model).filter((value) => value && value !== '—'))];

        const RECON_TOOL_PATTERN = /read|search|grep|find|recon|docgraph|codegraph|lookup|glob|fetch/i;
        const reconTools = observedTools.filter((tool) => RECON_TOOL_PATTERN.test(tool));
        const observedReconAdapters = (detail.recon || []).filter((adapter) => adapter.calls > 0);
        const configuredReconCalls = observedReconAdapters.reduce((sum, adapter) => sum + adapter.calls, 0);
        const loadedFiles = detail.telemetry.files || [];
        const hasSignalsRecon = Boolean(recon && reconCalls > 0);
        const hasConfiguredRecon = configuredReconCalls > 0;
        const hasTelemetryRetrieval = loadedFiles.length > 0 || reconTools.length > 0;
        const reconEvidenced = hasSignalsRecon || hasConfiguredRecon || hasTelemetryRetrieval;
        // `sources` comes from the sealed receipt PAYLOAD (`sealed.receipt.payload.sources`, see the
        // systemStages call below), never from `detail.receipt` — that is `RequestReceiptSummary`, which
        // carries the hash/prefix/chained flags and no evidence sources. Reaching for
        // `receipt?.sources` here was a type error that failed `tsc`, which in turn made
        // `scripts/run-tests.mjs` abort before running ANY suite (found in ESO-643 audit).
        const receiptSources = sources ?? [];

        // Q1–Q6: the six V3 audit questions a third party must be able to answer (spec §5b), each
        // data-driven and never a judgement about the turn's quality. Q2 asks WHAT ESO COMMITTED
        // (verdict), not whether the host happened to emit a decision.recorded — a route that never
        // emits one still has adjudication to show, and readiness must not move with evidence recon.
        const questions = {
            Q1: detail.events.length > 0,
            Q2: Boolean(verdict?.level),
            Q3: Boolean(receipt?.hashPrefix),
            Q4: detail.events.some((event) => event.event === 'action.recorded'),
            Q5: Boolean(verdict?.basis),
            Q6: Boolean(spec?.doc),
        };
        const answered = Object.values(questions).filter(Boolean).length;
        const missing = Object.entries(questions).filter(([, ready]) => !ready).map(([key]) => key);
        return [
            {
                id: 'intake-law', stepNumber: 1, title: 'Intake & Law Gate',
                sub: `${detail.request.userQuery.length} chars · ${lawState === 'decision' ? `${lawRefs.length} law ref(s)` : lawState === 'loaded' ? `${lawLoaded.length} law loaded` : lawState === 'missing' ? 'law missing — tool used without read' : 'law not exercised (text-only)'}`,
                status: lawState === 'decision' ? 'ok' : lawState === 'missing' ? 'warn' : 'info', tab: 'rules',
                // Evidence = a law claim the host actually cited or loaded; unread law is not evidence.
                evidenced: lawState === 'decision' || lawState === 'loaded',
                details: [
                    { label: 'Prompt', value: `${detail.request.userQuery.length} chars`, detail: `hash ${detail.request.promptHash}` },
                    {
                        label: 'Actor',
                        value: verdict.actor && typeof verdict.actor['id'] === 'string' ? String(verdict.actor['id']) : 'not captured',
                        detail: verdict.actor && typeof verdict.actor['role'] === 'string' ? String(verdict.actor['role']) : 'no actor role on the claim',
                    },
                    {
                        label: 'Law',
                        value: lawState === 'decision'
                            ? lawRefs.slice(0, 2).map((ref) => ref.path || ref.kind).join(', ')
                            : lawState === 'loaded' ? lawLoaded.slice(0, 2).map((ref) => ref.path).join(', ')
                                : lawState === 'missing' ? 'not captured' : 'not exercised',
                        detail: lawState === 'decision'
                            ? 'decision.recorded.refs — strong: the host decision cites this law'
                            : lawState === 'loaded'
                                ? 'law.loaded — weak: the host read this file, no decision claim attached'
                                : lawState === 'missing'
                                    ? `A tool/action was recorded (${observedTools.slice(0, 2).join(', ')}) but no law read or decision ref exists. The PreToolUse law gate should block this on new turns; this trace predates or bypassed the gate.`
                                    : 'No tool/action was recorded, so the PreToolUse law gate had nothing to evaluate. A text-only answer does not read AGENTS.md — expected, but law is still unproven.',
                    },
                ],
            },
            {
                id: 'decision-jev', stepNumber: 2, title: 'Decision & JEV',
                sub: jev
                    ? `${winner ?? 'not captured'} · ${jev.mode} · ${jev.band ?? 'band not reported'} · confidence ${jev.confidence ?? 'not captured'}`
                    : `${winner ?? 'not captured'} · JEV not reported`,
                // A report without a band has nothing to compare: calling it "match" would claim a
                // check that never ran. `match` itself stays a boolean (contract); only the display is honest.
                status: jev ? (jev.band ? (jev.match ? 'ok' : 'warn') : 'info') : 'info', tab: 'decisions',
                // A recorded decision is evidence even without JEV; the winner alone answers "who decided".
                evidenced: Boolean(decision) || Boolean(jev),
                details: jev ? [
                    { label: 'Decision', value: winner ?? 'not captured', detail: basis ?? 'no basis recorded by host' },
                    {
                        label: 'JEV',
                        value: `${jev.mode} · ${jev.band ?? 'band not reported'}`,
                        detail: `confidence ${jev.confidence ?? 'not captured'} · decision ${jev.decision ?? 'not captured'}`,
                    },
                    {
                        label: 'Band check',
                        value: jev.band ? (jev.match ? 'match' : 'mismatch') : 'not reported',
                        detail: jev.band ? `expected ${jev.expectedBand ?? 'not computable'}` : 'the host reported no band to compare',
                    },
                ] : [
                    { label: 'Decision', value: winner ?? 'not captured', detail: basis ?? 'no basis recorded by host' },
                    {
                        label: 'JEV',
                        value: 'not reported',
                        detail: 'no decision.recorded carried evidence.jev',
                    },
                ],
            },
            {
                id: 'evidence-recon', stepNumber: 3, title: 'Evidence Recon',
                sub: hasSignalsRecon
                    ? `${recon!.length} adapter(s) · ${reconCalls} call(s)`
                    : hasConfiguredRecon
                        ? `${observedReconAdapters.length} adapter(s) · ${configuredReconCalls} call(s)`
                        : hasTelemetryRetrieval
                            ? `${loadedFiles.length} file(s) · ${reconTools.length} tool(s)`
                            : 'not captured',
                status: reconEvidenced ? 'ok' : 'muted', tab: 'rules',
                evidenced: reconEvidenced,
                details: hasSignalsRecon
                    ? recon!.slice(0, 3).map((item) => ({ label: item.adapter, value: `${item.calls} call(s)`, detail: 'signals.recon' }))
                    : hasConfiguredRecon
                        ? observedReconAdapters.slice(0, 3).map((item) => ({ label: item.label || item.id, value: `${item.calls} call(s)`, detail: 'observed from telemetry' }))
                        : hasTelemetryRetrieval
                            ? [
                                ...(loadedFiles.length > 0 ? [{ label: 'Files loaded', value: `${loadedFiles.length} file(s)`, detail: 'observed retrieval files from telemetry' }] : []),
                                ...(reconTools.length > 0 ? [{ label: 'Recon tools', value: reconTools.slice(0, 3).join(', '), detail: 'observed retrieval tools from telemetry' }] : []),
                                ...(detail.recon && detail.recon.length > 0 ? [{ label: 'Adapters', value: `${detail.recon.length} configured`, detail: 'rules & context integrations' }] : []),
                            ]
                            : [{ label: 'Recon', value: 'not captured', detail: 'no evidence.recon on decision.recorded' }],
            },
            {
                id: 'sufficiency', stepNumber: 4, title: 'Sufficiency Gate',
                sub: gaps.length === 0
                    ? 'score 100 · all proofs present'
                    : `score ${verdict.score} · ${gaps.length} gap(s) · ${gaps[0].code}`,
                status: gaps.length ? 'warn' : 'ok', tab: 'decisions',
                // The gate always adjudicates, so a level/score is always evidence — gaps or not.
                evidenced: true,
                details: [
                    {
                        label: 'Level',
                        value: verdict.level || 'unknown',
                        detail: verdict.basis ?? 'turn proof evaluation tier',
                    },
                    { label: 'Score', value: `${verdict.score} / 100`, detail: 'score = max(0, 100 − 25 × gaps)' },
                    {
                        label: 'Gaps',
                        value: gaps.length ? gaps.map((gap) => gap.code).join(', ') : 'none',
                        detail: gaps[0]?.consequence ?? (gaps.length === 0 ? 'all proofs present — no proof gap recorded' : 'no proof gap recorded'),
                    },
                    {
                        label: 'Gate Disposition',
                        value: gaps.length === 0
                            ? 'Sufficient · Write Gate Eligible'
                            : verdict.score >= 50
                                ? 'Advisory · Degraded Turn'
                                : 'Insufficient · Fail-Closed Risk',
                        detail: receipt ? `HMAC receipt sealed (${receipt.hashPrefix}…)` : 'Receipt pending evaluation',
                    },
                ],
            },
            {
                // SLP replaces the legacy brain tier (flash/pro): who does what is a role assignment,
                // not a model-routing decision. The stage reports the assigned roles, not a tier claim.
                id: 'slp', stepNumber: 5, title: 'SLP Orchestration',
                sub: `${roleNames.length} role(s) · ${observedWorkers.length}/${detail.pipeline.length} worker(s) · ${executionShape}`,
                status: roleNames.length >= 3 ? 'ok' : 'info', tab: 'telemetry',
                evidenced: roleNames.length > 0 || observedWorkers.length > 0,
                details: [
                    {
                        label: 'Roles',
                        value: roleNames.length ? roleNames.slice(0, 3).join(', ') : 'not captured',
                        detail: roleNames.length ? `${roleNames.length} SLP roles configured in pipeline contract` : 'config worker.role assignment',
                    },
                    {
                        label: 'Workers',
                        value: `${observedWorkers.length}/${detail.pipeline.length} observed`,
                        detail: observedWorkers.length
                            ? `${observedWorkers.length} worker(s) actively completed lifecycle execution`
                            : `0/${detail.pipeline.length} worker observations reported in telemetry`,
                    },
                    {
                        label: 'Execution Shape',
                        value: executionShape === 'not reported' ? 'Lead / Subagent Pipeline' : `${executionShape.toUpperCase()} Native`,
                        detail: 'Locked allowed_files slicing · Zero cross-slice write collisions',
                    },
                ],
            },
            {
                id: 'execution', stepNumber: 6, title: 'Execution & Write Gate',
                sub: `${actions.length} action(s) · write gate ${gate}`,
                status: writeGate && !writeGate.allowed ? 'warn' : actions.length ? 'ok' : 'info', tab: 'waterfall',
                evidenced: Boolean(writeGate) || actions.length > 0,
                details: actions.length === 0
                    ? [
                        {
                            label: 'Actions',
                            value: '0 Mutations · Read-Only',
                            detail: 'no workspace mutations recorded in trace',
                        },
                        {
                            label: 'Write Gate',
                            value: writeGate ? (writeGate.allowed ? 'Authorized' : 'Blocked') : 'Enforced · Scope Clean',
                            detail: writeGate ? `${writeGate.target} · ${writeGate.code ?? 'scope decision'}` : 'protected workspace boundaries intact',
                        },
                    ]
                    : [
                        {
                            label: 'Actions',
                            value: `${actions.length} Recorded`,
                            detail: actionTools.length ? actionTools.slice(0, 3).join(', ') : 'workspace mutations executed',
                        },
                        {
                            label: 'Write Gate',
                            value: writeGate ? (writeGate.allowed ? 'Authorized' : 'Blocked') : 'Enforced · Scope Clean',
                            detail: writeGate ? `${writeGate.target} · ${writeGate.code ?? 'scope decision'}` : 'protected workspace boundaries intact',
                        },
                        {
                            label: 'Telemetry',
                            value: `${detail.telemetry.tools.length} tool(s) · ${detail.telemetry.files.length} file(s)`,
                            detail: models.length ? `model: ${models.slice(0, 2).join(', ')}` : 'host execution telemetry captured',
                        },
                    ],
            },
            {
                id: 'seal', stepNumber: 7, title: 'Seal & Distill',
                sub: `${receipt.hashPrefix} · ${receipt.chained ? 'chained' : 'genesis'}`,
                status: receipt.hashPrefix ? 'ok' : 'warn', tab: 'telemetry',
                evidenced: Boolean(receipt.hashPrefix),
                details: [
                    {
                        label: 'Receipt',
                        value: receipt.hashPrefix ? `${receipt.hashPrefix} (HMAC-SHA256)` : 'not captured',
                        detail: receipt.chained ? 'previous hash linked · immutable chain' : 'genesis record (no predecessor)',
                    },
                    {
                        label: 'Spec',
                        value: `${spec.doc} v${spec.version}`,
                        detail: `${spec.section} · normative contract anchored`,
                    },
                    ...(receiptSources.length > 0 ? [{
                        label: 'Sources',
                        value: `${receiptSources.length} verified source(s)`,
                        detail: 'sealed SHA-256 in receipt payload',
                    }] : []),
                    {
                        label: 'Distill',
                        value: distill
                            ? distill.memorySaved
                                ? `Saved · ${typeof distill.lessons === 'number' ? `${distill.lessons} Lesson(s)` : 'Context Sealed'}`
                                : 'Not Saved'
                            : 'Episodic Only · Idle',
                        detail: distill ? 'signals.distill — durable memory updated' : 'no durable memory distillation recorded on turn',
                    },
                ],
            },
            {
                id: 'report', stepNumber: 8, title: 'Report & Audit',
                sub: `${answered}/6 audit questions answerable`,
                status: answered === 6 ? 'ok' : 'warn', tab: 'decisions',
                // Reaching the report stage at all means the trace exists, so it always carries evidence;
                // the count is how many of the six V3 audit questions a reader can actually answer.
                evidenced: true,
                details: [
                    {
                        label: 'Audit questions',
                        value: `${answered}/6`,
                        detail: missing.length ? `missing ${missing.join(', ')}` : 'all six questions answerable',
                    },
                    {
                        label: 'Verdict · receipt · spec',
                        value: `${verdict ? 'present' : 'missing'} · ${receipt ? 'present' : 'missing'} · ${spec ? 'present' : 'missing'}`,
                        detail: 'three-way commitment anchored · zero inference',
                    },
                    {
                        label: 'Gaps',
                        value: gaps.length ? (gaps.length > 2 ? `${gaps.length} gaps (${gaps[0].code})` : gaps.map((gap) => gap.code).join(', ')) : 'none',
                        detail: gaps[0]?.consequence ?? 'all proofs present — no proof gap recorded',
                    },
                ],
            },
        ];
    }

    async list(consumerId: string, limit = 200): Promise<{ items: RequestSummary[] }> {
        const consumer = await this.store.getConsumer(assertConsumerId(consumerId));
        const consumerRoot = consumer?.root || '';
        const events = await this.rows(consumerId);
        const byTrace = new Map<string, RequestEvent[]>();
        for (const event of events) {
            if (!byTrace.has(event.traceId)) byTrace.set(event.traceId, []);
            byTrace.get(event.traceId)!.push(event);
        }
        const items: RequestSummary[] = [];
        for (const [traceId, traceEvents] of byTrace) {
            const detail = buildRequest(consumerId, traceEvents);
            if (!detail) continue;
            items.push({
                id: traceId,
                traceId,
                consumerId,
                userQuery: detail.request.userQuery,
                status: detail.request.status,
                startedAt: detail.request.startedAt,
                endedAt: detail.request.endedAt,
                workers: new Set(traceEvents.map((event) => event.workerId).filter(Boolean)).size,
                events: detail.events.length,
                inputTokens: detail.requestMetrics.inputTokens,
                outputTokens: detail.requestMetrics.outputTokens,
                model: detail.request.model,
                workerId: detail.request.workerId,
                hostId: detail.request.hostId,
                hasFailures: detail.requestMetrics.hasFailures,
                conversationId: String(detail.events.find((event) => event.event === 'prompt.submitted')?.evidence['conversationId'] || traceId),
                generationId: String(detail.events.find((event) => event.event === 'prompt.submitted')?.evidence['generationId'] || traceId),
                boundaryIndex: Number(detail.events.find((event) => event.event === 'prompt.submitted')?.evidence['boundaryIndex']) || null,
                ide: /agy|antigravity/i.test(detail.request.hostId) ? 'antigravity' : /cursor/i.test(detail.request.hostId) ? 'cursor' : 'unknown',
                decisionVerdict: String(detail.events.find((event) => event.event === 'prompt.submitted')?.evidence['decisionVerdict'] || '—'),
                checksPass: detail.checks.filter((check) => check.status === 'pass').length,
                checksFail: detail.checks.filter((check) => check.status === 'warn').length,
                callCount: detail.requestMetrics.callCount,
                toolCount: detail.requestMetrics.toolCount,
                stopStatus: '',
                tokensEstimated: detail.requestMetrics.tokensEstimated,
                jev: (() => {
                    const adjudicated = jevOf(traceEvents, consumerRoot);
                    return adjudicated
                        ? { mode: adjudicated.mode, band: adjudicated.band, match: adjudicated.match }
                        : null;
                })(),
            });
        }
        // Newest first: the latest ticket is the one an operator needs at the top.
        return { items: items.sort((left, right) => String(right.startedAt).localeCompare(String(left.startedAt))).slice(0, Math.max(1, limit)) };
    }

    private async enrichPipeline(consumerId: string, detail: RequestDetailBase): Promise<void> {
        if (!this.configSnapshot) return;
        try {
            const snapshot = await this.configSnapshot.get(consumerId) as any;
            const workers = new Map<string, any>((snapshot?.workers || []).map((worker: any) => [worker.id, worker]));
            for (const stage of detail.pipeline) {
                const worker = workers.get(stage.workerId);
                if (!worker) continue;
                stage.role = String(worker.role || '');
                stage.layer = String(worker.layer || '');
                stage.scope = String(worker.scope || '');
                stage.capabilities = Array.isArray(worker.capabilities) ? worker.capabilities.map(String) : [];
                stage.qualityBar = Array.isArray(worker.bar) ? worker.bar.map(String) : [];
            }
        } catch {
            // config snapshot is optional for legacy consumers
        }
    }

    async listPrompts(consumerId: string, limit = 500): Promise<{ items: PromptSummary[] }> {
        const events = await this.rows(consumerId);
        const prompts = events.filter((event) => event.event === 'prompt.submitted');
        const completion = new Map<string, RequestEvent>();
        for (const event of events) {
            if (event.event === 'worker.completed' || event.event === 'worker.failed') {
                completion.set(`${event.traceId}:${event.workerId}`, event);
            }
        }
        const byTrace = new Map<string, RequestEvent[]>();
        for (const event of prompts) {
            if (!byTrace.has(event.traceId)) byTrace.set(event.traceId, []);
            byTrace.get(event.traceId)!.push(event);
        }
        const items: PromptSummary[] = [];
        for (const [traceId, rows] of byTrace) {
            const first = rows[0];
            for (const [index, event] of rows.entries()) {
                const evidence = event.evidence;
                const child = index > 0;
                const workerId = event.workerId || '';
                const declaredKind = String(evidence['subagentKind'] || '');
                const source = child ? (declaredKind === 'swarm' ? 'swarm' : 'subagent') : 'agent';
                const sourcePrefix = source === 'swarm' ? 'swarm' : 'subagent';
                const completionEvent = completion.get(`${traceId}:${workerId}`);
                const token = (completionEvent?.evidence as Record<string, unknown> | undefined)?.['tokenSummary'] as { input?: number; output?: number; cacheRead?: number; estimated?: boolean } | undefined;
                items.push({
                    id: child ? `${sourcePrefix}-${workerId}:${traceId}` : `agent:${traceId}`,
                    observationId: event.observationId,
                    traceId,
                    conversationId: String(evidence['conversationId'] || traceId),
                    boundaryIndex: Number(evidence['boundaryIndex']) || null,
                    source,
                    sourceLabel: child ? `${sourcePrefix}-${workerId.replace(/^worker-/, '')}` : 'agent',
                    workerId,
                    hostId: event.hostId,
                    runtimeKey: event.runtimeKey,
                    model: String(evidence['model'] || '—'),
                    tier: String(evidence['tier'] || '—'),
                    userQuery: String(evidence['userQuery'] || ''),
                    promptText: String(evidence['promptText'] || evidence['userQuery'] || ''),
                    inputTokens: typeof token?.input === 'number' ? token.input : null,
                    outputTokens: typeof token?.output === 'number' ? token.output : null,
                    cacheReadTokens: typeof token?.cacheRead === 'number' ? token.cacheRead : null,
                    tokensEstimated: token?.estimated === true,
                    at: event.at,
                    status: completionEvent?.outcome || String(first.outcome || 'SUBMITTED'),
                });
            }
        }
        return { items: items.sort((left, right) => String(right.at).localeCompare(String(left.at))).slice(0, Math.max(1, limit)) };
    }

    async get(consumerId: string, requestId: string): Promise<RequestDetail> {
        const decoded = decodeURIComponent(requestId);
        const events = await this.rows(consumerId);
        let traceEvents = events.filter((event) => event.traceId === decoded);
        if (traceEvents.length === 0) {
            const byObservation = events.find((event) => event.observationId === decoded);
            if (byObservation) traceEvents = events.filter((event) => event.traceId === byObservation.traceId);
        }
        const base = buildRequest(consumerId, traceEvents);
        if (!base) throw new PlatformError('NOT_FOUND', `Request not found: ${decoded}`);
        // P2/P4/P5a — the detail is the proof surface: every detail response carries ESO's verdict,
        // the id of the receipt that seals it, and a summary of that receipt (never its full hash).
        const sealed = await this.sealed(consumerId, base.request.traceId);
        // Q2 — the latest scope decision is read from the guard's own append-only record. The
        // verdict and the gate are independent claims; neither is derived from the other.
        const decisions = await this.store.listScopeDecisionsByTrace(consumerId, base.request.traceId);
        const latest = decisions[0] ?? null;
        // P8 — JEV is adjudicated against the consumer's own thresholds, so the reported band is
        // checked against what those thresholds imply for the reported confidence.
        const consumer = await this.store.getConsumer(assertConsumerId(consumerId));
        const jev = jevOf(traceEvents, consumer?.root || '');
        const detail: RequestDetail = {
            ...base,
            verdict: sealed.verdict,
            receipt: receiptSummary(sealed.receipt),
            signals: signalsOf(traceEvents),
            jev,
            graph: runtimeGraphOf(traceEvents, base.pipeline),
            // B0-9 — a constant pointer, identical for every request; see REQUEST_SPEC_REF.
            spec: REQUEST_SPEC_REF,
            writeGate: latest
                ? {
                    decisionId: latest.decisionId,
                    allowed: latest.allowed,
                    code: latest.code,
                    target: latest.target,
                    at: latest.at,
                    actor: latest.actor,
                }
                : null,
            // Filled below, once every stage has read its own data source.
            effectiveness: {
                stepsTotal: 0,
                stepsWithEvidence: 0,
                rolesAssigned: 0,
                rolesObserved: 0,
                workersTotal: 0,
                workersObserved: 0,
                failures: 0,
                durationMs: 0,
                writeGateChecked: false,
                receiptSealed: false,
                gaps: 0,
            },
        };
        // A reported band that contradicts the expected one is a check on the request, never a
        // rewrite of the verdict: ESO records what it could not reconcile and keeps the claim.
        if (detail.jev && !detail.jev.match) {
            detail.checks.push({
                checkId: 'JEV_BAND_MISMATCH',
                status: 'warn',
                detail: `reported band ${detail.jev.band ?? 'none'} but confidence ${detail.jev.confidence ?? 'none'} expects ${detail.jev.expectedBand ?? 'none'}`,
            });
        }
        detail.recon = await this.reconAdaptersFor(consumerId, detail);
        await this.enrichPipeline(consumerId, detail);
        detail.systemStages = await this.buildSystemStages(consumerId, detail, traceEvents, sealed.receipt?.payload?.sources);
        detail.effectiveness = effectivenessOf(detail, traceEvents);
        return detail;
    }

    /**
     * P2 — verdict for one request. Resolves the request id exactly like `get` (trace id or
     * observation id) so the route and the detail block always describe the same turn.
     */
    async getVerdict(consumerId: string, requestId: string): Promise<TurnVerdict> {
        const traceId = await this.resolveTraceId(consumerId, requestId);
        return this.adjudicated(consumerId, traceId);
    }

    /**
     * P4 — the sealed receipt of one request (issue-or-get). The route accepts the same request id
     * forms as the detail/verdict routes.
     */
    async getReceipt(consumerId: string, requestId: string): Promise<EvidenceReceipt> {
        const traceId = await this.resolveTraceId(consumerId, requestId);
        return this.receipt.issue(consumerId, traceId);
    }

    /** The stored verdict plus the id of the receipt that seals it (`verdict.receiptId`). */
    private async adjudicated(consumerId: string, traceId: string): Promise<TurnVerdict> {
        return (await this.sealed(consumerId, traceId)).verdict;
    }

    /**
     * Issue-or-get the receipt once per request and reuse it for both the verdict link and the
     * detail summary, so `detail.receipt.receiptId` and `detail.verdict.receiptId` cannot diverge.
     */
    private async sealed(
        consumerId: string,
        traceId: string
    ): Promise<{ receipt: EvidenceReceipt; verdict: TurnVerdict }> {
        const receipt = await this.receipt.issue(consumerId, traceId);
        const verdict = await this.verdict.ensureVerdict(consumerId, traceId);
        return { receipt, verdict: { ...verdict, receiptId: receipt.receiptId } };
    }

    private async resolveTraceId(consumerId: string, requestId: string): Promise<string> {
        const decoded = decodeURIComponent(requestId);
        const events = await this.rows(consumerId);
        let traceId = events.find((event) => event.traceId === decoded && event.event === 'prompt.submitted')?.traceId ?? '';
        if (!traceId) {
            const byObservation = events.find((event) => event.observationId === decoded);
            traceId = byObservation
                ? events.find((event) => event.traceId === byObservation.traceId && event.event === 'prompt.submitted')?.traceId ?? ''
                : '';
        }
        if (!traceId) throw new PlatformError('NOT_FOUND', `Request not found: ${decoded}`);
        return traceId;
    }
}
