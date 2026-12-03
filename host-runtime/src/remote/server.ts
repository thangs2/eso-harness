/**
 * Mode B remote server (host B).
 *
 * Exposes:
 *   GET  /health   -> liveness + runtimeKey (no secrets)
 *   POST /jobs     -> bearer auth + signed job envelope -> run the worker locally (Mode A path)
 *                     -> signed result envelope
 *
 * Security posture:
 *   - bearer ESO_REMOTE_TOKEN compared constant-time, plus HMAC verification of the job;
 *   - job must target this runtime and must not originate from it;
 *   - workspace is validated before anything runs (absolute, directory, allowed root, git commit);
 *   - body size capped; prompt/tokens never logged;
 *   - B writes its observation with its own scoped ESO host token (Mode A entrypoint).
 *
 * ESO is not contacted for dispatch: it only receives observations from both hosts.
 */

import { readFileSync } from 'node:fs';

import { constantTimeEqual, createNonce, EnvelopeError, signResult, verifyJobSignature } from './envelope';
import type { JobEnvelope, ResultEnvelope, SignedResultEnvelope } from './envelope';
import { JobLedger, jobLedgerKey, resolveLedgerPath } from './job-ledger';
import { acquireWorkspaceLock, validateWorkspace } from './workspace';
import { runEntrypoint } from '../entrypoint';
import type { AdapterName, HostAdapter } from '../adapters/types';
import type { FetchLike } from '../config-client';

export const DEFAULT_REMOTE_PORT = 8788;
export const DEFAULT_REMOTE_HOST = '127.0.0.1';
export const DEFAULT_MAX_BODY_BYTES = 512 * 1024;

const RUNTIME_KEY_PATTERN = /^[^:\s]+:[^:\s]+$/;

export interface RemoteServerOptions {
    runtimeKey: string;
    port: number;
    host?: string;
    /** Shared contract secret (ESO_REMOTE_TOKEN). */
    secret: string;
    esoBaseUrl: string;
    consumer: string;
    /** Host B scoped bearer token for observation writes. */
    hostToken: string;
    /** Required root allow-list (ESO_REMOTE_ALLOWED_WS); serve refuses to start when empty. */
    allowedWorkspaces?: string[];
    maxBodyBytes?: number;
    /** Reject jobs older/newer than this window and reuse of a nonce. */
    replayWindowMs?: number;
    /** Optional TLS material for production transport. */
    tls?: { key: string; cert: string };
    /** Require and verify a client certificate against this CA (mTLS). */
    mtls?: { ca: string };
    /** Reject startup when TLS is not configured, even on loopback. */
    requireTls?: boolean;
    /** ESO fetch seam for tests. */
    fetchImpl?: FetchLike;
    sleepImpl?: (ms: number) => Promise<void>;
    /** Test seam only: replace the adapter (production uses the job policy adapter). */
    adapterOverride?: HostAdapter;
    /** Persistent job ledger path (default ESO_REMOTE_LEDGER or <cacheDir>/modeb-jobs.json). */
    ledgerPath?: string;
    cacheDir?: string;
    ledger?: JobLedger;
    log?: (line: string) => void;
}

export interface RemoteServerHandle {
    runtimeKey: string;
    host: string;
    port: number;
    url: string;
    stop(): Promise<void>;
}

export interface RemoteServerDeps {
    options: RemoteServerOptions;
    log: (line: string) => void;
    ledger: JobLedger;
    nonces: Map<string, number>;
}

function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
}

function bearerOf(request: Request): string {
    const header = (request.headers.get('authorization') ?? '').trim();
    const match = /^Bearer\s+(.+)$/i.exec(header);
    return match ? match[1].trim() : '';
}

function checkAuth(request: Request, secret: string): Response | null {
    const provided = bearerOf(request);
    if (!constantTimeEqual(provided, secret)) {
        return json(401, { code: 'AUTH_INVALID', message: 'Invalid credentials' });
    }
    return null;
}

function ledgerSet(deps: RemoteServerDeps, key: string, signed: SignedResultEnvelope): void {
    deps.ledger.set(key, signed);
}

