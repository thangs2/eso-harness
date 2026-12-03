/**
 * Mode B dispatch orchestration (host A side).
 *
 *   snapshot (ESO, read-only) -> worker/placement check -> remote runtime + remoteUrl
 *   -> signed job envelope -> remote host B -> signed result -> local observation
 *      (event worker.remote.completed / worker.remote.failed, evidence.remoteObservationId)
 *
 * ESO never dispatches, queues or runs anything: A and B each append their own observations.
 */

import { ConfigClient, ConfigClientError, findHostRuntime, splitRuntimeKey, validateSnapshotVersion } from '../config-client';
import type { ConfigSnapshot, FetchLike, SnapshotFlow } from '../config-client';
import { entryWorkerId } from '../flow-engine';
import { FALLBACK_WORKER_ID, findPlacement, findWorker, placementAllows } from '../worker-policy';
import { ObservationClient, ObservationClientError } from '../observation-client';
import { dispatchRemote, RemoteClientError } from './client';
import { listPendingFor, MailboxTransportError, postJobToMailbox, signatureMatches } from './mailbox-transport';
import type { MailboxTransportOptions } from './mailbox-transport';
import { createNonce, EnvelopeError } from './envelope';
import type { JobEnvelope, RemoteOutcome, ResultEnvelope, WorkspaceRef } from './envelope';
import type { AuthKind } from '../entrypoint';
import type { AdapterName } from '../adapters/types';

export const DEFAULT_DISPATCH_TIMEOUT_MS = 15 * 60 * 1000;

export type DispatchErrorCode =
    | 'INVALID_RUNTIME_KEY'
    | 'SNAPSHOT_VERSION_MISMATCH'
    | 'SNAPSHOT_CACHE_MISSING'
    | 'SNAPSHOT_CACHE_INVALID'
    | 'SNAPSHOT_CACHE_SCOPE_MISMATCH'
    | 'SNAPSHOT_CACHE_STALE'
    | 'FLOW_NOT_FOUND'
    | 'WORKER_NOT_FOUND'
    | 'WORKER_NOT_PLACED'
    | 'REMOTE_RUNTIME_NOT_FOUND'
    | 'REMOTE_URL_MISSING'
    | 'REMOTE_URL_INVALID'
    | 'WORKSPACE_REF_MISSING'
    | 'DISPATCH_FAILED';

export class DispatchError extends Error {
    readonly code: DispatchErrorCode;
    readonly detail?: string;
    readonly localObservationId: string | null;

    constructor(code: DispatchErrorCode, message: string, detail?: string, localObservationId: string | null = null) {
        super(message);
        this.name = 'DispatchError';
        this.code = code;
        this.detail = detail;
        this.localObservationId = localObservationId;
    }
}

export interface DispatchOptions {
    baseUrl: string;
    authToken?: string;
    authKind?: AuthKind;
    consumer: string;
    fromRuntimeKey: string;
    toRuntimeKey: string;
    prompt: string;
    flowId?: string;
    workerId?: string;
    adapter?: AdapterName;
    dryRun?: boolean;
    model?: string;
    maxSteps?: number;
    timeoutMs?: number;
    remoteTimeoutMs?: number;
    /** Overrides snapshot `remoteUrl` (P4 ESO config may not be live yet). */
    remoteUrl?: string;
    remoteToken: string;
    workspaceRepo?: string;
    workspaceBranch?: string;
    workspaceCommit?: string;
    traceId?: string;
    taskType?: string;
    /** Unique per worker step; defaults to traceId for compatibility. */
    jobId?: string;
    /** Monotonic positive integer dispatch id; defaults to 1 for one-shot dispatch. */
    dispatchId?: number;
    /**
     * `P3`: carry the envelope through the ESO passive mailbox instead of a direct `POST /jobs`,
     * so host B does not need to be dialable (NAT).
     */
    viaMailbox?: boolean;
    /**
     * With `viaMailbox`: wait for the signed result before returning (default true). `false` returns
     * as soon as ESO accepts the job, for callers that resume later.
     */
    wait?: boolean;
    /** Poll interval while waiting for the mailbox result. */
    mailboxPollMs?: number;
    /** ISO-8601 deadline; defaults to now + remoteTimeoutMs. */
    deadlineAt?: string;
    /** ESO fetch seam (snapshot + observations). */
    fetchImpl?: FetchLike;
    /** Remote transport fetch seam (defaults to the real fetch). */
    remoteFetchImpl?: FetchLike;
    remoteTls?: { ca?: string; cert?: string; key?: string; rejectUnauthorized?: boolean };
    sleepImpl?: (ms: number) => Promise<void>;
    /** Offline mode: config must come from the local snapshot cache. */
    offline?: boolean;
    cacheDir?: string;
    bufferDir?: string;
    log?: (line: string) => void;
}

