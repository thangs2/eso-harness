#!/usr/bin/env node
/**
 * Host-side cross-host flow orchestrator (Mode A + Mode B, P1.3 / D-131).
 *
 * ESO stays a sidecar: this script reads the published flow/placement from ESO and invokes host
 * runtimes one worker at a time. Local trace checkpoints live at
 * `<workspaceOrCwd>/.harness/runtime/traces/<traceId>.json` and persist `lastDispatchId`
 * atomically before every dispatch.
 */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const hostRuntime = join(root, 'host-runtime');
const DEFAULT_DISPATCH_TTL_MS = 15 * 60 * 1000;
const LOCAL_RUN_FAILED = 'LOCAL_RUN_FAILED';

export function parseFlowArgs(argv = []) {
    let startWorker = '';
    let resume = false;
    let dryRun = false;
    let viaMailbox = false;
    let traceDir = '';
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === '--resume') resume = true;
        else if (arg === '--dry-run') dryRun = true;
        else if (arg === '--start-worker') {
            startWorker = String(argv[i + 1] ?? '').trim();
            i += 1;
        } else if (arg.startsWith('--start-worker=')) {
            startWorker = arg.slice('--start-worker='.length).trim();
        } else if (arg === '--via-mailbox') {
            viaMailbox = true;
        } else if (arg === '--trace-dir') {
            traceDir = String(argv[i + 1] ?? '').trim();
            i += 1;
        } else if (arg.startsWith('--trace-dir=')) {
            traceDir = arg.slice('--trace-dir='.length).trim();
        }
    }
    return { startWorker, resume, dryRun, viaMailbox, traceDir };
}

export function traceCheckpointPath(traceId, baseDir = process.cwd()) {
    const safeId = String(traceId).replace(/[^a-zA-Z0-9._-]/g, '_');
    return join(baseDir, '.harness', 'runtime', 'traces', `${safeId}.json`);
}

export function loadTraceCheckpoint(filePath) {
    if (!existsSync(filePath)) return null;
    try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        if (!parsed || typeof parsed !== 'object') return null;
        return {
            traceId: String(parsed.traceId ?? ''),
            lastDispatchId: Number.isSafeInteger(parsed.lastDispatchId) && parsed.lastDispatchId >= 0 ? parsed.lastDispatchId : 0,
            nextWorkerId: typeof parsed.nextWorkerId === 'string' ? parsed.nextWorkerId : '',
            trail: Array.isArray(parsed.trail) ? parsed.trail : [],
            seen: parsed.seen && typeof parsed.seen === 'object' ? parsed.seen : {},
            pendingDispatch: parsed.pendingDispatch && typeof parsed.pendingDispatch === 'object' ? parsed.pendingDispatch : null,
        };
    } catch {
        return null;
    }
}

export function saveTraceCheckpointAtomic(filePath, state) {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, filePath);
}

/**
 * D_max = max(local_last, max(mailbox kind=job dispatchId), max(observations dispatchId)).
 */
export function computeMaxDispatchId({ localLast = 0, mailboxDispatches = [], observationDispatches = [] } = {}) {
    let max = Number.isSafeInteger(localLast) && localLast > 0 ? localLast : 0;
    for (const list of [mailboxDispatches, observationDispatches]) {
        if (!Array.isArray(list)) continue;
        for (const value of list) {
            if (typeof value === 'number' && Number.isSafeInteger(value) && value > max) {
                max = value;
            }
        }
    }
    return max;
}

/**
 * If an active pendingDispatch is still within deadlineAt (`now < deadlineAt`), reuse D_max;
 * otherwise allocate `D_max + 1`.
 *
 * A pending dispatch may only be reused for the SAME worker on the SAME target: the Host B ledger
 * keys on `(fromRuntimeKey, traceId, dispatchId)` without the step, so reusing a dispatchId for a
 * different worker/target would collide with the cached signed result of the earlier step.
 * When `workerId`/`target` are given, a pending dispatch for another worker or target is ignored.
 */