function resultFromReport(
    job: JobEnvelope,
    runtimeKey: string,
    report: Awaited<ReturnType<typeof runEntrypoint>>,
): ResultEnvelope {
    const step = report.steps[report.steps.length - 1];
    const outcome = step?.outcome ?? (report.ok ? 'PASS' : 'BLOCKED');
    const evidence: ResultEnvelope['evidence'] = {
        outcome,
        workerId: step?.workerId ?? job.workerId,
        adapter: step?.adapter ?? job.policy.adapter,
        model: step?.model ?? null,
        modelSource: step?.modelSource,
        tier: step?.tier ?? null,
        exitCode: step?.exitCode ?? null,
        durationMs: step?.durationMs ?? 0,
        timedOut: step?.timedOut ?? false,
    };
    if (step?.failureKind) evidence.failureKind = step.failureKind;
    if (step?.errorCode) evidence.errorCode = step.errorCode;
    if (step?.effort) evidence.effort = step.effort;
    if (step?.warning) evidence.errorCode = step.warning;
    return {
        jobId: job.jobId,
        dispatchId: job.dispatchId,
        ok: report.ok && outcome === 'PASS',
        outcome,
        evidence,
        observationId: step?.observationId ?? null,
        remoteRuntimeKey: runtimeKey,
        at: new Date().toISOString(),
        nonce: createNonce(),
    };
}

/**
 * Verify, admit, run and sign one already-parsed job envelope.
 *
 * Shared by `POST /jobs` (direct Mode B) and `host-runtime listen` (mailbox pickup). Both must apply
 * exactly the same admission order — signature, scope, workspace, ledger, deadline, replay window,
 * nonce, lock, in-flight — because a difference between them is a hole in whichever path is looser.
 * Extracting it here is what keeps the two callers from drifting apart (the `P2.3` auth bug was
 * exactly that class of drift).
 *
 * Returns the HTTP-shaped outcome; the caller decides how to transport it.
 */
export async function executeSignedJob(payload: unknown, deps: RemoteServerDeps): Promise<{ status: number; body: unknown }> {
    const { options, log } = deps;
    const reply = (status: number, body: unknown) => ({ status, body });

    let job: JobEnvelope;
    try {
        job = await verifyJobSignature(payload, options.secret);
    } catch (error) {
        if (error instanceof EnvelopeError) {
            const status = error.code === 'ENVELOPE_SIGNATURE_INVALID' ? 401 : 422;
            return reply(status, { code: error.code, message: error.message });
        }
        throw error;
    }

    if (job.toRuntimeKey !== options.runtimeKey) {
        return reply(422, {
            code: 'JOB_SCOPE_MISMATCH',
            message: `job targets ${job.toRuntimeKey}, this runtime is ${options.runtimeKey}`,
        });
    }

    // Workspace policy is enforced even for a ledger replay: a cached result is only returned
    // for a workspace that still passes validation (R7d).
    const workspace = await validateWorkspace(job.workspaceRef, {
        allowedRoots: options.allowedWorkspaces ?? [],
        env: process.env,
    });
    if (!workspace.ok || !workspace.realpath) {
        log(`[remote] job=${job.jobId} workspace rejected: ${workspace.code ?? 'WORKSPACE_INVALID'}`);
        return reply(422, {
            code: workspace.code ?? 'WORKSPACE_INVALID',
            message: workspace.reason ?? 'workspace is invalid',
        });
    }

    return runAdmittedJob(job, workspace.realpath, deps, reply);
}

async function handleJob(request: Request, deps: RemoteServerDeps): Promise<Response> {
    const { options } = deps;
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

    const authFailure = checkAuth(request, options.secret);
    if (authFailure) return authFailure;

    const declaredLength = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
        return json(413, { code: 'BODY_TOO_LARGE', message: `job body exceeds ${maxBodyBytes} bytes` });
    }

    let text: string;
    try {
        text = await request.text();
    } catch {
        return json(400, { code: 'JOB_INVALID', message: 'cannot read request body' });
    }
    if (text.length > maxBodyBytes) {
        return json(413, { code: 'BODY_TOO_LARGE', message: `job body exceeds ${maxBodyBytes} bytes` });
    }

    let payload: unknown;
    try {
        payload = JSON.parse(text);
    } catch {
        return json(400, { code: 'JOB_INVALID', message: 'job body is not valid JSON' });
    }

    // Everything from here on is identical to the `listen` path — by construction, not by copy.
    const outcome = await executeSignedJob(payload, deps);
    return json(outcome.status, outcome.body);
}

