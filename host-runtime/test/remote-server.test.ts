import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';

import { startRemoteServer } from '../src/remote/server';
import type { RemoteServerOptions } from '../src/remote/server';
import { signJob, verifyResultSignature } from '../src/remote/envelope';
import type { JobEnvelope, SignedJobEnvelope } from '../src/remote/envelope';
import { resolveWorkspaceLockPath } from '../src/remote/workspace';
import {
    AGY_RUNTIME_KEY,
    B_HOST_TOKEN,
    REMOTE_SECRET,
    TEST_CONSUMER,
    TEST_RUNTIME_KEY,
    fakeEso,
    initGitRepo,
    makeModeBSnapshot,
    makeTempDir,
} from './remote-fixtures';
import type { FakeEso } from './remote-fixtures';

// Keep every default cache/buffer/ledger write inside a temp dir (never ~/.eso).
const TEST_CACHE = makeTempDir('hr-server-cache-');
process.env.ESO_CONFIG_CACHE_DIR = TEST_CACHE.dir;
process.env.ESO_OBS_BUFFER_DIR = `${TEST_CACHE.dir}/observations`;

const PROMPT = 'Server test prompt that must never appear in logs or results.';

const TIERS = {
    fast: { model: 'gemini-4-argon-low', effort: 'low' },
    balanced: { model: 'gemini-4-argon-high', effort: 'high' },
    reasoning: { model: 'gemini-4-argon-high', effort: 'xhigh' },
};

interface Harness {
    url: string;
    logs: string[];
    fake: FakeEso;
    workspace: string;
    ledgerPath: string;
    stop: () => Promise<void>;
}

async function startHarness(workspace: string, overrides: Partial<RemoteServerOptions> = {}): Promise<Harness> {
    const fake = fakeEso(await makeModeBSnapshot(null, {}, { modelTiers: TIERS }));
    const logs: string[] = [];
    const ledgerPath = overrides.ledgerPath ?? `${workspace}/.modeb-ledger.json`;
    const handle = startRemoteServer({
        runtimeKey: AGY_RUNTIME_KEY,
        port: 0,
        host: '127.0.0.1',
        secret: REMOTE_SECRET,
        esoBaseUrl: 'http://eso.test',
        consumer: TEST_CONSUMER,
        hostToken: B_HOST_TOKEN,
        allowedWorkspaces: [workspace],
        fetchImpl: fake.fetchImpl,
        sleepImpl: async () => undefined,
        ledgerPath,
        log: (line) => logs.push(line),
        ...overrides,
    });
    return { url: handle.url, logs, fake, workspace, ledgerPath, stop: () => handle.stop() };
}

async function signedJob(workspaceRepo: string, overrides: Partial<JobEnvelope> = {}): Promise<SignedJobEnvelope> {
    return signJob(
        {
            jobId: 'job-server-1',
            dispatchId: 1,
            deadlineAt: '2099-01-01T00:00:00.000Z',
            fromRuntimeKey: TEST_RUNTIME_KEY,
            toRuntimeKey: AGY_RUNTIME_KEY,
            workspaceRef: { repo: workspaceRepo },
            workerId: 'worker-build',
            flowId: 'that-tinh-tran',
            prompt: PROMPT,
            policy: { adapter: 'dry', dryRun: true },
            modelTier: 'balanced',
            evidenceRequirements: {},
            createdAt: new Date().toISOString(),
            nonce: 'nonce-server-1',
            ...overrides,
        },
        REMOTE_SECRET,
    );
}

function postJobs(url: string, body: unknown, token?: string): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    return fetch(`${url}/jobs`, { method: 'POST', headers, body: JSON.stringify(body) });
}

/** True when the per-workspace lock file still exists (it lives outside the workspace). */
function workspaceLockHeld(workspace: string): boolean {
    return existsSync(resolveWorkspaceLockPath(workspace));
}