export function resolveNextDispatch({ dMax, pendingDispatch = null, now = Date.now(), workerId = undefined, target = undefined }) {
    if (pendingDispatch && typeof pendingDispatch.dispatchId === 'number' && typeof pendingDispatch.deadlineAt === 'string') {
        const deadlineMs = Date.parse(pendingDispatch.deadlineAt);
        const sameWorker = workerId === undefined || pendingDispatch.workerId === workerId;
        const sameTarget = target === undefined || pendingDispatch.target === target;
        if (Number.isFinite(deadlineMs) && now < deadlineMs && pendingDispatch.dispatchId >= dMax && sameWorker && sameTarget) {
            return { dispatchId: pendingDispatch.dispatchId, reusedPending: true };
        }
    }
    return { dispatchId: dMax + 1, reusedPending: false };
}

export function buildStepJobId(traceId, step, dispatchId) {
    return `${traceId}-${step}-${dispatchId}`;
}

export async function orchestrateFlow(opts = {}) {
    const env = opts.env ?? process.env;
    const cli = opts.cli ?? parseFlowArgs(opts.argv ?? []);
    const base = String(env.ESO_BASE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
    const consumer = env.ESO_CONSUMER;
    const flowId = env.ESO_FLOW;
    const prompt = env.ESO_PROMPT;
    const runtimeKey = env.ESO_RUNTIME_KEY;
    const remoteToken = env.ESO_REMOTE_TOKEN;
    const remoteHosts = JSON.parse(env.ESO_REMOTE_HOSTS || '{}');
    const fallbackHosts = String(env.ESO_FALLBACK_HOSTS || 'agy:agy,cursor:cursor-agent,main-chat')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    const workspaceRepo = env.ESO_WORKSPACE_REPO;
    const operator = env.ESO_OPERATOR_TOKEN;
    const maxSteps = Number(env.ESO_MAX_STEPS || 12);
    const maxRepeats = Number(env.ESO_MAX_REPEATS || 1);
    const traceId = env.ESO_TRACE_ID || randomUUID();
    const dry = cli.dryRun || env.ESO_DRY !== '0';
    const nowImpl = opts.nowImpl ?? (() => Date.now());
    const dispatchTtlMs = Number(env.ESO_DISPATCH_TTL_MS || DEFAULT_DISPATCH_TTL_MS);
    // Mailbox transport (P3/P6): a host behind NAT has no `remoteUrl`, so the envelope has to travel
    // through ESO. Enabled by `--via-mailbox` or ESO_VIA_MAILBOX=1.
    const viaMailbox = cli.viaMailbox || String(env.ESO_VIA_MAILBOX || '') === '1';

    if (!consumer || !flowId || !prompt || !runtimeKey || !operator || !remoteToken) {
        throw new Error('missing env: ESO_CONSUMER/ESO_FLOW/ESO_PROMPT/ESO_RUNTIME_KEY/ESO_OPERATOR_TOKEN/ESO_REMOTE_TOKEN');
    }

    const headers = { authorization: `Basic ${Buffer.from(`operator:${operator}`).toString('base64')}` };
    const get = opts.getImpl ?? (async (path) => {
        const res = await fetch(`${base}${path}`, { headers });
        if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
        return res.json();
    });
    const run = opts.runImpl ?? ((command, args) => {
        const result = spawnSync(command, args, { cwd: hostRuntime, env, encoding: 'utf8' });
        if (result.error) throw result.error;
        let parsed = null;
        try { parsed = JSON.parse(result.stdout); } catch {}
        if (!parsed) {
            process.stderr.write(result.stderr || result.stdout || '');
            throw new Error(`${command} did not return JSON (exit ${result.status})`);
        }
        return parsed;
    });

    const flow = await get(`/api/v1/consumers/${consumer}/flows/${flowId}`);
    if (flow.status !== 'published') throw new Error(`flow ${flowId} is ${flow.status}, not published`);
    const placement = await get(`/api/v1/consumers/${consumer}/worker-placement`);
    const byWorker = new Map(
        (placement.items || []).map((item) => [
            item.workerId,
            { allowed: item.allowedHosts || [], modes: Array.isArray(item.modes) && item.modes.length ? item.modes : ['A', 'B'] },
        ]),
    );
    const edges = flow.edges || [];
    const taskType = String(env.ESO_TASK_TYPE || flow.taskType || 'build').toLowerCase();
    const first = flow.nodes?.[0]?.workerId;
    if (!first) throw new Error('flow has no nodes');

    const checkpointBase = cli.traceDir || env.ESO_TRACE_DIR || workspaceRepo || process.cwd();
    const checkpointFile = traceCheckpointPath(traceId, checkpointBase);
    const existing = loadTraceCheckpoint(checkpointFile);

    const startWorkerArg = cli.startWorker || env.ESO_START_WORKER || '';
    if (startWorkerArg && !(flow.nodes || []).some((n) => n.workerId === startWorkerArg)) {
        throw new Error(`unknown --start-worker: ${startWorkerArg}`);
    }

    let workerId = startWorkerArg || (cli.resume && existing?.nextWorkerId ? existing.nextWorkerId : first);
    const trail = existing?.trail ? [...existing.trail] : [];
    const seen = new Map(Object.entries(existing?.seen ?? {}));
    let lastDispatchId = existing?.lastDispatchId ?? 0;
    // Mutable copy of the checkpoint's pendingDispatch. It must be MUTATED on every allocation and
    // CLEARED once the attempt finishes; otherwise a resumed run keeps feeding the stale value back
    // into resolveNextDispatch and the dispatchId stops increasing (fixed point at lastDispatchId).
    let pendingDispatch = existing?.pendingDispatch ?? null;

    function adapterFor(key) {
        if (env.ESO_ADAPTER) return env.ESO_ADAPTER;
        if (key === 'main-chat' || key.startsWith('dsh:')) return 'main-chat';
        if (key.startsWith('agy:')) return 'agy';
        if (key.startsWith('cursor:')) return 'cursor';
        return 'dry';
    }

    function candidatesFor(id) {
        const entry = byWorker.get(id) || { allowed: [], modes: ['A', 'B'] };
        const allowed = entry.allowed;
        const modes = entry.modes;
        const modeAllows = (key) => {
            const local = key === runtimeKey || key === 'main-chat';
            return local ? modes.includes('A') : modes.includes('B');
        };
        const ordered = [];
        // With the mailbox, a remote host is reachable even without a `remoteUrl` — that is the whole
        // reason the transport exists. Requiring `remoteHosts[key]` here would drop every NAT host
        // from the candidate list and the flow would look unroutable.
        const reachable = (key) => key === runtimeKey || key === 'main-chat' || Boolean(remoteHosts[key]) || viaMailbox;
        for (const key of allowed) {
            if (reachable(key) && modeAllows(key)) ordered.push(key);
        }
        for (const key of fallbackHosts) {
            if (!ordered.includes(key) && reachable(key) && modeAllows(key)) ordered.push(key);
        }
        return ordered;
    }

    async function allocateDispatch(target, currentWorkerId) {
        const mailboxDispatches = opts.fetchMailboxDispatchesImpl ? await opts.fetchMailboxDispatchesImpl(traceId) : [];
        const observationDispatches = opts.fetchObservationDispatchesImpl ? await opts.fetchObservationDispatchesImpl(traceId) : [];
        const dMax = computeMaxDispatchId({ localLast: lastDispatchId, mailboxDispatches, observationDispatches });
        const { dispatchId } = resolveNextDispatch({
            dMax,
            pendingDispatch,
            now: nowImpl(),
            workerId: currentWorkerId,
            target,
        });
        const deadlineAt = new Date(nowImpl() + dispatchTtlMs).toISOString();
        lastDispatchId = dispatchId;
        // Keep the in-memory pending in sync with what we persist, so the next allocation in this
        // same process sees the current entry (and never re-derives a stale one).
        pendingDispatch = { dispatchId, deadlineAt, workerId: currentWorkerId, target };
        // Persist atomically BEFORE invoking run/dispatch (D-131 crash recovery).
        saveTraceCheckpointAtomic(checkpointFile, {
            traceId,
            lastDispatchId,
            nextWorkerId: currentWorkerId,
            trail,
            seen: Object.fromEntries(seen),
            pendingDispatch,
        });
        return { dispatchId, deadlineAt };
    }

    function executeOnce(currentWorkerId, target, step, dispatchId, deadlineAt) {
        const local = target === runtimeKey || target === 'main-chat';
        const adapter = adapterFor(target);
        const jobId = buildStepJobId(traceId, step, dispatchId);
        if (local) {
            try {
                const report = run('bun', [
                    'src/cli.ts', 'run', '--consumer', consumer, '--runtime-key', runtimeKey,
                    '--flow', flowId, '--worker', currentWorkerId, '--adapter', adapter,
                    // Explicit, never inherited: `resolveCredential` otherwise falls through to
                    // ESO_OPERATOR_TOKEN and sends the wrong auth scheme for a host call.
                    ...(env.ESO_HOST_TOKEN ? ['--host-token', env.ESO_HOST_TOKEN] : []),
                    ...(dry ? ['--dry-run'] : []), '--max-steps', '1', '--prompt', prompt,
                    '--trace-id', traceId, '--job-id', jobId, '--task-type', taskType, '--json',
                ]);
                if (report.error) return { local: true, target, dispatchId, jobId, outcome: 'BLOCKED', failureKind: 'INFRA', errorCode: report.error.code || LOCAL_RUN_FAILED, detail: { local: true, error: report.error.message } };
                const last = report.steps?.[report.steps.length - 1];
                return {
                    local: true,
                    target,
                    dispatchId,
                    jobId,
                    outcome: last?.outcome ?? (report.ok ? 'PASS' : 'BLOCKED'),
                    failureKind: last?.failureKind,
                    errorCode: last?.errorCode,
                    detail: { local: true, observationId: last?.observationId, stoppedReason: report.stoppedReason, model: last?.model, modelSource: last?.modelSource },
                };
            } catch (error) {
                // Same INFRA contract as the remote branch: never let a local crash abandon the flow.
                return {
                    local: true,
                    target,
                    dispatchId,
                    jobId,
                    outcome: 'BLOCKED',
                    failureKind: 'INFRA',
                    errorCode: LOCAL_RUN_FAILED,
                    detail: { local: true, error: String(error?.message ?? error).slice(0, 300) },
                };
            }
        }
        try {
            // Without a `remoteUrl` (host behind NAT) the mailbox is the only way to reach the target;
            // passing `--remote-url undefined` used to be the outcome, which failed on URL validation.
            const useMailbox = viaMailbox || !remoteHosts[target];
            const report = run('bun', [
                'src/cli.ts', 'dispatch', '--consumer', consumer, '--from-runtime-key', runtimeKey,
                '--to-runtime-key', target, '--flow', flowId, '--worker', currentWorkerId, '--adapter', adapter,
                ...(dry ? ['--dry-run'] : []), '--max-steps', '1', '--prompt', prompt,
                // The mailbox POST is authorised by a HOST token scoped to host A. Omitting it left
                // `cli.ts dispatch` to resolve some other credential instead of this host's — the
                // flag is the only way to state which host is sending.
                ...(useMailbox
                    ? ['--via-mailbox', ...(env.ESO_HOST_TOKEN ? ['--host-token', env.ESO_HOST_TOKEN] : [])]
                    : ['--remote-url', remoteHosts[target]]),
                '--remote-token', remoteToken,
                '--workspace-repo', workspaceRepo, '--trace-id', traceId, '--job-id', jobId,
                '--dispatch-id', String(dispatchId), '--deadline-at', deadlineAt,
                '--task-type', taskType, '--json',
            ]);
            if (report.error) return { local: false, target, dispatchId, jobId, outcome: 'BLOCKED', failureKind: 'INFRA', errorCode: report.error.code || 'DISPATCH_FAILED', detail: { local: false, error: report.error.message } };
            return {
                local: false,
                target,
                dispatchId,
                jobId,
                outcome: report.outcome ?? (report.ok ? 'PASS' : 'BLOCKED'),
                failureKind: report.failureKind,
                errorCode: report.errorCode,
                detail: { local: false, remoteObservationId: report.remoteObservationId, localObservationId: report.localObservationId, model: report.model, modelSource: report.modelSource, workerId: report.workerId },
            };
        } catch (error) {
            return {
                local: false,
                target,
                dispatchId,
                jobId,
                outcome: 'BLOCKED',
                failureKind: 'INFRA',
                errorCode: 'DISPATCH_FAILED',
                detail: { local: false, remoteObservationId: null, localObservationId: null, error: String(error?.message ?? error).slice(0, 300) },
            };
        }
    }

    /**
     * Find a completed trail entry for `id` that has not been consumed yet. `trail` is the source of
     * truth for what already happened: after a worker succeeds the checkpoint's `nextWorkerId` is
     * only advanced by a later write, so a crash in between leaves it pointing at a worker whose
     * completed entry is already recorded. Replaying that entry (instead of re-running the worker)
     * is what makes `--resume` safe.
     *
     * Entries from the already exhausted prefix are never replayed. An INFRA "not this host"
     * result is not replayed either: re-running is what lets the orchestrator retry the step.
     */
    function replayPlan(id) {
        while (replayedCount < trail.length) {
            const entry = trail[replayedCount];
            // Older checkpoints omitted `workerId` on remote steps. The trail is a linear step
            // sequence, so the worker of entry k is what the edges reach from the flow start.
            const expected = workerAtStep(entry.step);
            if ((entry.workerId ?? expected) !== id) {
                // The trail does not reach the resume cursor: there is nothing to replay for this worker.
                // Consume the stale prefix and run this worker live — this is NOT an exhausted flow.
                replayedCount = trail.length;
                return { entry: null };
            }
            const transient = (entry.outcome === 'FAIL' || entry.outcome === 'BLOCKED') && entry.failureKind === 'INFRA';
            if (transient) return { entry: null, transient: entry };
            // Only a recorded audit FAIL ends the flow by itself. The repeat/cycle guard is NOT
            // re-evaluated here: `seen` already holds this entry's count, so re-checking it would
            // stop a healthy resume at the first replayed step. The main loop's own guard still runs
            // on the replayed iteration and stops the flow exactly as the original run would have.
            if (taskType === 'audit' && entry.outcome === 'FAIL') return { entry, exhausted: true, auditFail: true };
            replayedCount += 1;
            return { entry };
        }
        return { entry: null };
    }

    function attemptFromTrail(entry) {
        return {
            // A trail entry is a recorded outcome, not a live dispatch: there is no in-flight
            // pendingDispatch behind it, so replay never touches (or reuses) one.
            attempt: {
                local: entry.target === runtimeKey || entry.target === 'main-chat',
                target: entry.target,
                dispatchId: entry.dispatchId,
                jobId: entry.jobId,
                outcome: entry.outcome,
                failureKind: entry.failureKind,
                errorCode: entry.errorCode,
                detail: { ...entry, replayed: true },
            },
            step: entry.step,
        };
    }

    function workerAtStep(stepNo) {
        let current = first;
        for (let i = 1; i < stepNo; i += 1) {
            const entry = trail[i - 1];
            if (!entry) return undefined;
            const edge = edges.find((item) => item.from === (entry.workerId ?? current) && item.on === entry.outcome);
            if (!edge) return undefined;
            current = edge.to;
        }
        return current;
    }

    // Everything up to and including the checkpointed `nextWorkerId` is already accounted for: the
    // entry for that worker is the one replay may consume on the first iteration. With an explicit
    // --start-worker the starting worker wins, so the restored trail is history only (never replayed
    // and never skipped) while `trail`/`seen`/`lastDispatchId` are still restored.
    const resumedWorker = cli.resume && !startWorkerArg && existing?.nextWorkerId ? existing.nextWorkerId : null;
    let replayedCount = resumedWorker ? Math.max(0, trail.length - 1) : trail.length;
    for (let guard = 0; guard < maxSteps * 4; guard += 1) {
        // The next step number is always the trail length + 1: a replayed entry is already in the
        // trail, so it keeps its own recorded step number instead of consuming a new one.
        let step = trail.length + 1;
        if (step > maxSteps) break;
        const plan = replayPlan(workerId);
        if (plan.exhausted) {
            // The recorded outcome already ended the flow for this worker (cycle limit / audit FAIL):
            // re-deriving it from the trail rather than re-running keeps the decision identical.
            saveTraceCheckpointAtomic(checkpointFile, { traceId, lastDispatchId, nextWorkerId: workerId, trail, seen: Object.fromEntries(seen), pendingDispatch });
            return { exitCode: 2, payload: { ok: false, flowId, traceId, taskType, stoppedReason: 'BLOCKED_HUMAN', workerId, trail } };
        }
        let attempt;
        let replayedEntry = false;
        if (plan.entry) {
            const replayed = attemptFromTrail(plan.entry);
            attempt = replayed.attempt;
            replayedEntry = true;
            process.stderr.write(`[flow ${replayed.step}] ${workerId} replayed from trail (dispatch=${attempt.dispatchId} outcome=${attempt.outcome}); skipped re-run\n`);
        } else {
            if (plan.transient) process.stderr.write(`[flow ${step}] ${workerId} previous attempt ended ${plan.transient.outcome}/${plan.transient.failureKind}; retrying\n`);
            const candidates = candidatesFor(workerId);
            if (!candidates.length) throw new Error(`no host available for ${workerId}`);
            for (let index = 0; index < candidates.length; index += 1) {
                const target = candidates[index];
                const { dispatchId, deadlineAt } = await allocateDispatch(target, workerId);
                process.stderr.write(`[flow ${step}] ${workerId} -> ${target}${target === runtimeKey || target === 'main-chat' ? ' (local)' : ' (remote)'} dispatch=${dispatchId}\n`);
                try {
                    attempt = executeOnce(workerId, target, step, dispatchId, deadlineAt);
                } catch (error) {
                    // Both branches convert their own failures to INFRA results; if one still throws,
                    // keep the flow alive with the same contract instead of abandoning the checkpoint.
                    attempt = {
                        local: target === runtimeKey || target === 'main-chat',
                        target,
                        dispatchId,
                        jobId: buildStepJobId(traceId, step, dispatchId),
                        outcome: 'BLOCKED',
                        failureKind: 'INFRA',
                        errorCode: LOCAL_RUN_FAILED,
                        detail: { error: String(error?.message ?? error).slice(0, 300) },
                    };
                }
                // The attempt has finished (whatever the outcome): this pendingDispatch is no longer
                // in flight, so drop it before the next allocation. Reusing its dispatchId on another
                // step would collide in the Host B ledger keyed by (fromRuntimeKey, traceId, id).
                pendingDispatch = null;
                process.stderr.write(`[flow ${step}] ${workerId} outcome=${attempt.outcome}${attempt.detail?.model ? ` model=${attempt.detail.model} (${attempt.detail.modelSource ?? 'unknown'})` : ''}${attempt.failureKind ? ` failure=${attempt.failureKind}` : ''}${attempt.errorCode ? ` error=${attempt.errorCode}` : ''}\n`);
                if (attempt.detail?.error) process.stderr.write(`[flow ${step}] detail: ${attempt.detail.error}\n`);
                if ((attempt.outcome !== 'FAIL' && attempt.outcome !== 'BLOCKED') || attempt.failureKind !== 'INFRA') break;
                const next = candidates[index + 1];
                if (next) process.stderr.write(`[flow ${step}] infra failure on ${target}; fallback -> ${next}\n`);
            }
            // `workerId` goes LAST: a remote dispatch report carries its own (possibly absent)
            // `workerId`, and spreading `detail` after our own key would erase the worker this step
            // actually ran, breaking trail replay.
            trail.push({ step, target: attempt.target, dispatchId: attempt.dispatchId, jobId: attempt.jobId, outcome: attempt.outcome, ...attempt.detail, ...(attempt.failureKind ? { failureKind: attempt.failureKind } : {}), ...(attempt.errorCode ? { errorCode: attempt.errorCode } : {}), workerId });
            replayedCount = trail.length;
        }
        if ((attempt.outcome === 'FAIL' || attempt.outcome === 'BLOCKED') && attempt.failureKind === 'INFRA') {
            saveTraceCheckpointAtomic(checkpointFile, { traceId, lastDispatchId, nextWorkerId: workerId, trail, seen: Object.fromEntries(seen), pendingDispatch });
            return { exitCode: 2, payload: { ok: false, flowId, traceId, taskType, stoppedReason: 'BLOCKED_INFRA', workerId, trail } };
        }
        const state = `${workerId}:${attempt.outcome}`;
        // A replayed entry is already counted in `seen` (it was counted when first recorded), so it
        // must not be counted a second time. A fresh execution is counted here as before.
        const repeats = replayedEntry ? seen.get(state) || 1 : (seen.get(state) || 0) + 1;
        seen.set(state, repeats);
        if (repeats > maxRepeats) {
            saveTraceCheckpointAtomic(checkpointFile, { traceId, lastDispatchId, nextWorkerId: workerId, trail, seen: Object.fromEntries(seen), pendingDispatch });
            return { exitCode: 2, payload: { ok: false, flowId, traceId, stoppedReason: 'cycle-detected', state, trail } };
        }
        if (taskType === 'audit' && attempt.outcome === 'FAIL') {
            saveTraceCheckpointAtomic(checkpointFile, { traceId, lastDispatchId, nextWorkerId: workerId, trail, seen: Object.fromEntries(seen), pendingDispatch });
            return { exitCode: 2, payload: { ok: false, flowId, traceId, taskType, stoppedReason: 'BLOCKED_HUMAN', workerId, trail } };
        }
        const edge = edges.find((item) => item.from === workerId && item.on === attempt.outcome);
        if (!edge) {
            saveTraceCheckpointAtomic(checkpointFile, { traceId, lastDispatchId, nextWorkerId: '', trail, seen: Object.fromEntries(seen), pendingDispatch });
            return { exitCode: attempt.outcome === 'PASS' ? 0 : 1, payload: { ok: attempt.outcome === 'PASS', flowId, traceId, taskType, trail } };
        }
        workerId = edge.to;
        saveTraceCheckpointAtomic(checkpointFile, { traceId, lastDispatchId, nextWorkerId: workerId, trail, seen: Object.fromEntries(seen), pendingDispatch });
    }
    // Hitting the step ceiling is a STOP, not a crash: the other stop paths (`BLOCKED_INFRA`,
    // `cycle-detected`, `BLOCKED_HUMAN`) all return exitCode 2 with the trail. Throwing here lost the
    // trail on stdout, so a caller could not see how far the run got — and `--resume` had no way to
    // report where it stopped either.
    return { exitCode: 2, payload: { ok: false, flowId, traceId, taskType, stoppedReason: 'max-steps', workerId, trail } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    try {
        const result = await orchestrateFlow({ argv: process.argv.slice(2) });
        console.log(JSON.stringify(result.payload, null, 2));
        process.exit(result.exitCode);
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(2);
    }
}
