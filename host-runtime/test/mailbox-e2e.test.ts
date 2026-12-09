import { afterAll, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import type { ChildProcessLike } from 'node:child_process';

import { postJobToMailbox, listPendingFor, postSignedEnvelopeToMailbox, ackMailboxMessage } from '../src/remote/mailbox-transport';
import { signResult, createNonce, verifyResultSignature, verifyJobSignature } from '../src/remote/envelope';
import type { JobEnvelope, ResultEnvelope } from '../src/remote/envelope';
import { AGY_RUNTIME_KEY, REMOTE_SECRET, TEST_RUNTIME_KEY } from './remote-fixtures';

/**
 * `P3` step 3 — end-to-end across a REAL ESO control plane process.
 *
 *   host A (tokenA) --POST signed job--> ESO --GET--> host B (tokenB) verifies + signs the result
 *   host A (tokenA) <--GET signed result-- ESO <--POST-- host B (tokenB)
 *
 * The control plane runs as its own `bun` process and is spoken to over HTTP. It is deliberately NOT
 * imported: a source import from `host-runtime/test` pulls the whole `eso` graph into this project's
 * tsc program, which sets `"types": []` — that broke `bun run typecheck` with ~90 foreign errors the
 * moment the import existed. A process boundary keeps the two type environments apart.
 *
 * Gated on `ESO_TEST_DB_URL` (the control plane needs Postgres). Without it these are registered
 * with `it.skip`, so a missing database shows as SKIPPED in the summary — an early `return` would
 * have reported them as passing and hidden the fact that nothing ran.
 */

const DB_URL = process.env.ESO_TEST_DB_URL ?? '';
const ENABLED = Boolean(DB_URL);
/** Registered as skipped (not passing) when there is no database to talk to. */
const run = ENABLED ? it : it.skip;

/**
 * Unique per run. A fixed id leaks into Postgres: the second run then fails `409 CONSUMER_EXISTS`
 * on setup, which looks like a mailbox bug but is only leftover state. A fresh id per run also
 * guarantees the run cannot inherit configuration a previous run left behind.
 */
const RUN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const CONSUMER = `e2e-mailbox-${RUN_ID}`;
const CONSUMER_ROOT = `/tmp/e2e-consumer-${RUN_ID}`;
// Host runtimes are also per-run: reusing a fixed key would overwrite the previous run's row (and
// its issued tokens), so a later run could act on state it never created.
const HOST_A = `cursor:cursor-agent-${RUN_ID}`;
const HOST_B = `agy:agy-${RUN_ID}`;
void TEST_RUNTIME_KEY;
void AGY_RUNTIME_KEY;
const OPERATOR_TOKEN = 'e2e-operator-token';

interface EsoProc {
    url: string;
    child: ChildProcessLike;
}

interface Context {
    eso: EsoProc;
    tokenA: string;
    tokenB: string;
}

function repoRoot(): string {
    return new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
}

/**
 * Boot the control plane as its own process.
 *
 * The env names are the ones `auth.ts` reads (`ESO_AUTH_USER`, `ESO_AUTH_PASSWORD`, `ESO_API_TOKEN`).
 * Guessing `ESO_OPERATOR_*` made the server exit before binding, and because stderr was piped but
 * never read, the only symptom was an empty "did not report LISTEN" message.
 */
async function startEso(): Promise<EsoProc> {
    const serverPath = `${repoRoot()}/eso/control-plane/src/main.ts`;
    mkdirSync(CONSUMER_ROOT, { recursive: true });
    const child = spawn('bun', [serverPath], {
        cwd: `${repoRoot()}/eso/control-plane`,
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
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`ESO control plane did not report LISTEN within 30s\nstdout: ${stdout.slice(-500)}\nstderr: ${stderr.slice(-2000)}`));
        }, 30_000);
        child.stdout?.on('data', (chunk: string) => {
            stdout += chunk;
            const match = /LISTEN:(\d+)/.exec(stdout);
            if (match) {
                clearTimeout(timer);
                resolve({ url: `http://127.0.0.1:${match[1]}`, child });
            }
        });
        child.stderr?.on('data', (chunk: string) => {
            stderr += chunk;
        });
        child.on('close', (code: number | null) => {
            clearTimeout(timer);
            // Exiting before LISTEN is a startup failure: report stderr instead of timing out blind.
            reject(new Error(`ESO control plane exited with code ${code} before LISTEN\nstdout: ${stdout.slice(-500)}\nstderr: ${stderr.slice(-2000)}`));
        });
        child.on('error', (error: Error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

/** Admin call whose non-2xx must fail loudly: a silent 422 here surfaced later as a confusing 401. */
async function admin(url: string, method: string, body: unknown): Promise<any> {
    const response = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(`${method} ${url} -> ${response.status}: ${JSON.stringify(payload).slice(0, 300)}`);
    }
    return payload;
}

let esoPromise: Promise<EsoProc> | null = null;

/**
 * Kill the control plane once the file finishes. Each spawn holds a Postgres pool, and Postgres
 * refuses the eleventh client with `53300 too many clients already`; a leaked process per run turns
 * the next run into a failure that looks like a mailbox bug.
 */
function killEso(): void {
    void esoPromise?.then((eso) => {
        try { eso.child.kill('SIGKILL'); } catch { /* already gone */ }
    }).catch(() => undefined);
}
let provisioned: Promise<Context> | null = null;

afterAll(killEso);

async function ctx(): Promise<Context | null> {
    if (!ENABLED) return null;
    if (!provisioned) {
        provisioned = (async () => {
            if (!esoPromise) esoPromise = startEso();
            const eso = await esoPromise;
            await admin(`${eso.url}/api/v1/consumers`, 'POST', { id: CONSUMER, name: CONSUMER, root: CONSUMER_ROOT });
            const registeredHosts = new Set<string>();
            for (const runtimeKey of [HOST_A, HOST_B]) {
                const [hostId, runtimeId] = runtimeKey.split(':');
                // A runtime belongs to a host, and `putHostRuntime` answers 404 "Host not
                // registered" until the parent host exists. Register each host once.
                if (!registeredHosts.has(hostId)) {
                    await admin(`${eso.url}/api/v1/hosts/${hostId}`, 'PUT', { hostType: 'workstation', label: hostId });
                    registeredHosts.add(hostId);
                }
                // ESO validates `runtimeKind` against ide-native | cli | acp; a `kind` field is ignored.
                await admin(`${eso.url}/api/v1/hosts/${hostId}/runtimes/${runtimeId}`, 'PUT', {
                    runtimeKind: 'cli',
                    label: runtimeKey,
                });
            }
            const issue = async (runtimeKey: string) => {
                const [hostId, runtimeId] = runtimeKey.split(':');
                const body = await admin(`${eso.url}/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens`, 'POST', { consumerId: CONSUMER });
                const token = String(body?.token ?? '');
                if (!token) throw new Error(`no token issued for ${runtimeKey}`);
                return token;
            };
            return { eso, tokenA: await issue(HOST_A), tokenB: await issue(HOST_B) };
        })();
    }
    return provisioned;
}

const mailboxFor = (c: Context, runtimeKey: string, token: string) => ({
    baseUrl: c.eso.url,
    consumer: CONSUMER,
    authToken: token,
    secret: REMOTE_SECRET,
    fromRuntimeKey: runtimeKey,
});

const jobFor = (dispatchId: number): JobEnvelope => ({
    jobId: `trace-e2e-${dispatchId}`,
    dispatchId,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    traceId: 'trace-e2e',
    fromRuntimeKey: HOST_A,
    toRuntimeKey: HOST_B,
    workspaceRef: { repo: '/tmp/e2e-workspace' },
    workerId: 'worker-build',
    flowId: 'that-tinh-tran',
    prompt: 'do the thing',
    policy: { adapter: 'dry', dryRun: true },
    modelTier: 'standard',
    evidenceRequirements: {},
    createdAt: new Date().toISOString(),
    nonce: createNonce(),
});

const resultFor = (jobId: string, dispatchId: number): ResultEnvelope => ({
    jobId,
    dispatchId,
    ok: true,
    outcome: 'PASS',
    evidence: { outcome: 'PASS', workerId: 'worker-build', adapter: 'dry', model: null, exitCode: 0, durationMs: 7 },
    observationId: 'obs-e2e',
    remoteRuntimeKey: HOST_B,
    at: new Date().toISOString(),
    nonce: createNonce(),
});

describe('mailbox end-to-end across a real ESO process (P3 step 3)', () => {
    run('A posts with tokenA, B reads with tokenB, B posts the result, A verifies it', async () => {
        const c = await ctx();
        if (!c) return;
        const mailboxA = mailboxFor(c, HOST_A, c.tokenA);
        const mailboxB = mailboxFor(c, HOST_B, c.tokenB);
        const job = jobFor(1);

        const posted = await postJobToMailbox(job, mailboxA);
        expect(posted.httpStatus).toBe(202);

        const inbox = await listPendingFor(HOST_B, mailboxB);
        expect(inbox).toHaveLength(1);
        expect(inbox[0].kind).toBe('job');
        expect(inbox[0].dispatchId).toBe(1);

        // B verifies the job itself: ESO never held the HMAC secret.
        const verifiedJob = await verifyJobSignature(inbox[0].signedEnvelope, REMOTE_SECRET);
        expect(verifiedJob.jobId).toBe(job.jobId);

        const signedResult = await signResult(resultFor(verifiedJob.jobId, verifiedJob.dispatchId), REMOTE_SECRET);
        const resultPost = await postSignedEnvelopeToMailbox(
            { fromRuntimeKey: HOST_B, toRuntimeKey: HOST_A, traceId: 'trace-e2e', dispatchId: 1, kind: 'result' },
            signedResult,
            mailboxB,
        );
        expect(resultPost.httpStatus).toBe(202);
        expect(await ackMailboxMessage(inbox[0].msgId, mailboxB)).toBe(true);

        // The acked job is no longer pending for B, but the result is pending for A.
        expect(await listPendingFor(HOST_B, mailboxB)).toHaveLength(0);
        const outbox = await listPendingFor(HOST_A, mailboxA);
        const resultMessage = outbox.find((item) => item.kind === 'result');
        expect(resultMessage).toBeDefined();
        const verifiedResult = await verifyResultSignature(resultMessage!.signedEnvelope, REMOTE_SECRET);
        expect(verifiedResult.outcome).toBe('PASS');
        expect(verifiedResult.jobId).toBe(job.jobId);
    }, 90_000);

    run('a tampered result passes ESO but is rejected by host A', async () => {
        const c = await ctx();
        if (!c) return;
        const mailboxA = mailboxFor(c, HOST_A, c.tokenA);
        const mailboxB = mailboxFor(c, HOST_B, c.tokenB);
        const job = jobFor(2);
        await postJobToMailbox(job, mailboxA);

        const signed = await signResult(resultFor(job.jobId, 2), REMOTE_SECRET);
        // Flip the outcome but keep B's signature: what a hostile relay could attempt.
        const tampered = { ...signed, envelope: { ...signed.envelope, outcome: 'FAIL' } };
        await postSignedEnvelopeToMailbox(
            { fromRuntimeKey: HOST_B, toRuntimeKey: HOST_A, traceId: 'trace-e2e', dispatchId: 2, kind: 'result' },
            tampered,
            mailboxB,
        );

        const outbox = await listPendingFor(HOST_A, mailboxA);
        const resultMessage = outbox.find((item) => item.kind === 'result' && item.dispatchId === 2);
        expect(resultMessage).toBeDefined();
        // ESO stored it happily; only A's signature check stands between this and a forged verdict.
        await expect(verifyResultSignature(resultMessage!.signedEnvelope, REMOTE_SECRET)).rejects.toThrow();
    }, 90_000);

    run('tokenB cannot read host A inbox nor post as host A', async () => {
        const c = await ctx();
        if (!c) return;
        const mailboxA = mailboxFor(c, HOST_A, c.tokenA);
        const asB = { ...mailboxA, authToken: c.tokenB };
        await postJobToMailbox(jobFor(3), mailboxA);

        await expect(listPendingFor(HOST_A, asB)).rejects.toThrow(/AUTH_INVALID/);
        await expect(postJobToMailbox(jobFor(4), asB)).rejects.toThrow(/AUTH_INVALID/);
    }, 90_000);
});