export interface DispatchReport {
    ok: boolean;
    /** `--via mailbox --no-wait`: the job is queued and no outcome exists yet. */
    pending?: boolean;
    mailboxMsgId?: string;
    jobId: string;
    fromRuntimeKey: string;
    toRuntimeKey: string;
    remoteUrl: string;
    remoteHttpStatus: number;
    outcome: RemoteOutcome;
    failureKind?: 'INFRA' | 'VERDICT';
    errorCode?: string;
    remoteObservationId: string | null;
    localObservationId: string | null;
    localObservationCreated: boolean;
    workerId: string;
    flowId: string;
    snapshotVersion: string;
    snapshotVersionValid: boolean;
    snapshotSource: 'network' | 'cache';
    /** Model resolved by host B (tier map / default / explicit). */
    model: string | null;
    modelSource: string | null;
    effort: string | null;
    tier: string | null;
    transportDurationMs: number;
    durationMs: number;
    /** Non-fatal hardening warnings (cache fallback, buffered observations, tier gaps). */
    warnings: string[];
}

function fail(code: DispatchErrorCode, message: string, detail?: string): never {
    throw new DispatchError(code, message, detail);
}

function selectFlow(snapshot: ConfigSnapshot, requestedFlowId?: string): SnapshotFlow {
    const flow = snapshot.flow;
    if (!flow) fail('FLOW_NOT_FOUND', 'config snapshot has no published flow');
    const requested = (requestedFlowId ?? '').trim();
    if (requested && requested !== flow.id) {
        fail('FLOW_NOT_FOUND', `requested flow ${requested} is not the published flow (${flow.id})`);
    }
    return flow;
}

function selectRemoteWorkerId(snapshot: ConfigSnapshot, flow: SnapshotFlow, requested?: string): string {
    const explicit = (requested ?? '').trim();
    const workerId = explicit || entryWorkerId(flow) || FALLBACK_WORKER_ID;
    const worker = findWorker(snapshot, workerId);
    if (!worker) fail('WORKER_NOT_FOUND', `worker not found in config snapshot: ${workerId}`);
    if (worker.status && worker.status !== 'active') {
        fail('WORKER_NOT_FOUND', `worker ${workerId} is not active (status=${worker.status})`);
    }
    return workerId;
}

