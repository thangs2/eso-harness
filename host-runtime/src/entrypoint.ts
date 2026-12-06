/**
 * Host runtime entrypoint — the ONE place a user prompt becomes host-side work.
 *
 *   prompt -> config snapshot (ESO, read-only) -> worker -> tier/model -> adapter -> evidence
 *          -> host-side flow step -> observation (ESO, append-only)
 *
 * ESO is never asked to run, queue, claim or advance anything, and no model is called inside ESO.
 * `--dry-run` forces the deterministic dry adapter but still writes a REAL observation: that is
 * what makes the dry integration verifiable end to end without calling a model.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigClient, findHostRuntime, splitRuntimeKey, validateSnapshotVersion } from './config-client';
import type { ConfigSnapshot, FetchLike, SnapshotFlow, SnapshotHostRuntime } from './config-client';
import { nextEdge } from './flow-engine';
import { WorkerPolicyError, selectWorker, selectWorkerById } from './worker-policy';
import type { WorkerSelection } from './worker-policy';
import { ModelUnavailableError, resolveModel } from './model-resolver';
import type { ModelResolution } from './model-resolver';
import { buildPrompt, promptFingerprint } from './prompt-builder';
import { ProviderThreadStore } from './provider-thread';
import { AppThreadClient, renderDelta, threadIdForTrace } from './remote/app-thread-client';
import { retrieveBudgetFromEnv, retrieveKnowledge } from './knowledge-retrieve';
import { buildBlockedEvidence, buildEvidence, eventForOutcome, parseEvidenceReport } from './evidence';
import type { EvidenceRedaction, Outcome, WorkerEvidence } from './evidence';
import { ObservationClient, ObservationClientError, buildObservationBody } from './observation-client';
import { evaluateJudgment } from './judgment-client';
import type { JudgmentGateOptions, JudgmentGateResult } from './judgment-client';
import { JEV_RISK_ADVISORY_THRESHOLD, evaluateJev } from './jev/client';
import type { JevEvidence, JevModeKind, ReconPlanReading, RiskGuardReading } from './jev/types';
import { buildJevState } from './jev/state';
import { RECON_TOOLS } from './jev/packs';
import { resolveHostCredential } from './credentials';
import { collectLocalAnswers, computePacketHash, extractCitedFilePaths } from './answer-collector';
import type { EvidencePacketItem, RequirementTarget } from './answer-collector';
import { DryAdapter } from './adapters/dry';
import { CursorAdapter } from './adapters/cursor';
import { AgyAdapter } from './adapters/agy';
import { MainChatAdapter } from './adapters/main-chat';
import { DEFAULT_TIMEOUT_MS } from './adapters/types';
import type { AdapterName, AdapterRequest, HostAdapter } from './adapters/types';

/** Host-side hard cap on flow steps for one prompt (ESO has no say in this). */
export const MAX_HOST_STEPS = 20;
export const DEFAULT_MAX_STEPS = 1;

export type AuthKind = 'host' | 'operator';

export interface EntrypointOptions {
    baseUrl: string;
    authToken?: string;
    authKind?: AuthKind;
    consumer: string;
    runtimeKey: string;
    prompt: string;
    flowId?: string;
    workerId?: string;
    adapter?: AdapterName;
    model?: string;
    maxSteps?: number;
    dryRun?: boolean;
    timeoutMs?: number;
    cwd?: string;
    traceId?: string;
    taskType?: string;
    /** G-59 — override the retrieve budget (tokens); `0` disables retrieval entirely. */
    retrieveBudgetTokens?: number;
    fetchImpl?: FetchLike;
    sleepImpl?: (ms: number) => Promise<void>;
    /** Execution mode enforced against worker placement. A = local host, B = remote dispatch target. */
    executionMode?: 'A' | 'B';
    /** Offline mode: config must come from the local snapshot cache. */
    offline?: boolean;
    cacheDir?: string;
    bufferDir?: string;
    /** Optional Phase 2 pre-execution judgment gate. Shadow by default; enforce blocks. */
    judgment?: JudgmentGateOptions;
    /** Optional second host call to ask the worker to report tools/files/recon. */
    repromptEvidence?: boolean;
    /** Test seam: use this adapter instead of constructing one by name. */
    adapterOverride?: HostAdapter;
    /**
     * `P4` — native session store. Defaults to `<cacheDir>/provider-threads.json`. Passing `false`
     * disables resume entirely (single-shot runs, tests), which is the behaviour before `P4`.
     */
    providerThreads?: ProviderThreadStore | false;
    /**
     * `P4` — opt in to AppThread sync (delta context + turn history). Off by default: a consumer
     * that never used threads would otherwise trigger failed reads and two warnings every step.
     */
    appThread?: boolean;
    /** `P4` — AppThread client override (tests); implies `appThread` when supplied. */
    appThreads?: AppThreadClient | false;
    env?: Record<string, string | undefined>;
    homeDir?: string;
    log?: (line: string) => void;
    /**
     * W-JEV-6b — `state.fast` (default) or `state.enriched` for the System-1 call. Both are 0-I/O;
     * enriched only folds in context this turn already holds (`INV-JEV-4`).
     */
    jevStateMode?: 'fast' | 'enriched';
    /** Test seam: re-use one JEV transport instead of building one per step. */
    jevFetchImpl?: FetchLike;
    /** Test seam: override the JEV ceiling (ms); defaults to the module's own budget. */
    jevTimeoutMs?: number;
}

export interface StepReport {
    hostStep: number;
    workerId: string | null;
    adapter: string;
    model: string | null;
    modelSource?: string;
    tier?: string | null;
    effort?: string | null;
    outcome: Outcome;
    failureKind?: 'INFRA' | 'VERDICT';
    errorCode?: string;
    event: 'worker.completed' | 'worker.failed';
    observationId: string;
    observationCreated: boolean;
    exitCode: number | null;
    durationMs: number;
    timedOut: boolean;
    nextWorkerId: string | null;
    warning?: string;
}

export interface RunReport {
    ok: boolean;
    traceId: string;
    consumer: string;
    runtimeKey: string;
    auth: AuthKind;
    flowId: string | null;
    adapter: string;
    dryRun: boolean;
    maxSteps: number;
    snapshotVersion: string;
    snapshotVersionValid: boolean;
    steps: StepReport[];
    stoppedReason: string;
    /** Non-fatal hardening warnings (cache fallback, buffered observations, tier gaps). */
    warnings: string[];
    snapshotSource: 'network' | 'cache';
    jevMode?: string;
}

export type EntrypointErrorCode =
    | 'INVALID_RUNTIME_KEY'
    | 'FLOW_NOT_FOUND'
    | 'HOST_RUNTIME_NOT_FOUND'
    | 'SNAPSHOT_VERSION_MISMATCH'
    | 'ADAPTER_UNKNOWN';

export class EntrypointError extends Error {
    readonly code: EntrypointErrorCode;