describe('remote server (host B)', () => {
    it('serves health without secrets', async () => {
        const temp = makeTempDir();
        const harness = await startHarness(temp.dir);
        try {
            const response = await fetch(`${harness.url}/health`);
            expect(response.status).toBe(200);
            const body = (await response.json()) as { ok: boolean; runtimeKey: string; mode: string };
            expect(body.ok).toBe(true);
            expect(body.runtimeKey).toBe(AGY_RUNTIME_KEY);
            expect(body.mode).toBe('B');
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('rejects missing or wrong bearer tokens', async () => {
        const temp = makeTempDir();
        const harness = await startHarness(temp.dir);
        try {
            const noAuth = await postJobs(harness.url, await signedJob(temp.dir));
            expect(noAuth.status).toBe(401);
            expect(((await noAuth.json()) as { code: string }).code).toBe('AUTH_INVALID');

            const wrongAuth = await postJobs(harness.url, await signedJob(temp.dir), 'wrong-token');
            expect(wrongAuth.status).toBe(401);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('rejects a job signed with a different secret', async () => {
        const temp = makeTempDir();
        const harness = await startHarness(temp.dir);
        try {
            const forged = await signJob(
                {
                    jobId: 'job-forged',
                    dispatchId: 1,
                    deadlineAt: '2099-01-01T00:00:00.000Z',
                    fromRuntimeKey: TEST_RUNTIME_KEY,
                    toRuntimeKey: AGY_RUNTIME_KEY,
                    workspaceRef: { repo: temp.dir },
                    workerId: 'worker-build',
                    flowId: 'that-tinh-tran',
                    prompt: PROMPT,
                    policy: { adapter: 'dry', dryRun: true },
                    modelTier: 'balanced',
                    evidenceRequirements: {},
                    createdAt: new Date().toISOString(),
                    nonce: 'forged',
                },
                'attacker-secret-999',
            );
            const response = await postJobs(harness.url, forged, REMOTE_SECRET);
            expect(response.status).toBe(401);
            expect(((await response.json()) as { code: string }).code).toBe('ENVELOPE_SIGNATURE_INVALID');
            expect(harness.fake.observations).toHaveLength(0);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('rejects a job addressed to another runtime', async () => {
        const temp = makeTempDir();
        const harness = await startHarness(temp.dir);
        try {
            const response = await postJobs(harness.url, await signedJob(temp.dir, { toRuntimeKey: 'dsh:dsh' }), REMOTE_SECRET);
            expect(response.status).toBe(422);
            expect(((await response.json()) as { code: string }).code).toBe('JOB_SCOPE_MISMATCH');
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('rejects missing and out-of-root workspaces before running anything', async () => {
        const temp = makeTempDir('host-runtime-allowed-');
        const outside = makeTempDir('host-runtime-outside-');
        const harness = await startHarness(temp.dir);
        try {
            const missing = await postJobs(harness.url, await signedJob(`${temp.dir}/nope`, { jobId: 'job-missing' }), REMOTE_SECRET);
            expect(missing.status).toBe(422);
            expect(((await missing.json()) as { code: string }).code).toBe('WORKSPACE_MISSING');

            const blocked = await postJobs(harness.url, await signedJob(outside.dir, { jobId: 'job-outside' }), REMOTE_SECRET);
            expect(blocked.status).toBe(422);
            expect(((await blocked.json()) as { code: string }).code).toBe('WORKSPACE_NOT_ALLOWED');
            expect(harness.fake.observations).toHaveLength(0);
        } finally {
            await harness.stop();
            temp.cleanup();
            outside.cleanup();
        }
    });

    it('verifies a requested git commit', async () => {
        const temp = makeTempDir('host-runtime-git-');
        const harness = await startHarness(temp.dir);
        try {
            const { commit } = await initGitRepo(temp.dir);
            const mismatch = await postJobs(
                harness.url,
                await signedJob(temp.dir, { jobId: 'job-commit-bad', workspaceRef: { repo: temp.dir, commit: 'f'.repeat(40) } }),
                REMOTE_SECRET,
            );
            expect(mismatch.status).toBe(422);
            expect(((await mismatch.json()) as { code: string }).code).toBe('WORKSPACE_COMMIT_MISMATCH');

            const match = await postJobs(
                harness.url,
                await signedJob(temp.dir, { jobId: 'job-commit-ok', workspaceRef: { repo: temp.dir, commit } }),
                REMOTE_SECRET,
            );
            expect(match.status).toBe(200);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('runs the worker and returns a signed result with B observation', async () => {
        const temp = makeTempDir();
        const harness = await startHarness(temp.dir);
        try {
            const signedJobEnvelope = await signedJob(temp.dir);
            const response = await postJobs(harness.url, signedJobEnvelope, REMOTE_SECRET);
            expect(response.status).toBe(200);

            const payload = (await response.json()) as unknown;
            const result = await verifyResultSignature(payload, REMOTE_SECRET);
            expect(result.ok).toBe(true);
            expect(result.outcome).toBe('PASS');
            expect(result.jobId).toBe('job-server-1');
            expect(result.remoteRuntimeKey).toBe(AGY_RUNTIME_KEY);
            expect(result.observationId).not.toBe(null);
            // Host B resolved the model from the P5 modelTiers map (worker-build tier = balanced).
            expect(result.evidence.model).toBe('gemini-4-argon-high');
            expect(result.evidence.effort).toBe('high');
            expect(result.evidence.modelSource).toBe('tier');
            expect(result.evidence.errorCode).toBe(undefined);

            expect(harness.fake.observations).toHaveLength(1);
            const observation = harness.fake.observations[0];
            expect(observation.observationId).toBe(result.observationId);
            expect(observation.traceId).toBe('job-server-1');
            expect(observation.runtimeKey).toBe(AGY_RUNTIME_KEY);
            expect(observation.hostId).toBe('agy');
            expect(observation.workerId).toBe('worker-build');
            expect(observation.event).toBe('worker.completed');
            expect(observation.outcome).toBe('PASS');
            expect(observation.idempotencyKey).toBe('job-server-1:worker-build:1');

            const serialized = JSON.stringify(harness.fake.observations) + JSON.stringify(result);
            expect(serialized.includes(PROMPT)).toBe(false);
            expect(serialized.includes(REMOTE_SECRET)).toBe(false);
            expect(serialized.includes(B_HOST_TOKEN)).toBe(false);
            const logs = harness.logs.join('\n');
            expect(logs.includes(PROMPT)).toBe(false);
            expect(logs.includes(REMOTE_SECRET)).toBe(false);
            expect(logs.includes(B_HOST_TOKEN)).toBe(false);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('replays a completed job from the persistent ledger without a second run', async () => {
        const temp = makeTempDir();
        const harness = await startHarness(temp.dir);
        try {
            const signedJobEnvelope = await signedJob(temp.dir);
            const first = await postJobs(harness.url, signedJobEnvelope, REMOTE_SECRET);
            const firstPayload = (await first.json()) as unknown;
            const second = await postJobs(harness.url, signedJobEnvelope, REMOTE_SECRET);
            const secondPayload = (await second.json()) as unknown;
            expect(second.status).toBe(200);
            expect(JSON.stringify(secondPayload)).toBe(JSON.stringify(firstPayload));
            expect(harness.fake.observations).toHaveLength(1);
            expect(harness.logs.some((line) => line.includes('replay job=job-server-1'))).toBe(true);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('replays a job from the ledger after a server restart', async () => {
        const temp = makeTempDir();
        const first = await startHarness(temp.dir);
        const signedJobEnvelope = await signedJob(temp.dir);
        const firstResponse = await postJobs(first.url, signedJobEnvelope, REMOTE_SECRET);
        const firstPayload = await firstResponse.json();
        const ledgerPath = first.ledgerPath;
        await first.stop();

        const fake2 = fakeEso(await makeModeBSnapshot(null, {}, { modelTiers: TIERS }));
        const restarted = await startHarness(temp.dir, { ledgerPath, fetchImpl: fake2.fetchImpl });
        try {
            const replay = await postJobs(restarted.url, signedJobEnvelope, REMOTE_SECRET);
            expect(replay.status).toBe(200);
            expect(await replay.json()).toEqual(firstPayload);
            expect(fake2.observations).toHaveLength(0);
            expect(restarted.logs.some((line) => line.includes('replay job=job-server-1'))).toBe(true);
        } finally {
            await restarted.stop();
            temp.cleanup();
        }
    });

    it('validates the workspace before returning a ledger replay (R7d)', async () => {
        const temp = makeTempDir();
        const harness = await startHarness(temp.dir);
        try {
            const firstJob = await signedJob(temp.dir);
            const first = await postJobs(harness.url, firstJob, REMOTE_SECRET);
            expect(first.status).toBe(200);

            // Same jobId (already in the ledger) but the workspace is no longer valid.
            const badWorkspaceReplay = await signedJob(temp.dir, {
                workspaceRef: { repo: `${temp.dir}/gone` },
            });
            const rejected = await postJobs(harness.url, badWorkspaceReplay, REMOTE_SECRET);
            expect(rejected.status).toBe(422);
            expect(((await rejected.json()) as { code: string }).code).toBe('WORKSPACE_MISSING');

            const validReplay = await postJobs(harness.url, firstJob, REMOTE_SECRET);
            expect(validReplay.status).toBe(200);
            expect(harness.logs.some((line) => line.includes('workspace rejected'))).toBe(true);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('rejects invalid JSON and oversized bodies', async () => {
        const temp = makeTempDir();
        const harness = await startHarness(temp.dir, { maxBodyBytes: 4000 });
        try {
            const badJson = await fetch(`${harness.url}/jobs`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${REMOTE_SECRET}` },
                body: '{not json',
            });
            expect(badJson.status).toBe(400);

            let oversizeStatus = 0;
            try {
                const oversize = await fetch(`${harness.url}/jobs`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', authorization: `Bearer ${REMOTE_SECRET}` },
                    body: JSON.stringify({ envelope: { filler: 'x'.repeat(6000) }, signature: 'a'.repeat(64) }),
                });
                oversizeStatus = oversize.status;
            } catch {
                oversizeStatus = 413; // Bun may reject the body before the handler sees it.
            }
            expect([413, 400]).toContain(oversizeStatus);
            expect(harness.fake.observations).toHaveLength(0);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('refuses to start without a secret or host token', async () => {
        const temp = makeTempDir();
        try {
            expect(() =>
                startRemoteServer({
                    runtimeKey: AGY_RUNTIME_KEY,
                    port: 0,
                    secret: 'short',
                    esoBaseUrl: 'http://eso.test',
                    consumer: TEST_CONSUMER,
                    hostToken: B_HOST_TOKEN,
                }),
            ).toThrow();
            expect(() =>
                startRemoteServer({
                    runtimeKey: AGY_RUNTIME_KEY,
                    port: 0,
                    secret: REMOTE_SECRET,
                    esoBaseUrl: 'http://eso.test',
                    consumer: TEST_CONSUMER,
                    hostToken: '',
                }),
            ).toThrow();
            expect(() =>
                startRemoteServer({
                    runtimeKey: AGY_RUNTIME_KEY,
                    port: 0,
                    secret: REMOTE_SECRET,
                    esoBaseUrl: 'http://eso.test',
                    consumer: TEST_CONSUMER,
                    hostToken: B_HOST_TOKEN,
                }),
            ).toThrow('ESO_REMOTE_ALLOWED_WS');
        } finally {
            temp.cleanup();
        }
    });
    it('rejects expired jobs and replayed nonces', async () => {
        const temp = makeTempDir('hr-server-replay-');
        const harness = await startHarness(temp.dir);
        try {
            const expired = await signedJob(temp.dir, {
                jobId: 'job-expired',
                nonce: 'nonce-expired',
                createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
            });
            const expiredResponse = await postJobs(harness.url, expired, REMOTE_SECRET);
            expect(expiredResponse.status).toBe(422);
            expect((await expiredResponse.json()).code).toBe('JOB_EXPIRED');

            const first = await signedJob(temp.dir, { jobId: 'job-nonce-a', nonce: 'nonce-shared' });
            expect((await postJobs(harness.url, first, REMOTE_SECRET)).status).toBe(200);
            // Different dispatchId => a DIFFERENT ledger key `(fromRuntimeKey, traceId, dispatchId)`,
            // so this envelope reaches the nonce check instead of being served from the ledger.
            const second = await signedJob(temp.dir, { jobId: 'job-nonce-b', dispatchId: 2, nonce: 'nonce-shared' });
            const replayResponse = await postJobs(harness.url, second, REMOTE_SECRET);
            expect(replayResponse.status).toBe(409);
            expect((await replayResponse.json()).code).toBe('JOB_REPLAY');
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('requires TLS beyond loopback or when requireTls is set', async () => {
        const temp = makeTempDir('hr-server-tls-');
        try {
            const base: RemoteServerOptions = {
                runtimeKey: AGY_RUNTIME_KEY,
                port: 0,
                host: '0.0.0.0',
                secret: REMOTE_SECRET,
                esoBaseUrl: 'http://eso.test',
                consumer: TEST_CONSUMER,
                hostToken: B_HOST_TOKEN,
                allowedWorkspaces: [temp.dir],
            };
            expect(() => startRemoteServer(base)).toThrow(/TLS is required/);
            expect(() => startRemoteServer({ ...base, host: '127.0.0.1', requireTls: true })).toThrow(/TLS is required/);
        } finally {
            temp.cleanup();
        }
    });

    it('rejects mTLS config without server TLS material', () => {
        expect(() => startRemoteServer({
            runtimeKey: AGY_RUNTIME_KEY,
            port: 0,
            host: '127.0.0.1',
            secret: REMOTE_SECRET,
            esoBaseUrl: 'http://eso.test',
            consumer: TEST_CONSUMER,
            hostToken: B_HOST_TOKEN,
            allowedWorkspaces: ['/tmp'],
            mtls: { ca: 'ca.pem' },
        })).toThrow(/mTLS requires/);
    });

    it('P1.2: rejects expired deadlineAt (422 JOB_EXPIRED) without calling adapter', async () => {
        const temp = makeTempDir();
        let adapterCalls = 0;
        const harness = await startHarness(temp.dir, {
            adapterOverride: {
                name: 'dry',
                async run() {
                    adapterCalls += 1;
                    return { adapter: 'dry', command: ['dry'], ok: true, exitCode: 0, stdout: 'OUTCOME: PASS', stderr: '', durationMs: 0, timedOut: false, blocked: false, dry: true };
                },
            },
        });
        try {
            const expired = await signedJob(temp.dir, { deadlineAt: '2020-01-01T00:00:00.000Z' });
            const res = await postJobs(harness.url, expired, REMOTE_SECRET);
            expect(res.status).toBe(422);
            expect(((await res.json()) as { code: string }).code).toBe('JOB_EXPIRED');
            expect(adapterCalls).toBe(0);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('P1.2: returns 409 JOB_IN_FLIGHT when duplicate dispatch arrives while running', async () => {
        const temp = makeTempDir();
        let releaseRun!: () => void;
        const gate = new Promise<void>((resolve) => {
            releaseRun = resolve;
        });
        let started!: () => void;
        const startedPromise = new Promise<void>((resolve) => {
            started = resolve;
        });
        const harness = await startHarness(temp.dir, {
            adapterOverride: {
                name: 'dry',
                async run() {
                    started();
                    await gate;
                    return { adapter: 'dry', command: ['dry'], ok: true, exitCode: 0, stdout: 'OUTCOME: PASS', stderr: '', durationMs: 0, timedOut: false, blocked: false, dry: true };
                },
            },
        });
        try {
            const firstEnv = await signedJob(temp.dir, { traceId: 'trace-flight', dispatchId: 1 });
            const secondEnv = await signedJob(temp.dir, { traceId: 'trace-flight', dispatchId: 1, nonce: 'nonce-2' });
            const firstReq = postJobs(harness.url, firstEnv, REMOTE_SECRET);
            await startedPromise;
            const secondRes = await postJobs(harness.url, secondEnv, REMOTE_SECRET);
            expect(secondRes.status).toBe(409);
            expect(((await secondRes.json()) as { code: string }).code).toBe('JOB_IN_FLIGHT');
            releaseRun();
            const firstRes = await firstReq;
            expect(firstRes.status).toBe(200);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('P1.2: returns 200 cached ledger result even when createdAt is outside replay window', async () => {
        const temp = makeTempDir();
        const harness = await startHarness(temp.dir);
        try {
            const first = await signedJob(temp.dir, { traceId: 'trace-old', dispatchId: 1 });
            const res1 = await postJobs(harness.url, first, REMOTE_SECRET);
            expect(res1.status).toBe(200);

            const staleRetry = await signedJob(temp.dir, {
                traceId: 'trace-old',
                dispatchId: 1,
                createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
                deadlineAt: '2020-01-01T00:00:00.000Z',
                nonce: 'nonce-retry-late',
            });
            const res2 = await postJobs(harness.url, staleRetry, REMOTE_SECRET);
            expect(res2.status).toBe(200);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('P1.4: returns 409 WORKSPACE_BUSY when another job holds the workspace lock without calling adapter', async () => {
        const temp = makeTempDir();
        let releaseRun!: () => void;
        const gate = new Promise<void>((resolve) => {
            releaseRun = resolve;
        });
        let started!: () => void;
        const startedPromise = new Promise<void>((resolve) => {
            started = resolve;
        });
        let adapterCalls = 0;
        const harness = await startHarness(temp.dir, {
            adapterOverride: {
                name: 'dry',
                async run() {
                    adapterCalls += 1;
                    started();
                    await gate;
                    return { adapter: 'dry', command: ['dry'], ok: true, exitCode: 0, stdout: 'OUTCOME: PASS', stderr: '', durationMs: 0, timedOut: false, blocked: false, dry: true };
                },
            },
        });
        try {
            const job1 = await signedJob(temp.dir, { jobId: 'job-a', traceId: 'trace-a', dispatchId: 1 });
            const job2 = await signedJob(temp.dir, { jobId: 'job-b', traceId: 'trace-b', dispatchId: 1, nonce: 'nonce-b' });
            const req1 = postJobs(harness.url, job1, REMOTE_SECRET);
            await startedPromise;
            const res2 = await postJobs(harness.url, job2, REMOTE_SECRET);
            expect(res2.status).toBe(409);
            expect(((await res2.json()) as { code: string }).code).toBe('WORKSPACE_BUSY');
            expect(adapterCalls).toBe(1);
            releaseRun();
            expect((await req1).status).toBe(200);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('admission: a WORKSPACE_BUSY rejection does not burn the nonce, so the same envelope retries to 200', async () => {
        const temp = makeTempDir('hr-server-admission-');
        let releaseRun!: () => void;
        const gate = new Promise<void>((resolve) => {
            releaseRun = resolve;
        });
        let started!: () => void;
        const startedPromise = new Promise<void>((resolve) => {
            started = resolve;
        });
        const harness = await startHarness(temp.dir, {
            adapterOverride: {
                name: 'dry',
                async run() {
                    started();
                    await gate;
                    return { adapter: 'dry', command: ['dry'], ok: true, exitCode: 0, stdout: 'OUTCOME: PASS', stderr: '', durationMs: 0, timedOut: false, blocked: false, dry: true };
                },
            },
        });
        try {
            // B is a distinct job that keeps its own signed envelope and nonce throughout.
            const jobA = await signedJob(temp.dir, { jobId: 'job-a', traceId: 'trace-a', dispatchId: 1, nonce: 'nonce-a' });
            const jobB = await signedJob(temp.dir, { jobId: 'job-b', traceId: 'trace-b', dispatchId: 2, nonce: 'nonce-b' });

            const reqA = postJobs(harness.url, jobA, REMOTE_SECRET);
            await startedPromise;

            // B is rejected by the workspace lock — it must NOT have consumed its nonce.
            const busy = await postJobs(harness.url, jobB, REMOTE_SECRET);
            expect(busy.status).toBe(409);
            expect(((await busy.json()) as { code: string }).code).toBe('WORKSPACE_BUSY');

            releaseRun();
            expect((await reqA).status).toBe(200);

            // The caller's legitimate retry sends the SAME signed envelope B (same nonce).
            const retry = await postJobs(harness.url, jobB, REMOTE_SECRET);
            const retryBody = (await retry.json()) as { code?: string; envelope?: { jobId: string } };
            expect(retryBody.code).toBeUndefined();
            expect(retry.status).toBe(200);
            expect(retryBody.envelope?.jobId).toBe('job-b');
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('admission: re-submitting an identical envelope after completion is served from the ledger, not re-run', async () => {
        const temp = makeTempDir('hr-server-replay-after-');
        let adapterCalls = 0;
        const harness = await startHarness(temp.dir, {
            adapterOverride: {
                name: 'dry',
                async run() {
                    adapterCalls += 1;
                    return { adapter: 'dry', command: ['dry'], ok: true, exitCode: 0, stdout: 'OUTCOME: PASS', stderr: '', durationMs: 0, timedOut: false, blocked: false, dry: true };
                },
            },
        });
        try {
            const envelope = await signedJob(temp.dir, { jobId: 'job-dup', traceId: 'trace-dup', dispatchId: 1, nonce: 'nonce-dup' });

            const first = await postJobs(harness.url, envelope, REMOTE_SECRET);
            expect(first.status).toBe(200);
            const firstSigned = (await first.json()) as { envelope: { nonce: string; jobId: string } };
            expect(adapterCalls).toBe(1);

            // Same envelope (same jobId + traceId + dispatchId) => same ledger key. Ordered BEFORE the
            // nonce check, the cached 200 is the correct answer: the job is finished, and answering
            // with its own signed result is what makes a lost response safe to retry. A completed
            // job must never be re-executed. JOB_REPLAY remains the backstop when the ledger entry
            // is no longer there (TTL expiry / different job sharing a nonce).
            const second = await postJobs(harness.url, envelope, REMOTE_SECRET);
            expect(second.status).toBe(200);
            const secondSigned = (await second.json()) as { envelope: { nonce: string; jobId: string } };
            expect(adapterCalls).toBe(1);
            // Byte-identical: the SAME cached result is replayed, not a freshly built one.
            expect(secondSigned).toEqual(firstSigned);
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });

    it('admission: a failing result build releases the lock and the in-flight marker so a retry is not 409', async () => {
        const temp = makeTempDir('hr-server-admit-fail-');
        // The step's adapter is the override's `name`, and resultFromReport copies it into
        // `evidence.adapter`, which the result validator caps at 30 chars. A name longer than that
        // runs the job successfully and THEN makes signResult throw — exactly the window that used
        // to leave the ledger key in_flight with the workspace lock never released.
        const OVERLONG_ADAPTER = `dry-${'x'.repeat(40)}`;
        expect(OVERLONG_ADAPTER.length).toBeGreaterThan(30);
        let adapterCalls = 0;
        const harness = await startHarness(temp.dir, {
            adapterOverride: {
                name: OVERLONG_ADAPTER,
                async run() {
                    adapterCalls += 1;
                    return { adapter: OVERLONG_ADAPTER, command: ['dry'], ok: true, exitCode: 0, stdout: 'OUTCOME: PASS', stderr: '', durationMs: 0, timedOut: false, blocked: false, dry: true };
                },
            },
        });
        try {
            const failing = await signedJob(temp.dir, {
                jobId: 'job-warn',
                traceId: 'trace-warn',
                dispatchId: 1,
                nonce: 'nonce-warn',
            });
            const first = await postJobs(harness.url, failing, REMOTE_SECRET);
            expect(first.status).not.toBe(200);
            expect(adapterCalls).toBe(1);
            // The lock is released, so the workspace is free again.
            expect(workspaceLockHeld(temp.dir)).toBe(false);

            // A retry of that same envelope is answered on its own merits: not a stale
            // 409 JOB_IN_FLIGHT (the in-flight marker was cleared) and not 409 JOB_REPLAY (the nonce
            // was rolled back, because the job never completed).
            const retry = await postJobs(harness.url, failing, REMOTE_SECRET);
            const retryBody = (await retry.json()) as { code?: string };
            expect(retryBody.code).not.toBe('JOB_IN_FLIGHT');
            expect(retryBody.code).not.toBe('JOB_REPLAY');
            // It is re-attempted; the trigger is deterministic, so it fails the same way.
            expect(retry.status).toBe(first.status);
            expect(adapterCalls).toBe(2);
            expect(workspaceLockHeld(temp.dir)).toBe(false);

            // The workspace is genuinely free and the admission was rolled back: a healthy job on
            // the SAME workspace + ledger runs to completion instead of meeting an orphaned
            // in_flight entry (the failure above never reached the ledger `set`).
            await harness.stop();
            const healthy = await startHarness(temp.dir, {
                adapterOverride: {
                    name: 'dry',
                    async run() {
                        adapterCalls += 1;
                        return { adapter: 'dry', command: ['dry'], ok: true, exitCode: 0, stdout: 'OUTCOME: PASS', stderr: '', durationMs: 0, timedOut: false, blocked: false, dry: true };
                    },
                },
            });
            try {
                const other = await signedJob(temp.dir, { jobId: 'job-next', traceId: 'trace-next', dispatchId: 1, nonce: 'nonce-next' });
                expect((await postJobs(healthy.url, other, REMOTE_SECRET)).status).toBe(200);
                expect(adapterCalls).toBe(3);
                expect(workspaceLockHeld(temp.dir)).toBe(false);
            } finally {
                await healthy.stop();
            }
        } finally {
            await harness.stop();
            temp.cleanup();
        }
    });
});