async function runAdmittedJob(
    job: JobEnvelope,
    realpath: string,
    deps: RemoteServerDeps,
    reply: (status: number, body: unknown) => { status: number; body: unknown },
): Promise<{ status: number; body: unknown }> {
    const { options, log } = deps;
    const workspace = { realpath };

    const key = jobLedgerKey(job);
    const ledgerState = deps.ledger.getState(key);
    if (ledgerState?.status === 'completed') {
        log(`[remote] replay job=${job.jobId} dispatch=${job.dispatchId} (ledger result)`);
        return reply(200, ledgerState.signed);
    }
    if (ledgerState?.status === 'in_flight') {
        log(`[remote] job=${job.jobId} dispatch=${job.dispatchId} rejected: in flight`);
        return reply(409, { code: 'JOB_IN_FLIGHT', message: 'job is already in flight' });
    }

    const now = Date.now();
    const deadlineMs = Date.parse(job.deadlineAt);
    if (!Number.isFinite(deadlineMs) || now >= deadlineMs) {
        log(`[remote] job=${job.jobId} dispatch=${job.dispatchId} expired at deadlineAt=${job.deadlineAt}`);
        return reply(422, { code: 'JOB_EXPIRED', message: 'job deadlineAt has passed' });
    }

    const replayWindowMs = options.replayWindowMs ?? 5 * 60_000;
    const createdAt = Date.parse(String((job as any).createdAt ?? ''));
    if (!Number.isFinite(createdAt) || Math.abs(now - createdAt) > replayWindowMs) {
        return reply(422, { code: 'JOB_EXPIRED', message: 'job timestamp is outside the replay window' });
    }
    for (const [nonce, seenAt] of deps.nonces) if (now - seenAt > replayWindowMs) deps.nonces.delete(nonce);
    if (deps.nonces.has(job.nonce)) {
        return reply(409, { code: 'JOB_REPLAY', message: 'job nonce already used' });
    }
    // The nonce exists to stop replay of a COMPLETED job; it must not punish a rejected attempt.
    // It is therefore committed only after admission (lock held + in-flight marked), never before
    // the lock is taken, and it is rolled back whenever the admitted attempt does not complete so
    // the caller's legitimate retry of the same signed envelope is accepted.
    const lock = acquireWorkspaceLock(workspace.realpath, { ttlMs: job.policy.timeoutMs });
    if (!lock.ok) {
        log(`[remote] job=${job.jobId} workspace busy: ${lock.reason}`);
        return reply(409, { code: lock.code, message: lock.reason });
    }
    if (!deps.ledger.markInFlight(key)) {
        lock.release();
        return reply(409, { code: 'JOB_IN_FLIGHT', message: 'job is already in flight' });
    }

    // Committed: this attempt owns the nonce from here until it either completes (ledger `set`)
    // or is rolled back by the catch below.
    deps.nonces.set(job.nonce, now);

    log(
        `[remote] job=${job.jobId} dispatch=${job.dispatchId} from=${job.fromRuntimeKey} worker=${job.workerId} ` +
            `workspace=${workspace.realpath} adapter=${job.policy.adapter}${job.policy.dryRun ? ' dry-run' : ''}`,
    );

    // ONE admitted section: run, build the result, sign it and commit it to the ledger. Any failure
    // in here (run, result validation, signing, ledger write) must release the lock and roll the
    // admission back, otherwise the key stays `in_flight` and every retry gets 409 JOB_IN_FLIGHT
    // until the ledger TTL expires.
    try {
        let report: Awaited<ReturnType<typeof runEntrypoint>>;
        try {
            report = await runEntrypoint({
                baseUrl: options.esoBaseUrl,
                authToken: options.hostToken,
                authKind: 'host',
                consumer: options.consumer,
                runtimeKey: options.runtimeKey,
                prompt: job.prompt,
                flowId: job.flowId,
                workerId: job.workerId,
                adapter: job.policy.adapter as AdapterName,
                dryRun: job.policy.dryRun,
                model: job.policy.model,
                maxSteps: job.policy.maxSteps ?? 1,
                timeoutMs: job.policy.timeoutMs,
                cwd: workspace.realpath,
                traceId: job.traceId ?? job.jobId,
                taskType: job.taskType,
                executionMode: 'B',
                fetchImpl: options.fetchImpl,
                sleepImpl: options.sleepImpl,
                adapterOverride: options.adapterOverride,
                log: (line) => log(`[remote] ${line}`),
            });
        } catch (error) {
            // Run failure: the job did not complete, so roll the admission back in the outer catch.
            const code = errorCodeOf(error) ?? 'REMOTE_RUN_FAILED';
            log(`[remote] job=${job.jobId} run failed: ${code}`);
            const failure = Object.assign(new Error('remote run failed'), { code, status: 502 });
            throw failure;
        }

        const result = resultFromReport(job, options.runtimeKey, report);
        const signed = await signResult(result, options.secret);
        ledgerSet(deps, key, signed);
        // The job is now COMPLETED and its result is in the ledger: that is exactly the state the
        // nonce exists to protect, so it stays recorded on this path. Nothing here deletes it.
        log(`[remote] job=${job.jobId} dispatch=${job.dispatchId} outcome=${result.outcome} observation=${result.observationId ?? 'none'}`);
        return reply(200, signed);
    } catch (error) {
        // The job did not complete: roll the admission back so the caller's retry of the same signed
        // envelope is decided on its own merits instead of a stale 409/502. The error keeps the code
        // the failure carries (a run failure or a result validator rejection); an untyped throw stays
        // a 500 rather than being mislabelled as a run failure.
        const status = errorStatusOf(error) ?? 500;
        const code = errorCodeOf(error) ?? 'RESULT_BUILD_FAILED';
        log(`[remote] job=${job.jobId} admission failed: ${code}`);
        // `clearInFlight` is a no-op unless the key is still `in_flight`. It must run in `catch`,
        // never in `finally`: `finally` also runs on the success path, after `set()` already marked
        // the entry completed, and rolling the nonce back there would re-open replay of a done job.
        deps.ledger.clearInFlight(key);
        deps.nonces.delete(job.nonce);
        return reply(status, { code, message: status === 502 ? 'remote run failed' : 'remote result build failed' });
    } finally {
        lock.release();
    }
}