function validateRemoteUrl(value: string | null | undefined): string {
    const raw = (value ?? '').trim();
    if (!raw) fail('REMOTE_URL_MISSING', 'no remoteUrl: pass --remote-url or register it on the target host runtime');
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        fail('REMOTE_URL_INVALID', `remoteUrl is not a valid URL: ${raw}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        fail('REMOTE_URL_INVALID', `remoteUrl must be http(s): ${url.protocol}`);
    }
    return raw.replace(/\/+$/, '');
}

function sanitizeIdPart(value: string): string {
    return (value || 'unknown').replace(/[^a-zA-Z0-9_.-]/g, '-');
}

function remoteObservationIdFor(fromRuntimeKey: string, toRuntimeKey: string, jobId: string): string {
    return `obs-remote-${sanitizeIdPart(fromRuntimeKey)}-${sanitizeIdPart(toRuntimeKey)}-${sanitizeIdPart(jobId)}`;
}

function remoteIdempotencyKeyFor(fromRuntimeKey: string, toRuntimeKey: string, jobId: string): string {
    return `${jobId}:remote:${fromRuntimeKey}->${toRuntimeKey}`;
}

function hostIdOf(runtimeKey: string): string {
    try {
        return splitRuntimeKey(runtimeKey).hostId;
    } catch {
        return runtimeKey.split(':')[0] ?? runtimeKey;
    }
}

interface LocalObservationInput {
    fromRuntimeKey: string;
    toRuntimeKey: string;
    jobId: string;
    traceId: string;
    workerId: string;
    outcome: RemoteOutcome;
    event: string;
    evidence: Record<string, unknown>;
}

async function writeLocalObservation(
    client: ObservationClient,
    input: LocalObservationInput,
): Promise<{ observationId: string; created: boolean }> {
    const written = await client.append({
        observationId: remoteObservationIdFor(input.fromRuntimeKey, input.toRuntimeKey, input.jobId),
        traceId: input.traceId,
        hostId: hostIdOf(input.fromRuntimeKey),
        runtimeKey: input.fromRuntimeKey,
        workerId: input.workerId,
        event: input.event,
        outcome: input.outcome,
        evidence: input.evidence,
        at: new Date().toISOString(),
        idempotencyKey: remoteIdempotencyKeyFor(input.fromRuntimeKey, input.toRuntimeKey, input.jobId),
    });
    return { observationId: written.observation.observationId, created: written.created };
}

/**
 * `--via mailbox` with waiting: post the signed job, then poll until the signed result for this
 * `(traceId, dispatchId)` appears or the envelope's `deadlineAt` passes.
 *
 * The shape returned matches `dispatchRemote` so the rest of `runDispatch` (observation, report)
 * is unchanged: ESO is only a transport here.
 */
async function dispatchViaMailbox(
    job: JobEnvelope,
    mailbox: MailboxTransportOptions,
): Promise<Awaited<ReturnType<typeof dispatchRemote>>> {
    const startedAt = Date.now();
    const posted = await postJobToMailbox(job, mailbox);
    const deadlineAt = job.deadlineAt;
    const deadlineMs = Date.parse(deadlineAt);
    const pollMs = Math.max(50, mailbox.pollMs ?? 1000);
    const sleep = mailbox.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const traceId = job.traceId ?? job.jobId;

    for (;;) {
        const messages = await listPendingFor(mailbox.fromRuntimeKey, mailbox);
        const candidate = messages.find(
            (item) => item.kind === 'result'
                && item.traceId === traceId
                && Number(item.dispatchId) === job.dispatchId
                && item.fromRuntimeKey === job.toRuntimeKey,
        );
        if (candidate) {
            // Verify here: ESO never held the secret, so a tampered envelope must fail this check.
            const { verifyResultSignature } = await import('./envelope');
            const result = await verifyResultSignature(candidate.signedEnvelope, mailbox.secret);
            if (!signatureMatches(String(result.jobId), String(job.jobId))) {
                throw new MailboxTransportError(
                    'MAILBOX_RESULT_MISMATCH',
                    `mailbox result jobId ${result.jobId} does not match dispatched job ${job.jobId}`,
                );
            }
            return {
                job,
                result,
                signed: candidate.signedEnvelope as any,
                endpoint: `mailbox://${job.toRuntimeKey}`,
                httpStatus: 202,
                durationMs: Date.now() - startedAt,
            };
        }
        if (Date.now() >= deadlineMs) {
            throw new MailboxTransportError(
                'MAILBOX_TIMEOUT',
                `no mailbox result for dispatch ${job.dispatchId} before ${deadlineAt}`,
            );
        }
        await sleep(pollMs);
    }
}

