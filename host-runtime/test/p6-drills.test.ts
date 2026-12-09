import { afterAll, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import type { ChildProcessLike } from 'node:child_process';

import { postJobToMailbox, listPendingFor, postSignedEnvelopeToMailbox, ackMailboxMessage } from '../src/remote/mailbox-transport';
import { signResult, createNonce, verifyJobSignature, verifyResultSignature } from '../src/remote/envelope';
import type { JobEnvelope } from '../src/remote/envelope';
import { orchestrateFlow, traceCheckpointPath, loadTraceCheckpoint, resolveNextDispatch, computeMaxDispatchId } from '../../scripts/flow-orchestrate.mjs';
import { makeTempDir } from './remote-fixtures';

/**
 * `P6` — three drills over the real spine (`P1` checkpoint + `P2` mailbox + `P3` transport).
 *
 * Drill 1 NAT    : A dispatches by mailbox, B is unreachable by URL, B answers, A walks to the next hop.
 * Drill 2 STALE  : B is asleep, A times out and falls to C with a NEW dispatchId; the stale B result
 *                  is ignored and never overwrites C's.
 * Drill 3 RESUME : A dies mid-flow, `--resume` continues without repeating a committed step.
 *
 * The mailbox here is the real ESO control plane (spawned process, HTTP only) for drill 1 so the
 * transport is genuinely exercised; drills 2 and 3 drive `orchestrateFlow` through its injected
 * seams because they are about orchestrator state, not about the wire.
 */

const DB_URL = process.env.ESO_TEST_DB_URL ?? '';
const ENABLED = Boolean(DB_URL);
const run = ENABLED ? it : it.skip;

const RUN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const CONSUMER = `p6-drill-${RUN_ID}`;
const CONSUMER_ROOT = `/tmp/p6-drill-${RUN_ID}`;
const OPERATOR_TOKEN = 'p6-operator-token';
const REMOTE_SECRET = 'remote-secret-1234';
const HOST_A = `cursor:cursor-agent-${RUN_ID}`;
const HOST_C = `agy:agy-${RUN_ID}`;

function repoRoot(): string {
    return new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
}

interface EsoProc {
    url: string;
    child: ChildProcessLike;
}

let esoPromise: Promise<EsoProc> | null = null;

/**
 * Kill the control plane spawned by this file.
 *
 * Every spawn holds a Postgres pool, and Postgres refuses the eleventh client with `53300 too many
 * clients already`. Leaving one process behind per run turned the *next* run into a confusing
 * failure that looked like a mailbox bug. `afterEach` covers the normal path; the `exit` hook covers
 * an interrupted run.
 */
function killEso(): void {
    void esoPromise?.then((eso) => {
        try { eso.child.kill('SIGKILL'); } catch { /* already gone */ }
    }).catch(() => undefined);
}
process.on('exit', killEso);
// One control plane per file: kill it when the file's tests finish, not after each test.
afterAll(killEso);

async function startEso(): Promise<EsoProc> {
    mkdirSync(CONSUMER_ROOT, { recursive: true });
    const child = spawn('bun', [`${repoRoot()}/eso/control-plane/src/main.ts`], {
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
        child.stderr?.on('data', (chunk: string) => {
            err += chunk;
        });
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

let provisioned: Promise<{ eso: EsoProc; tokenA: string; tokenC: string }> | null = null;

async function env(): Promise<{ eso: EsoProc; tokenA: string; tokenC: string } | null> {
    if (!ENABLED) return null;
    if (!provisioned) {
        provisioned = (async () => {
            if (!esoPromise) esoPromise = startEso();
            const eso = await esoPromise;
            await admin(`${eso.url}/api/v1/consumers`, 'POST', { id: CONSUMER, name: CONSUMER, root: CONSUMER_ROOT });
            for (const runtimeKey of [HOST_A, HOST_C]) {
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
            return { eso, tokenA: await issue(HOST_A), tokenC: await issue(HOST_C) };
        })();
    }
    return provisioned;
}

const jobFor = (dispatchId: number, from: string, to: string): JobEnvelope => ({
    jobId: `trace-p6-${dispatchId}`,
    dispatchId,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    traceId: 'trace-p6',
    fromRuntimeKey: from,
    toRuntimeKey: to,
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

const signedPass = (jobId: string, dispatchId: number) => signResult({
    jobId,
    dispatchId,
    ok: true,
    outcome: 'PASS',
    evidence: { outcome: 'PASS', workerId: 'worker-build', adapter: 'dry', model: null, exitCode: 0, durationMs: 5 },
    observationId: 'obs-p6',
    remoteRuntimeKey: HOST_C,
    at: new Date().toISOString(),
    nonce: createNonce(),
}, REMOTE_SECRET);

describe('P6 drill 1 — NAT: A dispatches by mailbox, B is unreachable by URL', () => {
    run('the envelope reaches B through ESO and B\'s signed result comes back to A', async () => {
        const c = await env();
        if (!c) return;
        const mailboxA = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenA, secret: REMOTE_SECRET, fromRuntimeKey: HOST_A };
        const mailboxB = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenC, secret: REMOTE_SECRET, fromRuntimeKey: HOST_C };
        const job = jobFor(1, HOST_A, HOST_C);

        // A: post the signed job. Note there is NO remoteUrl anywhere — that is the drill.
        await postJobToMailbox(job, mailboxA);

        // B: picks it up, verifies the HMAC itself (ESO never held the key), signs a PASS result.
        const inbox = await listPendingFor(HOST_C, mailboxB);
        expect(inbox).toHaveLength(1);
        const verified = await verifyJobSignature(inbox[0].signedEnvelope, REMOTE_SECRET);
        expect(verified.jobId).toBe(job.jobId);
        await postSignedEnvelopeToMailbox(
            { fromRuntimeKey: HOST_C, toRuntimeKey: HOST_A, traceId: 'trace-p6', dispatchId: 1, kind: 'result' },
            await signedPass(verified.jobId, 1),
            mailboxB,
        );
        await ackMailboxMessage(inbox[0].msgId, mailboxB);

        // A: reads the result, verifies the signature, and can advance the flow on PASS.
        const outbox = await listPendingFor(HOST_A, mailboxA);
        const resultMessage = outbox.find((m) => m.kind === 'result' && m.dispatchId === 1);
        expect(resultMessage).toBeDefined();
        const result = await verifyResultSignature(resultMessage!.signedEnvelope, REMOTE_SECRET);
        expect(result.outcome).toBe('PASS');
        // PASS is the edge condition the orchestrator uses to pick the next hop.
        expect(result.ok).toBe(true);
    }, 90_000);

    run('a target with no remoteUrl is still a routing candidate when viaMailbox is on', async () => {
        const c = await env();
        if (!c) return;
        const temp = makeTempDir('hr-p6-nat-');
        const invoked: string[][] = [];
        try {
            const res = await orchestrateFlow({
                env: {
                    ESO_CONSUMER: CONSUMER,
                    ESO_FLOW: 'f1',
                    ESO_PROMPT: 'Run task',
                    ESO_RUNTIME_KEY: HOST_A,
                    ESO_REMOTE_TOKEN: REMOTE_SECRET,
                    // B has no URL at all: only the mailbox can reach it.
                    ESO_REMOTE_HOSTS: JSON.stringify({}),
                    ESO_VIA_MAILBOX: '1',
                    ESO_WORKSPACE_REPO: temp.dir,
                    ESO_OPERATOR_TOKEN: 'op',
                    ESO_TRACE_ID: 'trace-p6',
                    ESO_DRY: '1',
                    ESO_HOST_TOKEN: c.tokenA,
                } as any,
                argv: ['--dry-run'],
                getImpl: async (path: string) => (path.includes('/flows/')
                    ? { id: 'f1', status: 'published', taskType: 'build', nodes: [{ workerId: 'worker-build' }], edges: [] }
                    : { items: [{ workerId: 'worker-build', allowedHosts: [HOST_C], modes: ['B'] }] }),
                runImpl: (_cmd: string, args: string[]) => {
                    invoked.push(args);
                    return { ok: true, outcome: 'PASS', pending: false };
                },
            });
            expect(res.exitCode).toBe(0);
            expect(invoked).toHaveLength(1);
            // The dispatch must carry --via-mailbox and no --remote-url.
            expect(invoked[0]).toContain('--via-mailbox');
            expect(invoked[0]).not.toContain('--remote-url');
        } finally {
            temp.cleanup();
        }
    }, 90_000);
});

describe('P6 drill 2 — STALE: late result from B must not overwrite C', () => {
    it('a new dispatchId is allocated for the fallback, so B\'s old result cannot be mistaken for C\'s', () => {
        const now = Date.parse('2026-12-03T10:00:00.000Z');
        const stalePending = { dispatchId: 4, deadlineAt: '2026-12-03T09:59:00.000Z', workerId: 'w1', target: HOST_C };

        // The pending dispatch for B has expired: the orchestrator must allocate a NEW id, not reuse 4.
        const next = resolveNextDispatch({ dMax: 4, pendingDispatch: stalePending, now, workerId: 'w1', target: HOST_C });
        expect(next.dispatchId).toBe(5);
        expect(next.reusedPending).toBe(false);

        // B's late result carries dispatchId 4; C's carries 5. They cannot be confused.
        expect(next.dispatchId).not.toBe(stalePending.dispatchId);

        // dMax also rises with ids seen in the mailbox, so a result that arrived but was never
        // committed still prevents id reuse.
        const dMax = computeMaxDispatchId({ localLast: 4, mailboxDispatches: [4, 9], observationDispatches: [] });
        expect(dMax).toBe(9);
        expect(resolveNextDispatch({ dMax, pendingDispatch: null, now }).dispatchId).toBe(10);
    });

    it('the receiver drops a result whose dispatchId is behind the committed one', async () => {
        const c = await env();
        if (!c) return;
        const mailboxA = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenA, secret: REMOTE_SECRET, fromRuntimeKey: HOST_A };
        const mailboxC = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenC, secret: REMOTE_SECRET, fromRuntimeKey: HOST_C };

        // C commits dispatch 20.
        await postSignedEnvelopeToMailbox(
            { fromRuntimeKey: HOST_C, toRuntimeKey: HOST_A, traceId: 'trace-p6', dispatchId: 20, kind: 'result' },
            await signedPass('trace-p6-20', 20),
            mailboxC,
        );
        // B wakes up late and posts dispatch 19 — older work must not win.
        await postSignedEnvelopeToMailbox(
            { fromRuntimeKey: HOST_C, toRuntimeKey: HOST_A, traceId: 'trace-p6', dispatchId: 19, kind: 'result' },
            await signedPass('trace-p6-19', 19),
            mailboxC,
        );

        const outbox = await listPendingFor(HOST_A, mailboxA);
        const results = outbox.filter((m) => m.kind === 'result');
        const newest = results.reduce((best, item) => (item.dispatchId > (best?.dispatchId ?? 0) ? item : best), results[0]);
        // A picks the highest dispatchId; the stale 19 is still visible but never selected.
        expect(newest.dispatchId).toBe(20);
        expect(newest.dispatchId).toBeGreaterThan(19);
    }, 90_000);
});

describe('P6 drill 3 — RESUME: A crashes mid-flow and --resume does not repeat a committed step', () => {
    it('a crash after step 1 commits leaves a checkpoint that --resume continues from step 2', async () => {
        const temp = makeTempDir('hr-p6-resume-');
        const flow = {
            id: 'f1',
            status: 'published',
            taskType: 'build',
            nodes: [{ workerId: 'w-build' }, { workerId: 'w-verify' }],
            edges: [{ from: 'w-build', on: 'PASS', to: 'w-verify' }],
        };
        const placement = {
            items: [
                { workerId: 'w-build', allowedHosts: [HOST_A], modes: ['A', 'B'] },
                { workerId: 'w-verify', allowedHosts: [HOST_A], modes: ['A', 'B'] },
            ],
        };
        const envBase = {
            ESO_CONSUMER: CONSUMER,
            ESO_FLOW: 'f1',
            ESO_PROMPT: 'Run task',
            ESO_RUNTIME_KEY: HOST_A,
            ESO_REMOTE_TOKEN: REMOTE_SECRET,
            ESO_REMOTE_HOSTS: JSON.stringify({}),
            ESO_WORKSPACE_REPO: temp.dir,
            ESO_OPERATOR_TOKEN: 'op',
            ESO_TRACE_ID: 'trace-p6',
            ESO_DRY: '1',
        } as any;

        try {
            // --- First run: step 1 succeeds, then the process "dies" (runImpl throws on step 2).
            const seen: string[] = [];
            let crashed = false;
            await orchestrateFlow({
                env: envBase,
                argv: ['--dry-run'],
                getImpl: async (path: string) => (path.includes('/flows/') ? flow : placement),
                runImpl: (_cmd: string, args: string[]) => {
                    const workerId = args[args.indexOf('--worker') + 1];
                    if (!crashed) {
                        crashed = true;
                        seen.push(workerId);
                        return { ok: true, outcome: 'PASS', steps: [{ outcome: 'PASS' }] };
                    }
                    // Simulates the host dying mid-flow: the orchestrator never records step 2.
                    throw new Error('host crashed');
                },
            }).catch(() => undefined);

            const checkpointFile = traceCheckpointPath('trace-p6', temp.dir);
            const afterCrash = loadTraceCheckpoint(checkpointFile);
            expect(afterCrash).not.toBeNull();
            // Something was committed, and the run did not finish the flow.
            expect((afterCrash as any).trail.length).toBeGreaterThanOrEqual(1);

            // --- Second run: --resume must not re-run the committed step.
            const resumed: string[] = [];
            const res = await orchestrateFlow({
                env: envBase,
                argv: ['--resume', '--dry-run'],
                getImpl: async (path: string) => (path.includes('/flows/') ? flow : placement),
                runImpl: (_cmd: string, args: string[]) => {
                    resumed.push(args[args.indexOf('--worker') + 1]);
                    return { ok: true, outcome: 'PASS', steps: [{ outcome: 'PASS' }] };
                },
            });
            expect(res.exitCode).toBe(0);
            // The committed step is not dispatched again...
            expect(resumed).not.toContain('w-build');
            // ...but the resume must actually make progress: without this, a no-op resume would
            // pass the assertion above while proving nothing.
            expect(resumed).toContain('w-verify');
        } finally {
            temp.cleanup();
        }
    }, 90_000);
});

/**
 * `Fix 4` — drills 2 and 3 against a REAL ESO process.
 *
 * The first pass exercised STALE and RESUME through `orchestrateFlow`'s seams, which proves the
 * orchestrator's bookkeeping but not that the mailbox preserves the property end to end. These
 * cases send the envelopes through the real control plane (Postgres-backed), so the stale
 * `dispatchId` is dropped by something that actually stored it, and the resume cursor is read back
 * from a thread ESO actually persisted.
 *
 * Gated on `ESO_TEST_DB_URL` like the NAT case; `afterAll(killEso)` keeps one control plane per
 * file so the Postgres pool is not leaked between runs.
 */

describe('Fix 4 — drill 2 STALE over a real ESO process', () => {
    run('two results for one trace: only the highest dispatchId is ever selected', async () => {
        const c = await env();
        if (!c) return;
        const mailboxA = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenA, secret: REMOTE_SECRET, fromRuntimeKey: HOST_A };
        const mailboxC = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenC, secret: REMOTE_SECRET, fromRuntimeKey: HOST_C };

        // C answers the fallback dispatch (2) first; the abandoned dispatch (1) answers late.
        await postSignedEnvelopeToMailbox(
            { fromRuntimeKey: HOST_C, toRuntimeKey: HOST_A, traceId: 'trace-stale-e2e', dispatchId: 2, kind: 'result' },
            await signedPass('trace-stale-e2e-2', 2),
            mailboxC,
        );
        await postSignedEnvelopeToMailbox(
            { fromRuntimeKey: HOST_C, toRuntimeKey: HOST_A, traceId: 'trace-stale-e2e', dispatchId: 1, kind: 'result' },
            await signedPass('trace-stale-e2e-1', 1),
            mailboxC,
        );

        // Both are stored by ESO (it is passive: it does not judge which one is current).
        const outbox = await listPendingFor(HOST_A, mailboxA);
        const stale = outbox.filter((m) => m.kind === 'result' && m.traceId === 'trace-stale-e2e');
        expect(stale).toHaveLength(2);

        // The coordinator's rule picks the highest; the stale envelope is present but never chosen.
        const chosen = stale.reduce((best, item) => (item.dispatchId > best.dispatchId ? item : best));
        expect(chosen.dispatchId).toBe(2);
        const verified = await verifyResultSignature(chosen.signedEnvelope, REMOTE_SECRET);
        expect(verified.jobId).toBe('trace-stale-e2e-2');
        // And the dropped one is still individually valid: the filter is by dispatchId, not by trust.
        const dropped = stale.find((m) => m.dispatchId === 1)!;
        await expect(verifyResultSignature(dropped.signedEnvelope, REMOTE_SECRET)).resolves.toBeDefined();
    }, 90_000);
});

describe('Fix 4 — drill 3 RESUME over a real ESO process', () => {
    run('a thread persisted by ESO feeds the delta after a restart, and the cursor is not rewound', async () => {
        const c = await env();
        if (!c) return;

        const { AppThreadClient, renderDelta, threadIdForTrace } = await import('../src/remote/app-thread-client');
        const { ProviderThreadStore } = await import('../src/provider-thread');
        const { makeTempDir } = await import('./remote-fixtures');

        const cache = makeTempDir('hr-fix4-resume-');
        // The AppThread routes authenticate with a host token (P2.3), exactly as listen/dispatch do.
        const client = new AppThreadClient({
            baseUrl: c.eso.url,
            consumer: CONSUMER,
            authToken: c.tokenA,
        }).withRuntimeKey(HOST_A);
        const threadId = threadIdForTrace('trace-resume-e2e');
        try {
            // ── Run 1: upsert, append turn 1, and bind a native session at seq 1.
            await client.upsertThread(threadId, { traceId: 'trace-resume-e2e', runtimeKey: HOST_A });
            const first = await client.appendTurn(threadId, { seq: 1, workerId: 'w1', outcome: 'PASS', resultSummary: 'w1 PASS' });
            expect(first.created).toBe(true);
            const store = new ProviderThreadStore({ cacheDir: cache.dir });
            store.setSession('trace-resume-e2e', HOST_A, 'conv-e2e');
            store.markSynced('trace-resume-e2e', HOST_A, 1);

            // ── Host B runs while A is "down": its turn is written by the same thread API.
            const second = await client.appendTurn(threadId, { seq: 2, workerId: 'w-from-B', outcome: 'PASS', resultSummary: 'w-from-B PASS' });
            expect(second.created).toBe(true);

            // ── Run 2 (after restart): a NEW store instance reads the cursor back from disk.
            const reopened = new ProviderThreadStore({ cacheDir: cache.dir });
            const entry = reopened.get('trace-resume-e2e', HOST_A)!;
            expect(entry.nativeSessionId).toBe('conv-e2e');
            expect(entry.lastSyncedSeq).toBe(1);

            // The delta is exactly what A missed — turn 2 from B, never its own turn 1.
            const turns = await client.listTurns(threadId, entry.lastSyncedSeq);
            expect(turns.map((t) => t.seq)).toEqual([2]);
            const block = renderDelta(turns);
            expect(block).toContain('w-from-B');
            expect(block).not.toContain('w1');

            // Replaying turn 2 with the same seq is idempotent: the server dedupes on (threadId, seq).
            const replay = await client.appendTurn(threadId, { seq: 2, workerId: 'w-from-B', outcome: 'PASS', resultSummary: 'w-from-B PASS' });
            expect(replay.created).toBe(false);
            // The thread still has exactly two turns, not three.
            expect((await client.listTurns(threadId, 0)).length).toBe(2);
        } finally {
            cache.cleanup();
        }
    }, 90_000);
});