function errorCodeOf(error: unknown): string | null {
    const code = (error as { code?: unknown })?.code;
    return typeof code === 'string' ? code : null;
}

function errorStatusOf(error: unknown): number | null {
    const status = (error as { status?: unknown })?.status;
    return typeof status === 'number' && Number.isInteger(status) ? status : null;
}

function readTlsMaterial(fileOrPem: string): string {
    const value = String(fileOrPem ?? '');
    if (value.includes('-----BEGIN')) return value;
    return readFileSync(value, 'utf8');
}

export function startRemoteServer(options: RemoteServerOptions): RemoteServerHandle {
    if (!RUNTIME_KEY_PATTERN.test(options.runtimeKey ?? '')) {
        throw new Error(`serve --runtime-key must be hostId:runtimeId, got: ${options.runtimeKey}`);
    }
    if (!options.hostToken) throw new Error('ESO_HOST_TOKEN (host B scoped token) is required for serve');
    if (!options.secret || options.secret.trim().length < 8) {
        throw new Error('ESO_REMOTE_TOKEN is required for serve (min 8 characters)');
    }
    if (!options.allowedWorkspaces || options.allowedWorkspaces.length === 0) {
        throw new Error('ESO_REMOTE_ALLOWED_WS is required for serve (at least one allowed workspace root)');
    }

    const host = options.host ?? DEFAULT_REMOTE_HOST;
    const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
    if ((options.requireTls || !loopback) && !options.tls) {
        throw new Error('TLS is required for Mode B when listening beyond loopback (pass --tls-key and --tls-cert)');
    }
    const tls = options.tls
        ? {
            key: readTlsMaterial(options.tls.key),
            cert: readTlsMaterial(options.tls.cert),
            ...(options.mtls ? { ca: readTlsMaterial(options.mtls.ca), requestCert: true, rejectUnauthorized: true } : {}),
        }
        : undefined;
    if (options.mtls && !options.tls) throw new Error('mTLS requires --tls-key and --tls-cert');
    const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
    const ledger = options.ledger
        ?? new JobLedger({
            filePath: options.ledgerPath ?? resolveLedgerPath(undefined, options.cacheDir),
            nowImpl: undefined,
        });
    const deps: RemoteServerDeps = {
        options: { ...options, host },
        log,
        ledger,
        nonces: new Map(),
    };

    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const server = Bun.serve({
        port: options.port,
        hostname: host,
        ...(tls ? { tls } : {}),
        maxRequestBodySize: maxBodyBytes,
        fetch: async (request: Request): Promise<Response> => {
            try {
                const url = new URL(request.url);
                if (url.pathname === '/health') {
                    if (request.method !== 'GET') {
                        return json(405, { code: 'METHOD_NOT_ALLOWED', message: 'use GET /health' });
                    }
                    return json(200, { ok: true, mode: 'B', runtimeKey: options.runtimeKey });
                }
                if (url.pathname === '/jobs') {
                    if (request.method !== 'POST') {
                        return json(405, { code: 'METHOD_NOT_ALLOWED', message: 'use POST /jobs' });
                    }
                    return await handleJob(request, deps);
                }
                return json(404, { code: 'NOT_FOUND', message: 'unknown endpoint' });
            } catch (error) {
                log(`[remote] request failed: ${error instanceof Error ? error.name : 'unknown'}`);
                return json(500, { code: 'REMOTE_INTERNAL', message: 'remote runtime failed' });
            }
        },
    });

    const port = server.port;
    const url = `${tls ? 'https' : 'http'}://${host}:${port}`;
    log(
        `[remote] serve runtimeKey=${options.runtimeKey} url=${url} ` +
            `allowedWorkspaces=${(options.allowedWorkspaces ?? []).join(',') || '(any)'} ledger=${ledger.filePath}`,
    );

    return {
        runtimeKey: options.runtimeKey,
        host,
        port,
        url,
        async stop(): Promise<void> {
            await server.stop(true);
        },
    };
}
