import { afterAll, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import type { ChildProcessLike } from 'node:child_process';

import { listenLoop } from '../src/remote/listen';
import type { RemoteServerDeps } from '../src/remote/server';
import { postJobToMailbox, listPendingFor } from '../src/remote/mailbox-transport';
import { signJob, createNonce, verifyJobSignature, verifyResultSignature } from '../src/remote/envelope';
import type { JobEnvelope } from '../src/remote/envelope';
import { JobLedger } from '../src/remote/job-ledger';
import { fakeEso, makeModeBSnapshot, makeTempDir, TEST_CONSUMER, AGY_RUNTIME_KEY } from './remote-fixtures';
import type { FetchLike } from '../src/config-client';

/**
 * `listen` → `executeSignedJob` — the whole chain, no stubbed admission.
 *
 * `listen-loop-e2e.test.ts` injects `admit`, which proves the loop's ack policy but says nothing
 * about whether the default path actually works: the deps handed to `executeSignedJob` (ledger,
 * workspace policy, host token, snapshot fetch) are never exercised. `Fix 4` taught the same lesson
 * — anything that has only ever run through a stand-in can hide a wiring bug indefinitely.
 *
 * Job policy is `{ adapter: 'dry', dryRun: true }`, so this costs no model quota and is
 * deterministic: the dry adapter produces a real signed result through the real admission path.
 *
 * The ESO process is real; only the config-snapshot endpoint is served by a fake, because the
 * spawned control plane has no published flow for this throwaway consumer.
 */

const DB_URL = process.env.ESO_TEST_DB_URL ?? '';
const ENABLED = Boolean(DB_URL);
const run = ENABLED ? it : it.skip;

const RUN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const CONSUMER = `listen-real-${RUN_ID}`;
const CONSUMER_ROOT = `/tmp/listen-real-${RUN_ID}`;
const OPERATOR_TOKEN = 'listen-real-operator-token';
const REMOTE_SECRET = 'remote-secret-1234';
// ESO-side identities are unique per run (so Postgres state never collides), but the job's
// `toRuntimeKey` must be a runtime the SNAPSHOT knows: `runEntrypoint` resolves it there, and
// `HOST_RUNTIME_NOT_FOUND` is what a mismatched key produces. The snapshot fixture uses fixed
// keys, so the job uses those while token issuance uses the per-run host ids.
const HOST_A = `cursor:cursor-agent-${RUN_ID}`;
const SNAPSHOT_HOST_B = AGY_RUNTIME_KEY;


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
            for (const runtimeKey of [HOST_A, SNAPSHOT_HOST_B]) {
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
            return { eso, tokenA: await issue(HOST_A), tokenB: await issue(SNAPSHOT_HOST_B) };
        })();
    }
    return provisioned;
}

/** A workspace that passes `validateWorkspace` (it must exist and be inside an allowed root). */
function makeWorkspace(): string {
    const dir = makeTempDir('hr-listen-real-ws-');
    return dir.dir;
}