export async function runDispatch(options: DispatchOptions): Promise<DispatchReport> {
    const log = options.log ?? (() => undefined);
    const startedAt = Date.now();

    try {
        splitRuntimeKey(options.fromRuntimeKey);
        splitRuntimeKey(options.toRuntimeKey);
    } catch (error) {
        fail('INVALID_RUNTIME_KEY', error instanceof Error ? error.message : String(error));
    }
    if (options.fromRuntimeKey === options.toRuntimeKey) {
        fail('INVALID_RUNTIME_KEY', 'fromRuntimeKey and toRuntimeKey must differ');
    }
    if (!options.remoteToken || options.remoteToken.trim().length < 8) {
        fail('DISPATCH_FAILED', 'ESO_REMOTE_TOKEN is required for Mode B dispatch (min 8 characters)');
    }

    const configClient = new ConfigClient({
        baseUrl: options.baseUrl,
        consumer: options.consumer,
        runtimeKey: options.fromRuntimeKey,
        token: options.authToken,
        fetchImpl: options.fetchImpl,
        cacheDir: options.cacheDir,
        offline: options.offline,
    });
    const observationClient = new ObservationClient({
        baseUrl: options.baseUrl,
        consumer: options.consumer,
        token: options.authToken,
        fetchImpl: options.fetchImpl,
        sleepImpl: options.sleepImpl,
        cacheDir: options.cacheDir,
        bufferDir: options.bufferDir,
    });
    const warnings: string[] = [];

    try {
        const flushed = await observationClient.flushBuffer();
        if (flushed.flushed > 0) warnings.push(`OBSERVATIONS_FLUSHED:${flushed.flushed}`);
        if (flushed.remaining > 0) warnings.push(`OBSERVATIONS_FLUSH_REMAINING:${flushed.remaining}`);
    } catch {
        warnings.push('OBSERVATIONS_FLUSH_FAILED');
    }

    let snapshot: ConfigSnapshot;
    try {
        snapshot = await configClient.getSnapshot();
    } catch (error) {
        if (error instanceof ConfigClientError && error.code.startsWith('SNAPSHOT_CACHE_')) {
            fail(error.code as DispatchErrorCode, error.message);
        }
        fail('DISPATCH_FAILED', `cannot read config snapshot: ${error instanceof Error ? error.message : String(error)}`);
    }
    const validation = await validateSnapshotVersion(snapshot);
    if (!validation.ok) {
        fail('SNAPSHOT_VERSION_MISMATCH', `config snapshot failed validation: ${validation.reason ?? 'unknown'}`);
    }
    if (configClient.lastSource === 'cache') {
        warnings.push(`SNAPSHOT_CACHE_USED:ageMs=${configClient.lastCacheAgeMs ?? 0}`);
        log(`[warn] SNAPSHOT_CACHE_USED ageMs=${configClient.lastCacheAgeMs ?? 0} (using cached config snapshot)`);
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

    const flow = selectFlow(snapshot, options.flowId);
    const workerId = selectRemoteWorkerId(snapshot, flow, options.workerId);

    const placement = findPlacement(snapshot, workerId);
    if (!placement) fail('WORKER_NOT_PLACED', `no host placement configured for worker: ${workerId}`);
    if (!placementAllows(placement, options.toRuntimeKey)) {
        fail(
            'WORKER_NOT_PLACED',
            `worker ${workerId} is not placed on target runtime ${options.toRuntimeKey} ` +
                `(allowed: ${(placement.allowedHosts ?? []).join(', ') || 'none'})`,
        );
    }

    const toRuntime = findHostRuntime(snapshot, options.toRuntimeKey);
    if (!toRuntime) fail('REMOTE_RUNTIME_NOT_FOUND', `target runtime ${options.toRuntimeKey} is not registered in the snapshot`);

    // A mailbox dispatch exists precisely because host B is not dialable, so a missing `remoteUrl`
    // is NOT an error on that path — requiring it would make `--via-mailbox` unusable behind NAT.
    const remoteUrl = options.viaMailbox
        ? String(options.remoteUrl ?? toRuntime.remoteUrl ?? '')
        : validateRemoteUrl(options.remoteUrl ?? toRuntime.remoteUrl ?? null);

    const workspaceRepo = (options.workspaceRepo ?? snapshot.consumer.root ?? '').trim();
    if (!workspaceRepo) fail('WORKSPACE_REF_MISSING', 'no workspace repo: pass --workspace-repo (consumer.root is empty)');
    const workspaceRef: WorkspaceRef = { repo: workspaceRepo };
    if (options.workspaceBranch) workspaceRef.branch = options.workspaceBranch;
    if (options.workspaceCommit) workspaceRef.commit = options.workspaceCommit;

    const jobId = (options.jobId ?? options.traceId ?? crypto.randomUUID()).trim();
    const traceId = (options.traceId ?? jobId).trim();
    if (!jobId) fail('INVALID_RUNTIME_KEY', 'traceId/jobId must not be empty');
    const timeoutMs = options.remoteTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
    const dispatchId = options.dispatchId ?? 1;
    const deadlineAt = options.deadlineAt ?? new Date(Date.now() + timeoutMs).toISOString();

    const job: JobEnvelope = {
        jobId,
        dispatchId,
        deadlineAt,
        fromRuntimeKey: options.fromRuntimeKey,
        toRuntimeKey: options.toRuntimeKey,
        workspaceRef,
        workerId,
        flowId: flow.id,
        prompt: options.prompt,
        policy: {
            adapter: options.adapter ?? 'dry',
            dryRun: Boolean(options.dryRun),
            ...(options.model ? { model: options.model } : {}),
            ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}),
            ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        },
        modelTier: placement.modelTier ?? 'unspecified',
        evidenceRequirements: {},
        createdAt: new Date().toISOString(),
        nonce: createNonce(),
        ...(options.traceId ? { traceId } : {}),
        ...(options.taskType ? { taskType: options.taskType } : {}),
    };

    log(
        `[dispatch] job=${jobId} ${options.fromRuntimeKey} -> ${options.toRuntimeKey} worker=${workerId} ` +
            `adapter=${job.policy.adapter}${job.policy.dryRun ? ' dry-run' : ''} remote=${remoteUrl}`,
    );

    // `P3`: the same envelope, carried by the ESO mailbox rather than a direct POST to host B.
    // ESO stores and routes it; host B verifies on pickup and A verifies the result here.
    const mailboxOptions = {
        baseUrl: options.baseUrl,
        consumer: options.consumer,
        authToken: String(options.authToken ?? ''),
        secret: options.remoteToken,
        fromRuntimeKey: options.fromRuntimeKey,
        fetchImpl: options.fetchImpl,
        sleepImpl: options.sleepImpl,
        pollMs: options.mailboxPollMs,
        log,
    };
    if (options.viaMailbox && options.wait === false) {
        if (!options.authToken) fail('DISPATCH_FAILED', 'via mailbox requires a host token (ESO_HOST_TOKEN)');
        let posted: Awaited<ReturnType<typeof postJobToMailbox>>;
        try {
            posted = await postJobToMailbox(job, mailboxOptions);
        } catch (error) {
            const detail = error instanceof MailboxTransportError ? `${error.code}: ${error.message}` : String(error);
            fail('DISPATCH_FAILED', `mailbox dispatch failed: ${detail}`);
        }
        log(`[dispatch] job=${jobId} queued in mailbox msg=${posted.msgId} (no-wait)`);
        // No outcome exists yet: `pending: true` tells the caller to resume instead of reading `ok`
        // as a verdict. `flow-orchestrate` keeps the default (wait) for exactly this reason.
        return {
            ok: true,
            pending: true,
            jobId,
            fromRuntimeKey: options.fromRuntimeKey,
            toRuntimeKey: options.toRuntimeKey,
            remoteUrl: '',
            remoteHttpStatus: posted.httpStatus,
            outcome: 'PASS',
            remoteObservationId: null,
            localObservationId: null,
            localObservationCreated: false,
            workerId,
            flowId: flow.id,
            snapshotVersion: snapshot.version,
            snapshotVersionValid: validation.ok,
            snapshotSource: configClient.lastSource === 'cache' ? 'cache' : 'network',
            model: null,
            modelSource: null,
            effort: null,
            tier: null,
            transportDurationMs: 0,
            durationMs: Date.now() - startedAt,
            warnings: [...warnings, `MAILBOX_QUEUED:${posted.msgId}`, `MAILBOX_DISPATCH_ID:${job.dispatchId}`],
            mailboxMsgId: posted.msgId,
        } as DispatchReport;
    }

    let dispatched: Awaited<ReturnType<typeof dispatchRemote>>;
    try {
        dispatched = options.viaMailbox
            ? await dispatchViaMailbox(job, mailboxOptions)
            : await dispatchRemote(job, {
                endpoint: remoteUrl,
                secret: options.remoteToken,
                timeoutMs: options.remoteTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS,
                fetchImpl: options.remoteFetchImpl,
                tls: options.remoteTls,
            });
    } catch (error) {
        const code = error instanceof RemoteClientError || error instanceof EnvelopeError ? error.code : 'DISPATCH_FAILED';
        const detail = error instanceof RemoteClientError ? (error.serverCode ?? error.code) : code;
        const message = error instanceof Error ? error.message : String(error);
        log(`[dispatch] job=${jobId} failed: ${code}`);
        let localObservationId: string | null = null;
        try {
            const written = await writeLocalObservation(observationClient, {
                fromRuntimeKey: options.fromRuntimeKey,
                toRuntimeKey: options.toRuntimeKey,
                jobId,
                traceId,
                workerId,
                outcome: 'BLOCKED',
                event: 'worker.remote.failed',
                evidence: {
                    outcome: 'BLOCKED',
                    remoteRuntimeKey: options.toRuntimeKey,
                    remoteJobId: jobId,
                    failureKind: 'INFRA',
                    errorCode: code,
                    workerId,
                    adapter: job.policy.adapter,
                    errorMessage: message.slice(0, 500),
                },
            });
            localObservationId = written.observationId;
        } catch (observationError) {
            if (observationError instanceof ObservationClientError && observationError.buffered) {
                localObservationId = observationError.observationId ?? null;
                warnings.push(`OBSERVATIONS_BUFFERED:${localObservationId ?? jobId}`);
            }
            // Observation write failed too: the dispatch error is still the primary failure.
        }
        throw new DispatchError('DISPATCH_FAILED', message, detail, localObservationId);
    }

    const { result, httpStatus, durationMs: transportDurationMs } = dispatched;
    if (result.remoteRuntimeKey !== options.toRuntimeKey) {
        fail(
            'DISPATCH_FAILED',
            `remote result came from ${result.remoteRuntimeKey}, expected ${options.toRuntimeKey}`,
        );
    }

    const ok = result.ok && result.outcome === 'PASS';
    const event = ok ? 'worker.remote.completed' : 'worker.remote.failed';
    let localObservationId: string | null = null;
    let localObservationCreated = false;
    try {
        const written = await writeLocalObservation(observationClient, {
            fromRuntimeKey: options.fromRuntimeKey,
            toRuntimeKey: options.toRuntimeKey,
            jobId,
            traceId,
            workerId,
            outcome: result.outcome,
            event,
            evidence: {
                outcome: result.outcome,
                remoteRuntimeKey: result.remoteRuntimeKey,
                remoteObservationId: result.observationId,
                remoteJobId: result.jobId,
                ...(result.evidence.failureKind ? { failureKind: result.evidence.failureKind } : {}),
                ...(result.evidence.errorCode ? { errorCode: result.evidence.errorCode } : {}),
                workerId: result.evidence.workerId,
                adapter: result.evidence.adapter,
                model: result.evidence.model,
                ...(result.evidence.modelSource ? { modelSource: result.evidence.modelSource } : {}),
                ...(result.evidence.tier !== undefined ? { tier: result.evidence.tier } : {}),
                ...(result.evidence.effort ? { effort: result.evidence.effort } : {}),
                exitCode: result.evidence.exitCode,
                durationMs: result.evidence.durationMs,
                timedOut: result.evidence.timedOut ?? false,
                transportDurationMs,
                ...(result.evidence.errorCode ? { reason: result.evidence.errorCode } : {}),
            },
        });
        localObservationId = written.observationId;
        localObservationCreated = written.created;
    } catch (error) {
        if (error instanceof ObservationClientError && error.buffered) {
            localObservationId = error.observationId ?? null;
            localObservationCreated = false;
            warnings.push(`OBSERVATIONS_BUFFERED:${localObservationId ?? jobId}`);
            log(`[warn] OBSERVATIONS_BUFFERED local observation ${localObservationId ?? jobId}`);
        } else {
            fail(
                'DISPATCH_FAILED',
                `remote job ${jobId} finished (${result.outcome}) but the local observation could not be written: ` +
                    `${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    const remoteWarning = result.evidence.errorCode;
    if (remoteWarning && !warnings.includes(remoteWarning)) warnings.push(remoteWarning);

    log(`[dispatch] job=${jobId} outcome=${result.outcome} remoteObservation=${result.observationId ?? 'none'} localObservation=${localObservationId ?? 'none'}`);

    return {
        ok,
        jobId,
        fromRuntimeKey: options.fromRuntimeKey,
        toRuntimeKey: options.toRuntimeKey,
        remoteUrl,
        remoteHttpStatus: httpStatus,
        outcome: result.outcome,
        ...(result.evidence.failureKind ? { failureKind: result.evidence.failureKind } : {}),
        ...(result.evidence.errorCode ? { errorCode: result.evidence.errorCode } : {}),
        remoteObservationId: result.observationId,
        localObservationId,
        localObservationCreated,
        workerId,
        flowId: flow.id,
        snapshotVersion: snapshot.version,
        snapshotVersionValid: validation.ok,
        snapshotSource: configClient.lastSource === 'cache' ? 'cache' : 'network',
        model: result.evidence.model,
        modelSource: result.evidence.modelSource ?? null,
        effort: result.evidence.effort ?? null,
        tier: result.evidence.tier ?? null,
        transportDurationMs,
        durationMs: Date.now() - startedAt,
        warnings,
    };
}
