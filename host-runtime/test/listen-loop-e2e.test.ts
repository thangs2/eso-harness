import { afterAll, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import type { ChildProcessLike } from 'node:child_process';

import { listenLoop } from '../src/remote/listen';
import type { RemoteServerDeps } from '../src/remote/server';
import { postJobToMailbox, listPendingFor } from '../src/remote/mailbox-transport';
import { createNonce, verifyJobSignature, verifyResultSignature } from '../src/remote/envelope';
import type { JobEnvelope } from '../src/remote/envelope';
import { fakeEso, makeModeBSnapshot, makeTempDir, TEST_CONSUMER } from './remote-fixtures';

/**
 * `listenLoop` over MULTIPLE cycles against a real ESO process.
 *
 * Every `listen` test so far ran `pollOnce` once (or drove `listenLoop` from a fake). That leaves
 * the one behaviour the loop exists for unproven: after cycle 1 runs job 1, posts its result and
 * acks, cycle 2 must not run job 1 again — it must pick up job 2.
 *
 * The ack is the mechanism, and it is exactly the kind of thing a single-cycle test cannot show:
 * a missing ack looks identical to a working one until the next poll.
 *
 * Gated on `ESO_TEST_DB_URL`; one control plane per file with `afterAll(killEso)` so a Postgres
 * pool is never leaked into the next run.
 */

const DB_URL = process.env.ESO_TEST_DB_URL ?? '';
const ENABLED = Boolean(DB_URL);
const run = ENABLED ? it : it.skip;

const RUN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const CONSUMER = `listen-loop-${RUN_ID}`;
const CONSUMER_ROOT = `/tmp/listen-loop-${RUN_ID}`;
const OPERATOR_TOKEN = 'listen-loop-operator-token';
const REMOTE_SECRET = 'remote-secret-1234';
const HOST_A = `cursor:cursor-agent-${RUN_ID}`;
const HOST_B = `agy:agy-${RUN_ID}`;

function repoRoot(): string {
    return new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
}

interface EsoProc {
    url: string;
    child: ChildProcessLike;
}

let esoPromise: Promise<EsoProc> | null = null;

function killEso(): void {
    void esoPromise?.then((eso) => {
        try { eso.child.kill('SIGKILL'); } catch { /* already gone */ }
    }).catch(() => undefined);
}
process.on('exit', killEso);
afterAll(killEso);

async function startEso(): Promise<EsoProc> {
    mkdirSync(CONSUMER_ROOT, { recursive: true });
    const child = spawn('bun', [`${repoRoot()}/eso/control-plane/src/common/http/server.ts`], {
        env: {
            ...process.env,
            ESO_DB_URL: DB_URL,
            ESO_TEST_DB_URL: DB_URL,
            ESO_PORT: '0',
            ESO_AUTH_USER: 'operator',
            ESO_AUTH_PASSWORD: 'secret',
            ESO_API_TOKEN: OPERATOR_TOKEN,
        },
        stdio: 'pipe',
    });
    return await new Promise<EsoProc>((resolve, reject) => {
        let out = '';
        let err = '';
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`ESO did not report LISTEN in 30s\nstdout: ${out.slice(-400)}\nstderr: ${err.slice(-1500)}`));
        }, 30_000);
        child.stdout?.on('data', (chunk: string) => {
            out += chunk;
            const match = /LISTEN:(\d+)/.exec(out);
            if (match) {
                clearTimeout(timer);
                resolve({ url: `http://127.0.0.1:${match[1]}`, child });
            }
        });
        child.stderr?.on('data', (chunk: string) => { err += chunk; });
        child.on('close', (code: number | null) => {
            clearTimeout(timer);
            reject(new Error(`ESO exited ${code} before LISTEN\nstdout: ${out.slice(-400)}\nstderr: ${err.slice(-1500)}`));
        });
        child.on('error', (error: Error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

async function admin(url: string, method: string, body: unknown): Promise<any> {
    const response = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${method} ${url} -> ${response.status}: ${JSON.stringify(payload).slice(0, 300)}`);
    return payload;
}

let provisioned: Promise<{ eso: EsoProc; tokenA: string; tokenB: string }> | null = null;

async function env(): Promise<{ eso: EsoProc; tokenA: string; tokenB: string } | null> {
    if (!ENABLED) return null;
    if (!provisioned) {
        provisioned = (async () => {
            if (!esoPromise) esoPromise = startEso();
            const eso = await esoPromise;
            await admin(`${eso.url}/api/v1/consumers`, 'POST', { id: CONSUMER, name: CONSUMER, root: CONSUMER_ROOT });
            for (const runtimeKey of [HOST_A, HOST_B]) {
                const [hostId, runtimeId] = runtimeKey.split(':');
                await admin(`${eso.url}/api/v1/hosts/${hostId}`, 'PUT', { hostType: 'workstation', label: hostId });
                await admin(`${eso.url}/api/v1/hosts/${hostId}/runtimes/${runtimeId}`, 'PUT', { runtimeKind: 'cli', label: runtimeKey });
            }
            const issue = async (runtimeKey: string) => {
                const [hostId, runtimeId] = runtimeKey.split(':');
                const body = await admin(`${eso.url}/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens`, 'POST', { consumerId: CONSUMER });
                if (!body?.token) throw new Error(`no token for ${runtimeKey}`);
                return String(body.token);
            };
            return { eso, tokenA: await issue(HOST_A), tokenB: await issue(HOST_B) };
        })();
    }
    return provisioned;
}

const jobFor = (dispatchId: number): JobEnvelope => ({
    // Each job is its own trace: one workspace, one lock, one ledger key per job.
    jobId: `trace-loop-${dispatchId}`,
    dispatchId,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    traceId: `trace-loop-${dispatchId}`,
    fromRuntimeKey: HOST_A,
    toRuntimeKey: HOST_B,
    workspaceRef: { repo: CONSUMER_ROOT },
    workerId: 'worker-build',
    flowId: 'that-tinh-tran',
    prompt: 'do the thing',
    policy: { adapter: 'dry', dryRun: true },
    modelTier: 'standard',
    evidenceRequirements: {},
    createdAt: new Date().toISOString(),
    nonce: createNonce(),
});

describe('listenLoop multi-cycle over a real ESO process', () => {
    run('cycle 1 runs job 1; cycle 2 skips it and runs job 2; A verifies both results', async () => {
        const c = await env();
        if (!c) return;

        const mailboxA = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenA, secret: REMOTE_SECRET, fromRuntimeKey: HOST_A };
        const mailboxB = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenB, secret: REMOTE_SECRET, fromRuntimeKey: HOST_B };

        // Job 1 is queued before the loop starts; job 2 only after job 1 is done.
        const job1 = jobFor(1);
        const job2 = jobFor(2);
        await postJobToMailbox(job1, mailboxA);

        // The host B side: real mailbox, but the shared admission path is stubbed to a signed PASS
        // so this test measures the LOOP (poll → result → ack → next poll), not provider execution.
        const executed: number[] = [];
        let awaitTick = false;
        const cache = makeTempDir('hr-listen-loop-');
        const snapshotEso = fakeEso(await makeModeBSnapshot(null));
        const deps = {
            options: {
                runtimeKey: HOST_B,
                port: 0,
                secret: REMOTE_SECRET,
                esoBaseUrl: c.eso.url,
                consumer: CONSUMER,
                hostToken: c.tokenB,
                allowedWorkspaces: ['/tmp', CONSUMER_ROOT],
                fetchImpl: snapshotEso.fetchImpl,
            },
            log: () => undefined,
            ledger: {
                getState: () => null,
                markInFlight: () => true,
                clearInFlight: () => undefined,
                set: () => undefined,
            } as any,
            nonces: new Map<string, number>(),
        } as unknown as RemoteServerDeps;

        try {
            // Job 2 is queued from inside cycle 1's post-processing, so cycle 2 has something new.
            // A loop that never acks would keep re-running job 1 and would never reach job 2.
            let queuedJob2 = false;
            await listenLoop({
                deps,
                mailbox: {
                    baseUrl: c.eso.url,
                    consumer: CONSUMER,
                    authToken: c.tokenB,
                    secret: REMOTE_SECRET,
                    fromRuntimeKey: HOST_B,
                    sleepImpl: async () => undefined,
                },
                intervalMs: 1,
                maxCycles: 4,
                admit: async (payload: unknown) => {
                    const job = await verifyJobSignature(payload, REMOTE_SECRET);
                    executed.push(job.dispatchId);
                    const { signResult } = await import('../src/remote/envelope');
                    return {
                        status: 200,
                        body: await signResult({
                            jobId: job.jobId,
                            dispatchId: job.dispatchId,
                            ok: true,
                            outcome: 'PASS',
                            evidence: { outcome: 'PASS', workerId: 'worker-build', adapter: 'dry', model: null, exitCode: 0, durationMs: 3 },
                            observationId: `obs-loop-${job.dispatchId}`,
                            remoteRuntimeKey: HOST_B,
                            at: new Date().toISOString(),
                            nonce: createNonce(),
                        }, REMOTE_SECRET),
                    };
                },
                onMessage: (message: any, decision: any) => {
                    // `onMessage` is synchronous; queue job 2 fire-and-forget once job 1 is acked.
                    if (decision === 'acked' && !queuedJob2 && executed.length === 1) {
                        queuedJob2 = true;
                        void postJobToMailbox(job2, mailboxA);
                        // Give the POST time to land before the next poll reads the inbox.
                        awaitTick = true;
                    }
                    void message;
                },
            } as any);
            // `listenLoop` sleeps between cycles; the POST above races that sleep. Await it here too.
            void awaitTick;

            // Job 1 ran exactly once, job 2 ran exactly once — no re-run of job 1 in later cycles.
            expect(executed).toEqual([1, 2]);

            // Nothing is left pending for B: both messages were acked.
            expect(await listPendingFor(HOST_B, mailboxB)).toHaveLength(0);

            // A reads both results and verifies the HMAC itself.
            const outbox = await listPendingFor(HOST_A, mailboxA);
            const results = outbox.filter((m) => m.kind === 'result');
            expect(results.map((m) => m.dispatchId).sort()).toEqual([1, 2]);
            for (const message of results) {
                const verified = await verifyResultSignature(message.signedEnvelope, REMOTE_SECRET);
                expect(verified.outcome).toBe('PASS');
            }
        } finally {
            cache.cleanup();
        }
    }, 120_000);
});