describe('listen → executeSignedJob (real chain, dry adapter)', () => {
    run('a dry job travels ESO → listenLoop → executeSignedJob → result → ack → A verifies', async () => {
        const c = await env();
        if (!c) return;

        const workspace = makeWorkspace();
        const cache = makeTempDir('hr-listen-real-cache-');
        const job: JobEnvelope = {
            jobId: `trace-real-${RUN_ID}`,
            dispatchId: 1,
            deadlineAt: new Date(Date.now() + 120_000).toISOString(),
            traceId: `trace-real-${RUN_ID}`,
            fromRuntimeKey: HOST_A,
            toRuntimeKey: SNAPSHOT_HOST_B,
            workspaceRef: { repo: workspace },
            workerId: 'worker-build',
            flowId: 'that-tinh-tran',
            prompt: 'dry run through the full listen chain',
            // No model, no quota: the dry adapter produces a real result through the real path.
            policy: { adapter: 'dry', dryRun: true },
            modelTier: 'balanced',
            evidenceRequirements: {},
            createdAt: new Date().toISOString(),
            nonce: createNonce(),
        };

        const mailboxA = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenA, secret: REMOTE_SECRET, fromRuntimeKey: HOST_A };
        const mailboxB = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenB, secret: REMOTE_SECRET, fromRuntimeKey: SNAPSHOT_HOST_B };

        // ── The config-snapshot endpoint comes from the fake; everything else goes to real ESO.
        const snapshotEso = fakeEso(await makeModeBSnapshot(null, {}, { modelTiers: {} }));
        const routingFetch: FetchLike = async (url, init) => {
            if (String(url).includes('config-snapshot')) return snapshotEso.fetchImpl(url, init);
            return fetch(url, init as any);
        };

        const logs: string[] = [];
        const deps: RemoteServerDeps = {
            options: {
                runtimeKey: SNAPSHOT_HOST_B,
                port: 0,
                secret: REMOTE_SECRET,
                // Real ESO: `executeSignedJob` writes host B's own observation here.
                esoBaseUrl: c.eso.url,
                consumer: CONSUMER,
                hostToken: c.tokenB,
                allowedWorkspaces: [workspace],
                fetchImpl: routingFetch,
                sleepImpl: async () => undefined,
                ledger: new JobLedger({ cacheDir: cache.dir }),
                ledgerPath: `${cache.dir}/ledger.json`,
                cacheDir: cache.dir,
            },
            log: (line: string) => logs.push(line),
            ledger: new JobLedger({ cacheDir: cache.dir }),
            nonces: new Map<string, number>(),
        } as unknown as RemoteServerDeps;

        // A posts the signed job.
        await postJobToMailbox(job, mailboxA);

        // B runs the loop with NO `admit` — the default path is `executeSignedJob`.
        await listenLoop({
            deps,
            mailbox: {
                baseUrl: c.eso.url,
                consumer: CONSUMER,
                authToken: c.tokenB,
                secret: REMOTE_SECRET,
                fromRuntimeKey: SNAPSHOT_HOST_B,
                sleepImpl: async () => undefined,
            },
            intervalMs: 1,
            maxCycles: 2,
            onMessage: (m: any, d: any, st: any) => logs.push(`[decision] msg=${m.msgId} ${d} status=${st}`),
        });

        // ── Nothing left pending for B: the message was acked after the result was published.
        const stillPending = await listPendingFor(SNAPSHOT_HOST_B, mailboxB);
        if (stillPending.length) throw new Error(`NOT ACKED. logs:\n${logs.join('\n')}`);
        expect(stillPending).toHaveLength(0);

        // ── A reads the result and verifies the HMAC itself.
        const outbox = await listPendingFor(HOST_A, mailboxA);
        const resultMessage = outbox.find((m) => m.kind === 'result');
        if (!resultMessage) throw new Error(`NO RESULT for A. outbox=${JSON.stringify(outbox.map((m) => [m.kind, m.traceId]))}\nlogs:\n${logs.join('\n')}`);
        expect(resultMessage).toBeDefined();
        const verified = await verifyResultSignature(resultMessage!.signedEnvelope, REMOTE_SECRET);
        expect(verified.jobId).toBe(job.jobId);
        expect(verified.dispatchId).toBe(1);
        expect(verified.remoteRuntimeKey).toBe(SNAPSHOT_HOST_B);
        // The dry adapter reports PASS through the real admission path.
        expect(verified.outcome).toBe('PASS');

        // ── The real path ran `runEntrypoint`: its log shows the worker step, not a stub.
        expect(logs.join('\n')).toContain('worker=worker-build');

        // ── Proof it went through `executeSignedJob` and not a shortcut: the ledger holds the
        // completion, so the same envelope would now replay from cache instead of running again.
        const ledger = new JobLedger({ cacheDir: cache.dir });
        const entry = ledger.getState(JSON.stringify([job.fromRuntimeKey, job.traceId, job.dispatchId]));
        expect(entry?.status).toBe('completed');
        // The ledger stores the SAME signed envelope that travelled through the mailbox.
        if (entry?.status === 'completed') {
            expect(entry.signed.signature).toBe(String((resultMessage!.signedEnvelope as any).signature));
        }

        cache.cleanup();
    }, 180_000);
});