    constructor(code: EntrypointErrorCode, message: string) {
        super(message);
        this.name = 'EntrypointError';
        this.code = code;
    }
}

export function clampMaxSteps(value: number | undefined): number {
    const requested = Number.isFinite(value) ? Math.trunc(Number(value)) : DEFAULT_MAX_STEPS;
    if (!Number.isFinite(requested) || requested < 1) return DEFAULT_MAX_STEPS;
    return Math.min(requested, MAX_HOST_STEPS);
}

function normalizeJudgmentGaps(
    rawGaps: unknown[],
    level: string,
): Array<{ code: string; what: string; consequence: string }> {
    const normalized: Array<{ code: string; what: string; consequence: string }> = [];
    for (const entry of rawGaps) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const record = entry as Record<string, unknown>;
        const whatCandidate = record.what ?? record.subject ?? record.requirement ?? record.id;
        const what = typeof whatCandidate === 'string' && whatCandidate.trim()
            ? whatCandidate.trim()
            : 'unspecified judgment requirement';
        const rawCode = typeof record.code === 'string' && record.code.trim()
            ? record.code.trim()
            : typeof record.status === 'string' && record.status.trim()
                ? `JUDGMENT_GAP_${record.status.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`
                : 'JUDGMENT_GAP';
        const rawConsequence = record.consequence ?? record.reason;
        const detail = typeof record.exists === 'string' && record.exists.trim()
            ? `exists=${record.exists.trim()}`
            : typeof record.status === 'string' && record.status.trim()
                ? `status=${record.status.trim()}`
                : '';
        const consequence = typeof rawConsequence === 'string' && rawConsequence.trim()
            ? rawConsequence.trim()
            : `pre-turn judgment ${level}${detail ? ` (${detail})` : ''}`;
        normalized.push({ code: rawCode, what, consequence });
    }
    return normalized;
}

function createAdapter(name: string, options: { env?: Record<string, string | undefined>; homeDir?: string }): HostAdapter {
    switch (name) {
        case 'dry':
            return new DryAdapter();
        case 'cursor':
            return new CursorAdapter({ env: options.env, homeDir: options.homeDir });
        case 'agy':
            return new AgyAdapter({ env: options.env, homeDir: options.homeDir });
        case 'main-chat':
            return new MainChatAdapter({ env: options.env, homeDir: options.homeDir });
        default:
            throw new EntrypointError('ADAPTER_UNKNOWN', `Unknown adapter: ${name} (expected dry | cursor | agy | main-chat)`);
    }
}

function selectFlow(snapshot: ConfigSnapshot, requestedFlowId?: string): SnapshotFlow {
    const flow = snapshot.flow;
    if (!flow) throw new EntrypointError('FLOW_NOT_FOUND', 'Config snapshot has no published flow');
    const requested = (requestedFlowId ?? '').trim();
    if (requested && requested !== flow.id) {
        throw new EntrypointError(
            'FLOW_NOT_FOUND',
            `Requested flow ${requested} is not the published flow in the snapshot (${flow.id})`,
        );
    }
    return flow;
}