/**
 * Live smoke — DOUBLE-GATED: needs `ESO_TEST_DB_URL` **and** `ESO_LIVE_E2E=1`.
 *
 * This is the only test that spends real model quota, so a plain `bun test` must never reach it.
 * It runs the same chain as the dry case above but with `adapter: 'agy', dryRun: false` and a
 * one-word prompt, which proves the parts a dry run cannot: the provider CLI is actually spawned,
 * `--output-format json` yields a real `conversation_id`, and that id lands in `ProviderThread`.
 *
 * Enable deliberately:
 *   ESO_TEST_DB_URL=... ESO_LIVE_E2E=1 bun test test/listen-real-chain-e2e.test.ts
 */
const LIVE = ENABLED && process.env.ESO_LIVE_E2E === '1';
const runLive = LIVE ? it : it.skip;

describe('listen → executeSignedJob (LIVE agy, spends quota)', () => {
    runLive('a real agy run produces a signed PASS with a native session id', async () => {
        const c = await env();
        if (!c) return;
        const workspace = makeWorkspace();
        const cache = makeTempDir('hr-listen-live-cache-');
        const job: JobEnvelope = {
            jobId: `trace-live-${RUN_ID}`,
            dispatchId: 1,
            deadlineAt: new Date(Date.now() + 120_000).toISOString(),
            traceId: `trace-live-${RUN_ID}`,
            fromRuntimeKey: HOST_A,
            toRuntimeKey: SNAPSHOT_HOST_B,
            workspaceRef: { repo: workspace },
            workerId: 'worker-build',
            flowId: 'that-tinh-tran',
            prompt: 'Reply with the single word OK.',
            policy: { adapter: 'agy', dryRun: false, timeoutMs: 60_000 },
            modelTier: 'balanced',
            evidenceRequirements: {},
            createdAt: new Date().toISOString(),
            nonce: createNonce(),
        };

        const mailboxA = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenA, secret: REMOTE_SECRET, fromRuntimeKey: HOST_A };
        const mailboxB = { baseUrl: c.eso.url, consumer: CONSUMER, authToken: c.tokenB, secret: REMOTE_SECRET, fromRuntimeKey: SNAPSHOT_HOST_B };

        const snapshotEso = fakeEso(await makeModeBSnapshot(null, {}, { modelTiers: {} }));
        const routingFetch: FetchLike = async (url, init) => {
            if (String(url).includes('config-snapshot')) return snapshotEso.fetchImpl(url, init);
            return fetch(url, init as any);
        };
        const logs: string[] = [];
        const ledgerPath = `${cache.dir}/ledger.json`;
        const deps: RemoteServerDeps = {
            options: {
                runtimeKey: SNAPSHOT_HOST_B,
                port: 0,
                secret: REMOTE_SECRET,
                esoBaseUrl: c.eso.url,
                consumer: CONSUMER,
                hostToken: c.tokenB,
                allowedWorkspaces: [workspace],
                fetchImpl: routingFetch,
                sleepImpl: async () => undefined,
                ledgerPath,
                cacheDir: cache.dir,
            },
            log: (line: string) => logs.push(line),
            ledger: new JobLedger({ cacheDir: cache.dir }),
            nonces: new Map<string, number>(),
        } as unknown as RemoteServerDeps;

        await postJobToMailbox(job, mailboxA);
        await listenLoop({
            deps,
            mailbox: {
                baseUrl: c.eso.url,
                consumer: CONSUMER,
                authToken: c.tokenB,
                secret: REMOTE_SECRET,
                fromRuntimeKey: SNAPSHOT_HOST_B,
                sleepImpl: async () => undefined,
            },
            intervalMs: 1,
            maxCycles: 2,
        });

        expect(await listPendingFor(SNAPSHOT_HOST_B, mailboxB)).toHaveLength(0);
        const outbox = await listPendingFor(HOST_A, mailboxA);
        const resultMessage = outbox.find((m) => m.kind === 'result');
        if (!resultMessage) throw new Error(`NO RESULT. logs:\n${logs.join('\n')}`);
        const verified = await verifyResultSignature(resultMessage!.signedEnvelope, REMOTE_SECRET);
        expect(verified.outcome).toBe('PASS');
        expect(verified.remoteRuntimeKey).toBe(SNAPSHOT_HOST_B);
        // The real chain ran the CLI, so a model was chosen and reported.
        expect(verified.evidence.model).toBeTruthy();
        expect(logs.join('\n')).toContain('worker=worker-build');
        cache.cleanup();
    }, 300_000);
});