export async function runEntrypoint(options: EntrypointOptions): Promise<RunReport> {
    const log = options.log ?? (() => undefined);
    const traceId = (options.traceId ?? crypto.randomUUID()).trim();
    if (!traceId) throw new EntrypointError('INVALID_RUNTIME_KEY', 'traceId must not be empty');

    try {
        splitRuntimeKey(options.runtimeKey);
    } catch (error) {
        throw new EntrypointError('INVALID_RUNTIME_KEY', error instanceof Error ? error.message : String(error));
    }

    const consumer = options.consumer;
    const runtimeKey = options.runtimeKey;
    const maxSteps = clampMaxSteps(options.maxSteps);
    const dryRun = Boolean(options.dryRun);
    const adapterName = options.adapterOverride
        ? String(options.adapterOverride.name)
        : dryRun
            ? 'dry'
            : (options.adapter ?? 'dry');
    const authKind: AuthKind = options.authKind ?? 'operator';

    const configClient = new ConfigClient({
        baseUrl: options.baseUrl,
        consumer,
        runtimeKey,
        token: options.authToken,
        fetchImpl: options.fetchImpl,
        cacheDir: options.cacheDir,
        offline: options.offline,
    });
    const observationClient = new ObservationClient({
        baseUrl: options.baseUrl,
        consumer,
        token: options.authToken,
        fetchImpl: options.fetchImpl,
        sleepImpl: options.sleepImpl,
        cacheDir: options.cacheDir,
        bufferDir: options.bufferDir,
    });

    const warnings: string[] = [];

    // Best-effort replay of observations buffered by earlier offline runs.
    try {
        const flushed = await observationClient.flushBuffer();
        if (flushed.flushed > 0) {
            warnings.push(`OBSERVATIONS_FLUSHED:${flushed.flushed}`);
            log(`[info] flushed ${flushed.flushed} buffered observation(s)`);
        }
        if (flushed.remaining > 0) {
            warnings.push(`OBSERVATIONS_FLUSH_REMAINING:${flushed.remaining}`);
        }
    } catch {
        warnings.push('OBSERVATIONS_FLUSH_FAILED');
    }

    const snapshot = await configClient.getSnapshot();
    const validation = await validateSnapshotVersion(snapshot);
    // The engine is implemented as of `W-JEV-6b`; whether it RAN is reported per step, because a
    // missing key or a consent-off consumer is a different fact from "the host cannot do this".
    // The warning at the top of the run is kept for the one case that is still a config error: a
    // consumer asking for JEV without naming a key ref.
    if ((snapshot.consumer?.jev?.mode === 'shadow' || snapshot.consumer?.jev?.mode === 'active')
        && !String(snapshot.consumer?.jev?.apiKeyRef ?? '').trim()) {
        warnings.push(`JEV_API_KEY_REF_MISSING:${snapshot.consumer.jev?.mode}`);
    }
    if (!validation.ok) {
        throw new EntrypointError(
            'SNAPSHOT_VERSION_MISMATCH',
            `Config snapshot failed validation: ${validation.reason ?? 'unknown'} (expected ${validation.expected || 'n/a'}, got ${validation.actual || 'n/a'})`,
        );
    }

    if (configClient.lastSource === 'cache') {
        const age = configClient.lastCacheAgeMs ?? 0;
        warnings.push(`SNAPSHOT_CACHE_USED:ageMs=${age}`);
        log(`[warn] SNAPSHOT_CACHE_USED ageMs=${age} (control plane unavailable; using last valid snapshot)`);
    }
    // Never refresh the offline cache from a cache-derived snapshot: that would reset its age
    // and let stale configuration be accepted forever while ESO is unreachable.
    if (configClient.lastSource === 'network') {
        try {
            configClient.saveSnapshot(snapshot);
        } catch {
            warnings.push('SNAPSHOT_CACHE_WRITE_FAILED');
        }
    }

    if (validation.canonicalization === 'eso-date-collapse') {
        log('[info] snapshot version validated with ESO date-collapse canonicalization (host lastHeartbeat Date hashed as {})');
    }

    const flow = selectFlow(snapshot, options.flowId);
    if (!flow.nodes?.length) {
        throw new EntrypointError('FLOW_NOT_FOUND', `Flow ${flow.id} has no worker nodes`);
    }

    /**
     * The pre-turn judgement as it will be reported — filled in per step, read by `blockStep`
     * (which is defined below the step loop's setup but may be reached before that assignment).
     */
    let preTurnJudgmentSummary: Record<string, unknown> | undefined;

    const runtime: SnapshotHostRuntime | null = findHostRuntime(snapshot, runtimeKey);
    if (!runtime) {
        throw new EntrypointError('HOST_RUNTIME_NOT_FOUND', `Runtime ${runtimeKey} is not registered in the config snapshot`);
    }

    const adapter = options.adapterOverride
        ?? createAdapter(adapterName, { env: options.env, homeDir: options.homeDir });
    const redaction: EvidenceRedaction = { prompt: options.prompt, secrets: options.authToken ? [options.authToken] : [] };

    const steps: StepReport[] = [];
    let stoppedReason = 'flow-end';
    let ok = true;

    const appendStep = async (input: {
        workerId: string | null;
        hostStep: number;
        evidence: WorkerEvidence;
        nextWorkerId?: string | null;
        warning?: string;
    }): Promise<StepReport> => {
        const outcome = input.evidence.outcome;
        const event = eventForOutcome(outcome);
        const body = buildObservationBody({
            traceId,
            runtimeKey,
            workerId: input.workerId,
            hostStep: input.hostStep,
            event,
            outcome,
            evidence: input.evidence,
        });
        let written: { created: boolean; observation: { observationId: string } } | null = null;
        let buffered = false;
        try {
            written = await observationClient.append(body);
        } catch (error) {
            if (error instanceof ObservationClientError && error.buffered) {
                buffered = true;
                warnings.push(`OBSERVATIONS_BUFFERED:${body.observationId}`);
                log(`[warn] OBSERVATIONS_BUFFERED observation=${body.observationId} (will replay later)`);
            } else {
                throw error;
            }
        }
        const step: StepReport = {
            hostStep: input.hostStep,
            ...(input.evidence.failureKind ? { failureKind: input.evidence.failureKind } : {}),
            ...(input.evidence.errorCode ? { errorCode: input.evidence.errorCode } : {}),
            workerId: input.workerId,
            adapter: input.evidence.adapter,
            model: input.evidence.model,
            modelSource: input.evidence.modelSource,
            tier: input.evidence.tier,
            outcome,
            event,
            observationId: written?.observation.observationId ?? body.observationId,
            observationCreated: written?.created ?? false,
            exitCode: input.evidence.exitCode,
            durationMs: input.evidence.durationMs,
            timedOut: input.evidence.timedOut,
            nextWorkerId: input.nextWorkerId ?? null,
        };
        if (input.evidence.effort) step.effort = input.evidence.effort;
        if (input.warning) step.warning = input.warning;
        if (buffered) step.warning = step.warning ? `${step.warning},OBSERVATIONS_BUFFERED` : 'OBSERVATIONS_BUFFERED';
        log(
            `[step ${input.hostStep}] worker=${input.workerId ?? 'n/a'} outcome=${outcome} ` +
                `observation=${step.observationId}${written && !written.created ? ' (existing)' : ''}`,
        );
        return step;
    };

    const blockStep = async (input: {
        code: string;
        message: string;
        workerId: string | null;
        hostStep: number;
        model?: string | null;
        tier?: string | null;
        judgment?: Record<string, unknown>;
        /**
         * `INV-JEV-6` — a blocked turn has no `adapter.run` and therefore never reaches the normal
         * `decision.recorded` at the end of the step. Without this the `ask` band would be the one
         * case that never leaves evidence, which is exactly the case where a human is prompted.
         */
        jev?: JevEvidence;
    }): Promise<StepReport> => {
        const evidence = buildBlockedEvidence({
            adapter: adapterName,
            model: input.model ?? null,
            tier: input.tier ?? null,
            workerId: input.workerId,
            flowId: flow.id,
            hostStep: input.hostStep,
            reason: input.code,
            detail: input.message,
            judgment: input.judgment,
            redaction,
        });
        const step = await appendStep({ workerId: input.workerId, hostStep: input.hostStep, evidence });
        if (input.jev) {
            const decisionObsId = `obs-decision-${traceId}-${input.workerId ?? 'none'}-${input.hostStep}`.slice(0, 128);
            try {
                await observationClient.append({
                    observationId: decisionObsId,
                    traceId,
                    hostId: runtimeKey.split(':')[0],
                    runtimeKey,
                    workerId: input.workerId ?? undefined,
                    event: 'decision.recorded',
                    outcome: 'BLOCKED',
                    evidence: {
                        ...(input.workerId ? { winner: input.workerId } : {}),
                        verdict: 'partial',
                        basis: `blocked ${input.code} before execution; host did not run`,
                        ...(preTurnJudgmentSummary ? { judgment: preTurnJudgmentSummary } : {}),
                        jev: input.jev,
                        schemaVersion: 1,
                    },
                    at: new Date().toISOString(),
                    idempotencyKey: `${traceId}:${input.workerId ?? 'none'}:decision:${input.hostStep}`,
                });
            } catch (error) {
                if (error instanceof ObservationClientError && error.buffered) {
                    warnings.push(`OBSERVATIONS_BUFFERED:${decisionObsId}`);
                } else {
                    warnings.push('DECISION_OBSERVATION_FAILED');
                    log(`[warn] blocked decision.recorded failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        }
        return step;
    };

    let current: WorkerSelection;
    try {
        current = selectWorker(snapshot, runtimeKey, options.workerId);
    } catch (error) {
        if (error instanceof WorkerPolicyError) {
            steps.push(
                await blockStep({
                    code: error.code,
                    message: error.message,
                    workerId: options.workerId ?? null,
                    hostStep: 1,
                    tier: null,
                }),
            );
            return finalReport(false, error.code);
        }
        throw error;
    }

    const executionMode = options.executionMode ?? 'A';
    const allowedModes = Array.isArray(current.placement?.modes) && current.placement.modes.length > 0 ? current.placement.modes : ['A', 'B'];
    if (!allowedModes.includes(executionMode)) {
        steps.push(
            await blockStep({
                code: 'MODE_NOT_ALLOWED',
                message: `Worker ${current.worker.id} is not allowed in Mode ${executionMode} (allowed: ${allowedModes.join(', ')})`,
                workerId: current.worker.id,
                hostStep: 1,
                tier: current.placement?.modelTier ?? null,
            }),
        );
        return finalReport(false, 'MODE_NOT_ALLOWED');
    }

    // G-34: whether ANY step in this turn produced a non-empty evidence packet. `turn.completed` keeps
    // its meaning — "the turn closed WITH a packet" — so a turn that touched no file is reported by
    // `turn.no_evidence` instead of silently looking like a turn that never finished.
    let turnPacketItems = 0;

    for (let hostStep = 1; hostStep <= maxSteps; hostStep += 1) {
        let resolution: ModelResolution;
        try {
            resolution = resolveModel({
                explicitModel: options.model,
                runtime,
                placement: current.placement,
                runtimeKey,
            });
        } catch (error) {
            if (error instanceof ModelUnavailableError) {
                steps.push(
                    await blockStep({
                        code: error.code,
                        message: error.message,
                        workerId: current.worker.id,
                        hostStep,
                        tier: error.tier,
                    }),
                );
                return finalReport(false, error.code);
            }
            throw error;
        }

        if (resolution.warning) log(`[warn] ${resolution.warning}: worker=${current.worker.id} model=${resolution.model}`);
        if (dryRun && options.adapter && options.adapter !== 'dry') {
            log(`[warn] --dry-run overrides --adapter ${options.adapter} with the deterministic dry adapter`);
        }

        const stepCwd = options.cwd ?? snapshot.consumer.root ?? process.cwd();

        // G-59 — retrieved knowledge, only when an operator has set a budget. `0` (the default)
        // means no request is made and the prompt below is exactly the one from before this
        // feature existed. Any failure is advisory: `retrieveKnowledge` never throws.
        const retrieveBudget = options.retrieveBudgetTokens ?? retrieveBudgetFromEnv();
        const retrieved = retrieveBudget > 0
            ? await retrieveKnowledge({
                consumerId: consumer,
                query: options.prompt,
                baseUrl: options.baseUrl,
                token: options.authToken,
                budgetTokens: retrieveBudget,
                timeoutMs: options.timeoutMs,
                fetchImpl: options.fetchImpl,
                logger: log,
            })
            : null;
        if (retrieved?.kept) log(`[info] knowledge: ${retrieved.kept} snippet(s), ${retrieved.tokens} token(s) of ${retrieveBudget}`);

        // ── Step 2 — System 1 (JEV). Runs BEFORE Step 4-PRE, and never reads its verdict. ──
        //
        // `INV-JEV-3`: the band is produced from this turn's OWN description (prompt + law refs +
        // whatever context is already in hand); the sufficiency verdict below is never an input.
        // `INV-JEV-5`: any failure leaves `jevEvidence` undefined, so nothing is reported — the
        // host does not fall back to 0.
        const jevConfig = { ...(snapshot.consumer?.jev ?? {}) };
        const jevMode: JevModeKind = jevConfig.mode === 'shadow' || jevConfig.mode === 'active' ? jevConfig.mode : 'off';
        let jevEvidence: JevEvidence | undefined;
        // W-JEV-11 — kept for the step, not just for the record: the plan may steer the prompt and
        // the risk may raise a warning.
        let jevRecon: ReconPlanReading | undefined;
        let jevRisk: RiskGuardReading | undefined;
        if (jevMode !== 'off') {
            const ref = typeof jevConfig.apiKeyRef === 'string' ? jevConfig.apiKeyRef.trim() : '';
            // `env:<NAME>` only — ESO validated the form, and the host refuses anything else rather
            // than turning a config value into a filesystem path.
            const envKey = ref.startsWith('env:') ? ref.slice(4) : '';
            const key = envKey
                ? resolveHostCredential({ envKeys: [envKey], env: options.env ?? process.env }).secret
                : null;
            // `action` is what the host can honestly describe at Step 2: the intent it is about to
            // hand System 2, who executes it, and where in the flow. It is NOT the command the
            // adapter will run (that does not exist yet) — which is exactly why `risk_guard` is
            // advisory here and the deterministic stop stays at the Step 6 write gate.
            const actionText = [
                `intent: ${options.prompt}`,
                `worker: ${current.worker.id}${current.worker.role ? ` (${current.worker.role})` : ''}`,
                `step: ${hostStep}/${maxSteps} of flow ${flow.id}`,
            ].join(' · ');
            // Boundaries the consumer config declares; stringified ids/labels only, nothing secret.
            const boundaryList = (() => {
                const policies = snapshot.consumer?.boundaries?.policies;
                if (!Array.isArray(policies)) return [] as string[];
                return policies
                    .map((policy) => (typeof policy === 'string' ? policy : JSON.stringify(policy)))
                    .filter((text): text is string => typeof text === 'string' && text.trim() !== '')
                    .slice(0, 20);
            })();
            // `INV-JEV-4` — enrich only from what this turn ALREADY holds. `enriched` is chosen
            // when there is extra context to fold in (retrieved knowledge, the worker's requirement
            // subjects); with none it stays `fast`, so a bare turn pays nothing. Neither mode
            // spawns a process or makes a request of its own: the retrieval already happened above,
            // and the requirement subjects came from the snapshot.
            const requirementSubjects = (() => {
                const shipped = snapshot.judgment?.requirements?.[current.worker.id];
                if (!Array.isArray(shipped)) return [] as string[];
                return shipped
                    .map((item) => (item && typeof item === 'object' ? String((item as any).subject ?? '') : ''))
                    .filter((subject) => subject.trim() !== '')
                    .slice(0, 20);
            })();
            const hasExtraContext = Boolean(retrieved?.block) || requirementSubjects.length > 0 || boundaryList.length > 0;
            const state = buildJevState({
                mode: options.jevStateMode ?? (hasExtraContext ? 'enriched' : 'fast'),
                query: options.prompt,
                lawRefs: existsSync(join(stepCwd, 'AGENTS.md')) ? ['AGENTS.md'] : [],
                tools: RECON_TOOLS,
                action: actionText,
                ...(requirementSubjects.length > 0 ? { collectedSubjects: requirementSubjects } : {}),
                ...(boundaryList.length > 0 ? { boundaries: boundaryList } : {}),
                ...(retrieved?.block ? { retrievedBlock: retrieved.block } : {}),
            });
            const jevResult = await evaluateJev({
                config: {
                    mode: jevMode,
                    consent: jevConfig.consent === true,
                    ...(typeof jevConfig.baseUrl === 'string' ? { baseUrl: jevConfig.baseUrl } : {}),
                    ...(typeof jevConfig.model === 'string' ? { model: jevConfig.model } : {}),
                    ...(typeof jevConfig.apiKeyRef === 'string' ? { apiKeyRef: jevConfig.apiKeyRef } : {}),
                    ...(typeof jevConfig.autoThreshold === 'number' ? { autoThreshold: jevConfig.autoThreshold } : {}),
                    ...(typeof jevConfig.confirmThreshold === 'number' ? { confirmThreshold: jevConfig.confirmThreshold } : {}),
                },
                pack: state.pack,
                apiKey: key,
                ...(options.jevFetchImpl ? { fetchImpl: options.jevFetchImpl } : {}),
                ...(options.jevTimeoutMs !== undefined ? { timeoutMs: options.jevTimeoutMs } : {}),
            });
            if (jevResult.ok) {
                jevEvidence = jevResult.evidence;
                jevRecon = jevResult.recon;
                jevRisk = jevResult.risk;
                log(`[info] jev ${jevEvidence.mode}: band=${jevEvidence.band} confidence=${jevEvidence.confidence} decision=${jevEvidence.decision} state=${state.mode}`);
                // Advisory only: a high probability that the described action is dangerous is worth
                // telling the operator about, but it does not stop the turn (INV-JEV-2).
                //
                // `active` only. In `shadow` the contract is "behaviourally identical to `off` apart
                // from what it records" — a warning is a behaviour (it surfaces in `RunReport` and
                // the CLI/UI), so shadow must not produce it. The `· risk=<p>` summary still rides in
                // `reason` from the client, which is observation data, not an effect.
                if (jevMode === 'active' && jevRisk.risk >= JEV_RISK_ADVISORY_THRESHOLD) {
                    warnings.push(`JEV_RISK_HIGH:${jevRisk.risk.toFixed(2)}`);
                    // `reason` is the only free-text field `validateJev` accepts inside `evidence.jev`
                    // (`event-contract.ts`), so the advisory rides there instead of a new field.
                    jevEvidence = {
                        ...jevEvidence,
                        reason: `${jevEvidence.reason}; risk_guard p=${jevRisk.risk.toFixed(2)} >= ${JEV_RISK_ADVISORY_THRESHOLD} (advisory, not blocking)`,
                    };
                    log(`[warn] jev risk_guard p=${jevRisk.risk.toFixed(2)} >= ${JEV_RISK_ADVISORY_THRESHOLD} (advisory only)`);
                }
            } else {
                warnings.push(`JEV_NOT_CAPTURED:${jevResult.reason}`);
                log(`[warn] jev not captured: ${jevResult.reason} (${jevResult.detail})`);
            }
        }

        // W-JEV-11 — `recon_plan` steers evidence gathering ONLY in `active`. In `shadow` the plan
        // is observed and recorded; letting it change the prompt would make shadow a silent active.
        const reconHint = jevMode === 'active' && jevRecon
            ? `System 1 suggests starting with \`${jevRecon.plan}\` for this request (p=${jevRecon.confidence.toFixed(2)}). Gather evidence that way first; do not skip the verification the worker rules require.`
            : undefined;

        const prompt = buildPrompt({
            consumerId: consumer,
            runtimeKey,
            flow,
            worker: current.worker,
            placement: current.placement,
            model: resolution.model,
            adapter: adapterName,
            userPrompt: options.prompt,
            hostStep,
            maxSteps,
            taskType: options.taskType ?? flow.taskType,
            knowledgeContext: retrieved?.block,
            ...(reconHint ? { reconHint } : {}),
        });
        log(`[step ${hostStep}/${maxSteps}] worker=${current.worker.id} model=${resolution.model} adapter=${adapterName}`);

        // Prompt request metadata only: never the prompt body. Gated by consumer observation consent/events.
        if (snapshot.consumer?.observation?.consent === true && (snapshot.consumer.observation.events ?? []).includes('prompt.submitted')) {
            try {
                await observationClient.append({
                    observationId: `obs-prompt-${traceId}-${current.worker.id}-${hostStep}`.slice(0, 128),
                    traceId,
                    hostId: runtimeKey.split(':')[0],
                    runtimeKey,
                    workerId: current.worker.id,
                    event: 'prompt.submitted',
                    outcome: 'SUBMITTED',
                    evidence: {
                        requestHash: await promptFingerprint(options.prompt),
                        conversationId: options.env?.ESO_CONVERSATION_ID || null,
                        generationId: options.env?.ESO_GENERATION_ID || null,
                        boundaryIndex: Number(options.env?.ESO_BOUNDARY_INDEX) || null,
                        requestLength: options.prompt.length,
                        userQuery: options.prompt.slice(0, 8000),
                        promptText: prompt.slice(0, 4000),
                        promptRedacted: true,
                        workerId: current.worker.id,
                        flowId: flow.id,
                        hostStep,
                        taskType: options.taskType ?? flow.taskType ?? 'build',
                        model: resolution.model,
                        adapter: adapterName,
                        modelSource: resolution.source,
                        tier: resolution.tier,
                        effort: resolution.effort ?? null,
                        context: {
                            workerId: current.worker.id,
                            role: current.worker.role ?? null,
                            layer: current.worker.layer ?? null,
                            scope: current.worker.scope ?? null,
                            capabilities: current.worker.capabilities ?? [],
                            verbs: current.worker.verbs ?? [],
                            qualityBar: current.worker.bar ?? [],
                            escalation: current.worker.escalation ?? null,
                            instructions: (current.worker.instructions ?? '').slice(0, 1200),
                        },
                    },
                    at: new Date().toISOString(),
                    idempotencyKey: `${traceId}:${current.worker.id}:prompt:${hostStep}`,
                });
            } catch (error) {
                warnings.push('PROMPT_OBSERVATION_FAILED');
                log(`[warn] prompt observation failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }

        const preStepPacketItems: EvidencePacketItem[] = [];
        let preTurnJudgment: JudgmentGateResult | null = null;

        // G-35 — the gate runs when the consumer's config says so, not only when a flag was passed.
        // `off`/absent keeps today's behaviour exactly: no call, no `sufficiency.evaluated`. A CLI
        // `--judgment-*` still wins for the single run it was given on.
        // Normalise here too: the snapshot is data, and a typo (`shadows`) must never switch a gate
        // on. ESO already clamps this when it builds the document; the host must not trust that it
        // did — same rule on both sides, and an unknown value falls through to `off`.
        const rawSwitch = options.judgment?.enforcement ?? snapshot.judgment?.enforcement;
        const judgmentSwitch: 'off' | 'shadow' | 'enforce' =
            rawSwitch === 'shadow' || rawSwitch === 'enforce' ? rawSwitch : 'off';
        const judgmentOptions = judgmentSwitch === 'off'
            ? null
            : { ...(options.judgment ?? {}), enforcement: judgmentSwitch as 'shadow' | 'enforce' };
        if (judgmentOptions) {
            const enforcement = judgmentOptions.enforcement ?? 'shadow';
            let resolvedAnswers = judgmentOptions.answers;
            if (resolvedAnswers === undefined) {
                // G-35 — when the run carries no explicit requirements, use the bar ESO shipped for
                // THIS worker. The host used to fall through to `[]` and collect only AGENTS.md while
                // the server graded against requirements it had invented; now both sides read the
                // same list, and a worker with no bar legitimately grades against nothing.
                const shipped = snapshot.judgment?.requirements?.[current.worker.id];
                const requirementsSource = judgmentOptions.requirements ?? shipped;
                const reqTargets: RequirementTarget[] = Array.isArray(requirementsSource)
                    ? requirementsSource
                          .filter((it): it is Record<string, unknown> => Boolean(it) && typeof it === 'object')
                          .map((item) => ({
                              subject: typeof item.subject === 'string' ? item.subject : '',
                              where_hint: typeof item.where_hint === 'string' ? item.where_hint : undefined,
                              source: typeof item.source === 'string' ? item.source : undefined,
                          }))
                          .filter((item) => item.subject.trim().length > 0)
                    : [];
                const lawFiles = existsSync(join(stepCwd, 'AGENTS.md')) ? ['AGENTS.md'] : [];
                const collected = collectLocalAnswers({
                    cwd: stepCwd,
                    requirements: reqTargets,
                    files: lawFiles,
                });
                resolvedAnswers = collected.answers;
                preStepPacketItems.push(...collected.packetItems);
            }
            try {
                const gate = await evaluateJudgment({
                    baseUrl: options.baseUrl,
                    consumer,
                    token: options.authToken,
                    fetchImpl: options.fetchImpl,
                    options: {
                        ...judgmentOptions,
                        answers: resolvedAnswers,
                        enforcement,
                        flowId: flow.id,
                        workerId: current.worker.id,
                        intent: options.prompt,
                        // The turn's own trace (established above), so ESO can attach the judgement to it.
                        // Not re-derivable from options.judgment — that would be a second id for the same turn.
                        traceId,
                    },
                });
                preTurnJudgment = gate;
                // Assigned HERE, before any block path: `blockStep` reports the judgement and would
                // otherwise read the previous step's summary (or nothing) on the one path that
                // exists to explain why the turn stopped.
                preTurnJudgmentSummary = {
                    level: gate.level,
                    wouldBlock: gate.wouldBlock,
                    decision: gate.decision,
                    enforcement: gate.enforcement,
                    gaps: gate.gaps,
                };
                if (gate.wouldBlock) {
                    if (enforcement === 'enforce' && gate.decision === 'block') {
                        steps.push(
                            await blockStep({
                                code: 'JUDGMENT_BLOCKED',
                                message: `Judgment blocked: ${gate.level} (${gate.totalGaps} gaps)`,
                                workerId: current.worker.id,
                                hostStep,
                                tier: resolution.tier,
                                judgment: {
                                    level: gate.level,
                                    wouldBlock: gate.wouldBlock,
                                    decision: gate.decision,
                                    enforcement: gate.enforcement,
                                    gaps: gate.gaps,
                                },
                                ...(jevEvidence ? { jev: jevEvidence } : {}),
                            }),
                        );
                        return finalReport(false, 'JUDGMENT_BLOCKED');
                    }
                    log(`[warn] judgment shadow: ${gate.level} would block (${gate.totalGaps} gaps)`);
                }
            } catch (error) {
                if (enforcement === 'enforce') {
                    steps.push(
                        await blockStep({
                            code: 'JUDGMENT_UNAVAILABLE',
                            message: error instanceof Error ? error.message : 'judgment unavailable',
                            workerId: current.worker.id,
                            hostStep,
                            tier: resolution.tier,
                        }),
                    );
                    return finalReport(false, 'JUDGMENT_UNAVAILABLE');
                }
                log(`[warn] judgment shadow unavailable: ${error instanceof Error ? error.message : String(error)}`);
            }
        }

        // `preTurnJudgmentSummary` is assigned beside the gate itself (above); when no gate ran this
        // step it must be cleared so a previous step's summary never leaks into this one's record.
        if (!judgmentOptions) preTurnJudgmentSummary = undefined;

        // ── P4: resume the provider's own session, and rebuild context only when it has to ──
        //
        // A native session already holds the earlier turns, so the default is to send just this
        // step's prompt with `--conversation`/`--resume`. The AppThread delta exists for the case
        // where that session is gone (expired, or a different host): then the context is rebuilt
        // from ESO instead of being silently lost.
        const threadId = threadIdForTrace(traceId);
        const threads = options.providerThreads === false
            ? null
            : options.providerThreads ?? new ProviderThreadStore({ env: options.env ?? process.env });
        // Off unless asked for. Threading is opt-in (`--app-thread`), because a consumer that never
        // used threads would otherwise pay two failed requests — and two warnings — on every step.
        // `options.appThreads === false` also disables it for callers that want the pre-P4 shape.
        const appThreads = options.appThreads === false || !(options.appThread || options.appThreads)
            ? null
            : options.appThreads ?? new AppThreadClient({
                baseUrl: options.baseUrl,
                consumer,
                authToken: options.authToken,
                fetchImpl: options.fetchImpl,
            });
        const existingThread = threads?.get(traceId, runtimeKey) ?? null;
        let deltaBlock = '';
        let lastKnownSeq = existingThread?.lastSyncedSeq ?? 0;
        if (appThreads) {
            try {
                const turns = await appThreads.listTurns(threadId, existingThread?.lastSyncedSeq ?? 0);
                if (turns.length) {
                    deltaBlock = renderDelta(turns);
                    lastKnownSeq = Math.max(lastKnownSeq, ...turns.map((t) => t.seq));
                }
            } catch (error) {
                // Context is an optimisation: a thread read failure must not fail the step.
                warnings.push('APP_THREAD_READ_FAILED');
                log(`[warn] app-thread read failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        // `deltaBlock` is already exactly the turns this runtime has not consumed: the read used
        // `afterSeq = lastSyncedSeq`, so a run that only ever executed here yields an empty block.
        // Gating on `existingThread` too was the bug — Host A (T1-3) → Host B (T4-5) → Host A (T6)
        // would drop T4-5 from the prompt and then advance the cursor past them, leaving Host A's
        // session permanently blind to what B did.
        const promptWithDelta = (deltaBlock
            ? buildPrompt({
                consumerId: consumer,
                runtimeKey,
                flow,
                worker: current.worker,
                placement: current.placement,
                model: resolution.model,
                adapter: adapterName,
                userPrompt: options.prompt,
                hostStep,
                maxSteps,
                taskType: options.taskType ?? flow.taskType,
                knowledgeContext: retrieved?.block,
                deltaTurns: deltaBlock,
                ...(reconHint ? { reconHint } : {}),
            })
            : prompt);

        const adapterRequest: AdapterRequest = {
            workerId: current.worker.id,
            model: resolution.model,
            ...(resolution.effort ? { effort: resolution.effort } : {}),
            prompt: promptWithDelta,
            timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            cwd: stepCwd,
            env: options.env ?? process.env,
            ...(existingThread?.nativeSessionId ? { sessionId: existingThread.nativeSessionId } : {}),
        };
        let result = await adapter.run(adapterRequest);
        let report = parseEvidenceReport(result.stdout);
        let reprompt: Record<string, unknown> | null = null;
        if (!report && options.repromptEvidence) {
            try {
                const retry = await adapter.run({
                    ...adapterRequest,
                    prompt: 'Report only the evidence from the step you just completed. Do not perform new work.\nEVIDENCE_JSON: {"tools":[],"files":[],"recon":[]}',
                });
                const retryReport = parseEvidenceReport(retry.stdout);
                if (retryReport) report = retryReport;
                reprompt = { used: true, exitCode: retry.exitCode, durationMs: retry.durationMs, reported: Boolean(retryReport) };
            } catch (error) {
                reprompt = { used: true, error: (error as Error)?.message || 'reprompt failed' };
            }
        }
        const evidence = buildEvidence({
            adapter: result.adapter,
            model: resolution.model,
            modelSource: resolution.source,
            tier: resolution.tier,
            effort: resolution.effort,
            workerId: current.worker.id,
            flowId: flow.id,
            hostStep,
            exitCode: result.exitCode,
            durationMs: result.durationMs,
            stdout: result.stdout,
            stderr: result.stderr,
            jevMode: jevEvidence?.mode ?? (jevMode !== 'off' ? jevMode : undefined),
            blocked: result.blocked,
            reason: result.reason,
            detail: result.detail,
            timedOut: result.timedOut,
            promptChars: prompt.length,
            context: {
                workerId: current.worker.id,
                role: current.worker.role ?? null,
                layer: current.worker.layer ?? null,
                scope: current.worker.scope ?? null,
                capabilities: current.worker.capabilities ?? [],
                verbs: current.worker.verbs ?? [],
                qualityBar: current.worker.bar ?? [],
                escalation: current.worker.escalation ?? null,
                instructions: (current.worker.instructions ?? '').slice(0, 1200),
            },
            routing: {
                adapter: adapterName,
                model: resolution.model,
                modelSource: resolution.source,
                tier: resolution.tier,
                effort: resolution.effort ?? null,
                taskType: options.taskType ?? flow.taskType ?? 'build',
            },
            tools: report?.tools ?? [],
            files: report?.files ?? [],
            recon: report?.recon ?? [],
            reprompt: reprompt ?? undefined,
            ...(preTurnJudgmentSummary ? { judgment: preTurnJudgmentSummary } : {}),
            redaction,
        });

        // ── P4: persist what this step taught us, for the NEXT host or a later resume ──
        //
        // The session id is captured from the run itself (`--output-format json`), never guessed:
        // binding a trace to an invented id would resume somebody else's conversation. A failure
        // here is a warning, not a step failure — the work already happened.
        if (threads && result.sessionId) {
            try {
                const previous = threads.get(traceId, runtimeKey);
                if (!previous || previous.nativeSessionId !== result.sessionId) {
                    threads.setSession(traceId, runtimeKey, result.sessionId);
                }
            } catch (error) {
                warnings.push('PROVIDER_THREAD_WRITE_FAILED');
                log(`[warn] provider thread write failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (appThreads) {
            try {
                // Upsert first: a first turn against an unknown thread is a 404 (P2.3 contract).
                await appThreads.upsertThread(threadId, { traceId, runtimeKey });
                // Host-issued seq continues from what we already know; the server dedupes on
                // (threadId, seq), so a replayed step lands on the same row instead of a new one.
                const nextSeq = lastKnownSeq + 1;
                await appThreads.appendTurn(threadId, {
                    seq: nextSeq,
                    // ESO validates this on every append; omitting it is a 422, not a defaulted field.
                    runtimeKey,
                    workerId: current.worker.id,
                    model: resolution.model,
                    outcome: evidence.outcome,
                    resultSummary: `${current.worker.id} ${evidence.outcome}`,
                });
                lastKnownSeq = nextSeq;
                if (threads && threads.get(traceId, runtimeKey)) {
                    threads.markSynced(traceId, runtimeKey, nextSeq);
                }
            } catch (error) {
                warnings.push('APP_THREAD_WRITE_FAILED');
                log(`[warn] app-thread write failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }

        const edge = evidence.outcome === 'PASS' ? nextEdge(flow, current.worker.id, evidence.outcome) : null;
        let nextWorkerId: string | null = null;
        let nextSelection: WorkerSelection | null = null;
        if (edge && hostStep < maxSteps) {
            try {
                nextSelection = selectWorkerById(snapshot, runtimeKey, edge.to);
                nextWorkerId = edge.to;
            } catch (error) {
                if (!(error instanceof WorkerPolicyError)) throw error;
                nextWorkerId = edge.to;
            }
        }

        const step = await appendStep({
            workerId: current.worker.id,
            hostStep,
            evidence,
            nextWorkerId: nextSelection ? edge?.to ?? null : null,
            warning: resolution.warning,
        });
        steps.push(step);

        // Collect verified local file artifacts from pre-step checks, report.files, and stdout citations.
        const packetById = new Map<string, EvidencePacketItem>();
        for (const item of preStepPacketItems) {
            packetById.set(item.id, item);
        }
        const reportedPaths = (report?.files ?? []).map((entry) => entry.path).filter(Boolean);
        const citedPaths = extractCitedFilePaths(result.stdout, stepCwd);
        const postCandidatePaths = [...new Set([...reportedPaths, ...citedPaths])];
        if (postCandidatePaths.length > 0) {
            const postCollected = collectLocalAnswers({ cwd: stepCwd, files: postCandidatePaths });
            for (const item of postCollected.packetItems) {
                const existing = packetById.get(item.id);
                packetById.set(item.id, existing?.requirementId ? { ...item, requirementId: existing.requirementId } : item);
            }
        }
        const packetItems = [...packetById.values()];
        turnPacketItems += packetItems.length;
        const verifiedRelativePaths = packetItems.map((item) => item.id);
        const workerRole = typeof current.worker.role === 'string' && current.worker.role.trim()
            ? current.worker.role.trim()
            : undefined;
        const contractActor = {
            kind: 'host' as const,
            id: current.worker.id,
            ...(workerRole ? { role: workerRole } : {}),
        };

        if (packetItems.length > 0) {
            const packetObsId = `obs-packet-${traceId}-${current.worker.id}-${hostStep}`.slice(0, 128);
            const combinedSha256 = computePacketHash(packetItems);
            try {
                await observationClient.append({
                    observationId: packetObsId,
                    traceId,
                    hostId: runtimeKey.split(':')[0],
                    runtimeKey,
                    workerId: current.worker.id,
                    event: 'evidence.packet',
                    outcome: evidence.outcome,
                    evidence: {
                        items: packetItems,
                        hash: combinedSha256,
                        actor: contractActor,
                        schemaVersion: 1,
                    },
                    at: new Date().toISOString(),
                    idempotencyKey: `${traceId}:${current.worker.id}:evidence-packet:${hostStep}`,
                });
            } catch (error) {
                if (error instanceof ObservationClientError && error.buffered) {
                    warnings.push(`OBSERVATIONS_BUFFERED:${packetObsId}`);
                } else {
                    warnings.push('EVIDENCE_PACKET_OBSERVATION_FAILED');
                    log(`[warn] evidence.packet observation failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        }

        const emitContractObservations = executionMode !== 'B' || Boolean(options.judgment) || packetItems.length > 0 || Boolean(jevEvidence);
        if (emitContractObservations) {
            const actionObsId = `obs-action-${traceId}-${current.worker.id}-${hostStep}`.slice(0, 128);
            try {
                await observationClient.append({
                    observationId: actionObsId,
                    traceId,
                    hostId: runtimeKey.split(':')[0],
                    runtimeKey,
                    workerId: current.worker.id,
                    event: 'action.recorded',
                    outcome: evidence.outcome,
                    evidence: {
                        tool: adapterName,
                        outcome: evidence.outcome,
                        files: verifiedRelativePaths,
                        actor: contractActor,
                        schemaVersion: 1,
                    },
                    at: new Date().toISOString(),
                    idempotencyKey: `${traceId}:${current.worker.id}:action:${hostStep}`,
                });
            } catch (error) {
                if (error instanceof ObservationClientError && error.buffered) {
                    warnings.push(`OBSERVATIONS_BUFFERED:${actionObsId}`);
                } else {
                    warnings.push('ACTION_OBSERVATION_FAILED');
                    log(`[warn] action.recorded observation failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            }

            const decisionObsId = `obs-decision-${traceId}-${current.worker.id}-${hostStep}`.slice(0, 128);
            const decisionVerdict: 'allow' | 'deny' | 'partial' =
                evidence.outcome !== 'PASS'
                    ? 'deny'
                    : preTurnJudgment?.wouldBlock
                        ? 'partial'
                        : 'allow';
            const decisionBasis = preTurnJudgment
                ? `pre-turn judgment ${preTurnJudgment.level} (${preTurnJudgment.enforcement}, ${preTurnJudgment.totalGaps} gaps); host ${evidence.outcome}`
                : `host ${adapterName} ${evidence.outcome} (exit=${result.exitCode ?? 'n/a'})`;
            const normalizedGaps =
                decisionVerdict === 'partial' && preTurnJudgment && preTurnJudgment.gaps.length > 0
                    ? normalizeJudgmentGaps(preTurnJudgment.gaps, preTurnJudgment.level)
                    : [];
            try {
                await observationClient.append({
                    observationId: decisionObsId,
                    traceId,
                    hostId: runtimeKey.split(':')[0],
                    runtimeKey,
                    workerId: current.worker.id,
                    event: 'decision.recorded',
                    outcome: evidence.outcome,
                    evidence: {
                        winner: current.worker.id,
                        verdict: decisionVerdict,
                        basis: decisionBasis,
                        latencyMs: Math.max(0, Math.round(result.durationMs)),
                        actor: contractActor,
                        ...(preTurnJudgmentSummary ? { judgment: preTurnJudgmentSummary } : {}),
                        ...(normalizedGaps.length > 0 ? { gaps: normalizedGaps } : {}),
                        // Step 2b — present only when System 1 actually answered (`INV-JEV-5`).
                        ...(jevEvidence ? { jev: jevEvidence } : {}),
                        schemaVersion: 1,
                    },
                    at: new Date().toISOString(),
                    idempotencyKey: `${traceId}:${current.worker.id}:decision:${hostStep}`,
                });
            } catch (error) {
                if (error instanceof ObservationClientError && error.buffered) {
                    warnings.push(`OBSERVATIONS_BUFFERED:${decisionObsId}`);
                } else {
                    warnings.push('DECISION_OBSERVATION_FAILED');
                    log(`[warn] decision.recorded observation failed: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        }

        if (evidence.outcome !== 'PASS') {
            ok = false;
            stoppedReason = evidence.outcome;
            break;
        }
        if (!edge) {
            stoppedReason = 'flow-end';
            break;
        }
        if (hostStep >= maxSteps) {
            stoppedReason = 'max-steps';
            break;
        }
        if (!nextSelection) {
            steps.push(
                await blockStep({
                    code: 'WORKER_NOT_PLACED',
                    message: `Flow edge ${current.worker.id} --${evidence.outcome}--> ${edge.to} cannot be placed on runtime ${runtimeKey}`,
                    workerId: edge.to,
                    hostStep: hostStep + 1,
                }),
            );
            ok = false;
            stoppedReason = 'next-worker-unavailable';
            break;
        }
        current = nextSelection;
    }

    await emitTurnClosure();

    return finalReport(ok, stoppedReason);

    /**
     * G-34 — record that the turn ENDED, on both paths.
     *
     * Before this, a turn that produced no evidence packet emitted nothing after its worker steps, so on
     * real FinESO traffic only 7 of 134 prompts ever showed a `turn.completed` (5.2 %): 118 turns did
     * their work and left no record that they had finished. That is why P7 measured 3.3 % evidence
     * coverage — the denominator was losing the turns, not the numerator.
     *
     * Operator ruling (2026-11-29): keep `turn.completed` meaning "closed WITH a packet", and give the
     * other path its own event. So:
     *   packet > 0  -> `turn.completed`   (unchanged meaning, still emitted for turns that have one)
     *   packet == 0 -> `turn.no_evidence` (new: the turn closed, it simply produced no file evidence)
     *
     * Never throws: a closure record must not turn a finished turn into a failed one.
     */
    async function emitTurnClosure(): Promise<void> {
        if (!options.judgment && executionMode === 'B') return;
        const closedWithPacket = turnPacketItems > 0;
        const event = closedWithPacket ? 'turn.completed' : 'turn.no_evidence';
        const observationId = `obs-${closedWithPacket ? 'turn' : 'turn-noev'}-${traceId}`.slice(0, 128);
        try {
            await observationClient.append({
                observationId,
                traceId,
                hostId: runtimeKey.split(':')[0],
                runtimeKey,
                // A turn closure belongs to no single worker.
                event,
                outcome: ok ? 'PASS' : stoppedReason,
                evidence: {
                    steps: steps.length,
                    stoppedReason,
                    packetItems: turnPacketItems,
                    ok,
                    schemaVersion: 1,
                },
                at: new Date().toISOString(),
                idempotencyKey: `${traceId}:${event}:closure`,
            });
        } catch (error) {
            if (error instanceof ObservationClientError && error.buffered) {
                warnings.push(`OBSERVATIONS_BUFFERED:${observationId}`);
            } else {
                warnings.push('TURN_CLOSURE_OBSERVATION_FAILED');
                log(`[warn] ${event} observation failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    function finalReport(reportOk: boolean, reason: string): RunReport {
        return {
            ok: reportOk,
            traceId,
            consumer,
            runtimeKey,
            auth: authKind,
            flowId: flow.id,
            adapter: adapterName,
            dryRun,
            maxSteps,
            snapshotVersion: snapshot.version,
            snapshotVersionValid: validation.ok,
            steps,
            stoppedReason: reason,
            warnings,
            snapshotSource: configClient.lastSource === 'cache' ? 'cache' : 'network',
            jevMode: snapshot.consumer?.jev?.mode === 'shadow' || snapshot.consumer?.jev?.mode === 'active'
                ? snapshot.consumer.jev.mode
                : 'off',
        };
    }
}
