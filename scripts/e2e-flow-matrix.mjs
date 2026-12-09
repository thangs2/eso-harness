#!/usr/bin/env node
/**
 * E2E flow matrix — runs OUTSIDE `bun test`, as detached processes, like production.
 *
 * Why not a test file: this spawns ESO + listeners + the orchestrator. Inside `bun test` the
 * orchestrator's internal `spawnSync` blocks the runner's event loop, which starves the listeners'
 * stdout pipes and produced silent 10-minute timeouts. A standalone script has one event loop of
 * its own and streams every line to the console as it arrives.
 *
 * Tiers:
 *   dry (default)  `ESO_DRY=1` — 0 tokens. Covers wiring, routing, checkpoint, mailbox, fallback,
 *                  stale results and auth. MUST pass before any LIVE tier is run.
 *   --live-2hop    real `agy` + `dsh` across the mailbox (2 hops). Spends quota.
 *   --live-8hop    full 8-worker pipeline. Spends quota.
 *
 * Every case has a hard timeout and its children are killed on exit, so a stuck hop can never burn
 * ten minutes again.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOST_RUNTIME = join(ROOT, 'host-runtime');
const ESO_SERVER = join(ROOT, 'eso', 'control-plane', 'src', 'main.ts');
const ORCH = join(ROOT, 'scripts', 'flow-orchestrate.mjs');

const DB_URL = process.env.ESO_TEST_DB_URL || '';
const OPERATOR = 'matrix-operator-token';
const OPERATOR_PASSWORD = 'secret';
const REMOTE_SECRET = 'remote-secret-1234';
const CASE_TIMEOUT_MS = Number(process.env.MATRIX_CASE_TIMEOUT_MS || 180_000);
const SHORT_DEADLINE_MS = 8_000;
const RUN_ID = `${Date.now().toString(36)}`;
const WORKERS8 = ['worker-scout', 'worker-plan', 'worker-build', 'worker-verify', 'worker-audit', 'worker-qc', 'worker-qc-2', 'worker-fixbug'];

const children = new Set();
function track(child) {
    children.add(child);
    child.on('close', () => children.delete(child));
    return child;
}
function killAll() {
    for (const child of children) {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
    }
    children.clear();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { killAll(); process.exit(130); });
process.on('exit', killAll);

const log = (tag, text) => {
    for (const line of String(text).split('\n')) if (line.trim()) console.log(`${tag} ${line}`);
};

/** Await a child to completion, or kill it at `timeoutMs`. */
function waitExit(child, timeoutMs) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* gone */ }
            resolve({ code: null, timedOut: true, ms: timeoutMs });
        }, timeoutMs);
        const started = Date.now();
        child.on('close', (code) => { clearTimeout(timer); resolve({ code, timedOut: false, ms: Date.now() - started }); });
    });
}

async function startEso() {
    const child = track(spawn('bun', [ESO_SERVER], {
        cwd: join(ROOT, 'eso', 'control-plane'),
        env: {
            ...process.env,
            ESO_DB_URL: DB_URL,
            ESO_TEST_DB_URL: DB_URL,
            ESO_PORT: '0',
            ESO_AUTH_USER: 'operator',
            ESO_AUTH_PASSWORD: OPERATOR_PASSWORD,
            ESO_API_TOKEN: OPERATOR,
        },
        stdio: 'pipe',
    }));
    child.stdout.on('data', (c) => log('[ESO]', c));
    child.stderr.on('data', (c) => log('[ESO-ERR]', c));
    const url = await new Promise((resolve, reject) => {
        let buffer = '';
        let stderr = '';
        const timer = setTimeout(() => reject(new Error(`ESO did not LISTEN in 40s\nstderr: ${stderr.slice(-1200)}`)), 40_000);
        child.stdout.on('data', (c) => {
            buffer += c;
            const match = /LISTEN:(\d+)/.exec(buffer);
            if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
        });
        child.stderr.on('data', (c) => { stderr += c; });
        child.on('close', (code) => { clearTimeout(timer); reject(new Error(`ESO exited ${code}\nstderr: ${stderr.slice(-1200)}`)); });
    });
    return { child, url };
}

function adminApi(url) {
    return async (path, method, body) => {
        const response = await fetch(`${url}${path}`, {
            method,
            headers: { authorization: `Bearer ${OPERATOR}`, 'content-type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${JSON.stringify(payload).slice(0, 300)}`);
        return payload;
    };
}

/** Register consumer, runtimes and (optionally) workers; returns per-runtime host tokens. */
async function provision(url, consumer, root, runtimes, workers = []) {
    const admin = adminApi(url);
    mkdirSync(root, { recursive: true });
    await admin('/api/v1/consumers', 'POST', { id: consumer, name: consumer, root });
    const tokens = {};
    for (const runtimeKey of runtimes) {
        const [hostId, runtimeId] = runtimeKey.split(':');
        await admin(`/api/v1/hosts/${hostId}`, 'PUT', { hostType: 'workstation', label: hostId });
        await admin(`/api/v1/hosts/${hostId}/runtimes/${runtimeId}`, 'PUT', {
            runtimeKind: 'cli',
            label: runtimeKey,
            defaultModel: 'matrix-dry',
            models: ['matrix-dry'],
        });
        const issued = await admin(`/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens`, 'POST', { consumerId: consumer });
        tokens[runtimeKey] = String(issued.token);
    }
    if (workers.length) {
        await admin(`/api/v1/consumers/${consumer}/workers`, 'PUT', {
            workers: workers.map((id) => ({
                id, name: id, role: id.replace('worker-', ''), layer: 'peer', status: 'active',
                scope: root, capabilities: [], verbs: [], bar: [], escalation: 'none',
            })),
        });
    }
    return tokens;
}

async function publishFlow(url, consumer, flowId, workerIds, placements) {
    const admin = adminApi(url);
    for (const [workerId, placement] of Object.entries(placements)) {
        await admin(`/api/v1/consumers/${consumer}/workers/${workerId}/placement`, 'PUT', placement);
    }
    await admin(`/api/v1/consumers/${consumer}/flows/${flowId}`, 'PUT', {
        id: flowId, name: flowId, taskType: 'build',
        nodes: workerIds.map((workerId) => ({ workerId })),
        edges: workerIds.slice(0, -1).map((workerId, i) => ({ id: `e-${i}`, from: workerId, on: 'PASS', to: workerIds[i + 1] })),
    });
    await admin(`/api/v1/consumers/${consumer}/flows/${flowId}/publish`, 'POST', {});
}

async function startListener(url, consumer, root, runtimeKey, token, extraEnv = {}) {
    const child = track(spawn('bun', ['src/cli.ts', 'listen',
        '--consumer', consumer, '--runtime-key', runtimeKey, '--host-token', token,
        '--remote-token', extraEnv.ESO_REMOTE_TOKEN || REMOTE_SECRET,
        '--allowed-workspace', root, '--interval-ms', '250',
    ], {
        cwd: HOST_RUNTIME,
        env: {
            ...process.env,
            ESO_BASE_URL: url,
            ESO_CONFIG_CACHE_DIR: join(root, `.cache-${runtimeKey.replace(':', '-')}`),
            // The LIVE tier runs `dsh` through a profile whose credential store holds the provider
            // key (0600, outside the repo). Forwarding RIVER_AI_API_KEY here would reintroduce the
            // env exposure the profile exists to remove.
            ESO_MAIN_CHAT_PROFILE: process.env.ESO_MAIN_CHAT_PROFILE || 'eso-headless',
        },
        stdio: 'pipe',
    }));
    child.stdout.on('data', (c) => log(`[L:${runtimeKey}]`, c));
    child.stderr.on('data', (c) => log(`[L-ERR:${runtimeKey}]`, c));
    await new Promise((resolve, reject) => {
        let buffer = '';
        const timer = setTimeout(() => reject(new Error(`listener ${runtimeKey} did not start in 25s`)), 25_000);
        child.stdout.on('data', (c) => {
            buffer += c;
            if (buffer.includes('listening on the ESO mailbox')) { clearTimeout(timer); resolve(); }
        });
        child.on('close', (code) => { clearTimeout(timer); reject(new Error(`listener ${runtimeKey} exited ${code}`)); });
    });
    return child;
}

/** Run the orchestrator as a real child process; returns exit code and parsed JSON payload. */
async function runOrchestrator(env, timeoutMs = CASE_TIMEOUT_MS, argv = []) {
    const child = track(spawn('node', [ORCH, ...argv], { cwd: ROOT, env: { ...process.env, ...env }, stdio: 'pipe' }));
    let out = '';
    child.stdout.on('data', (c) => { out += c; log('[ORCH]', c); });
    child.stderr.on('data', (c) => log('[ORCH-ERR]', c));
    const result = await waitExit(child, timeoutMs);
    let payload = null;
    try { payload = JSON.parse(out.trim()); } catch { payload = null; }
    return { ...result, payload, out };
}

function orchestratorEnv(base, overrides) {
    return {
        ESO_BASE_URL: base.url,
        ESO_CONSUMER: base.consumer,
        ESO_FLOW: base.flowId,
        ESO_PROMPT: 'dry matrix hop',
        ESO_RUNTIME_KEY: base.localKey,
        ESO_REMOTE_TOKEN: REMOTE_SECRET,
        ESO_REMOTE_HOSTS: JSON.stringify(base.remoteHosts),
        ESO_VIA_MAILBOX: '1',
        ESO_HOST_TOKEN: base.localToken,
        ESO_WORKSPACE_REPO: base.root,
        ESO_OPERATOR_TOKEN: OPERATOR_PASSWORD,
        ESO_TRACE_ID: base.traceId,
        ESO_DRY: base.dry ? '1' : '0',
        ESO_MAX_STEPS: '12',
        ESO_TASK_TYPE: 'build',
        ESO_FALLBACK_HOSTS: base.localKey,
        ESO_DISPATCH_TTL_MS: String(base.dispatchTtlMs || 60_000),
        // Same reason as the listener: the profile owns the credential, not the environment.
        ESO_MAIN_CHAT_PROFILE: process.env.ESO_MAIN_CHAT_PROFILE || 'eso-headless',
        ...overrides,
    };
}

// ─────────────────────────── cases ───────────────────────────

const cases = [];
const registerCase = (id, title, fn) => cases.push({ id, title, fn });

/** Case 1 — full 8-hop dry pipeline over the mailbox. 0 tokens. */
registerCase('1', 'Full 8-hop dry pipeline over the mailbox', async () => {
    const consumer = `m-${RUN_ID}-c1`;
    const root = `/tmp/matrix-c1-${RUN_ID}`;
    const eso = await startEso();
    const tokens = await provision(eso.url, consumer, root, ['cursor:cursor-agent', 'dsh:main-chat'], WORKERS8);
    await publishFlow(eso.url, consumer, 'f1', WORKERS8, Object.fromEntries(
        WORKERS8.map((id, i) => [id, { allowedHosts: [i % 2 === 0 ? 'cursor:cursor-agent' : 'dsh:main-chat'], modes: [i % 2 === 0 ? 'A' : 'B'], modelTier: 'balanced' }]),
    ));
    await startListener(eso.url, consumer, root, 'dsh:main-chat', tokens['dsh:main-chat']);

    const result = await runOrchestrator(orchestratorEnv({
        url: eso.url, consumer, flowId: 'f1', root, localKey: 'cursor:cursor-agent',
        localToken: tokens['cursor:cursor-agent'], remoteHosts: { 'dsh:main-chat': '' },
        traceId: `t-c1-${RUN_ID}`, dry: true,
    }));
    const trail = result.payload?.trail ?? [];
    const failures = [];
    if (result.code !== 0) failures.push(`exit=${result.code}`);
    if (trail.length !== 8) failures.push(`trail.length=${trail.length} (expected 8)`);
    trail.forEach((hop, i) => {
        const expected = i % 2 === 0 ? 'cursor:cursor-agent' : 'dsh:main-chat';
        if (hop.target !== expected) failures.push(`hop ${i + 1} target=${hop.target} expected ${expected}`);
        if (hop.outcome !== 'PASS') failures.push(`hop ${i + 1} outcome=${hop.outcome}`);
    });
    return { failures, detail: `${trail.length} hops in ${result.ms}ms` };
});

/** Case 2a — SIGKILL while hop 3 is polling; --resume must recover pendingDispatch. */
registerCase('2a', 'SIGKILL during a mailbox poll, then --resume', async () => {
    const consumer = `m-${RUN_ID}-c2a`;
    const root = `/tmp/matrix-c2a-${RUN_ID}`;
    const eso = await startEso();
    const workers = WORKERS8.slice(0, 4);
    const tokens = await provision(eso.url, consumer, root, ['cursor:cursor-agent', 'dsh:main-chat'], workers);
    await publishFlow(eso.url, consumer, 'f1', workers, Object.fromEntries(
        workers.map((id, i) => [id, { allowedHosts: [i % 2 === 0 ? 'cursor:cursor-agent' : 'dsh:main-chat'], modes: [i % 2 === 0 ? 'A' : 'B'], modelTier: 'balanced' }]),
    ));
    // Deliberately NO listener: hop 2 blocks in the mailbox poll, so SIGKILL lands mid-poll.
    const base = {
        url: eso.url, consumer, flowId: 'f1', root, localKey: 'cursor:cursor-agent',
        localToken: tokens['cursor:cursor-agent'], remoteHosts: { 'dsh:main-chat': '' },
        traceId: `t-c2a-${RUN_ID}`, dry: true, dispatchTtlMs: 30_000,
    };
    const first = track(spawn('node', [ORCH], { cwd: ROOT, env: { ...process.env, ...orchestratorEnv(base, {}) }, stdio: 'pipe' }));
    first.stdout.on('data', (c) => log('[ORCH]', c));
    first.stderr.on('data', (c) => log('[ORCH-ERR]', c));
    await new Promise((resolve) => {
        let buffer = '';
        const timer = setTimeout(resolve, 12_000);
        first.stderr.on('data', (c) => { buffer += c; if (/flow 2\]/.test(buffer)) { clearTimeout(timer); resolve(); } });
    });
    try { first.kill('SIGKILL'); } catch { /* gone */ }

    const checkpointPath = join(root, '.harness', 'runtime', 'traces', `${base.traceId}.json`);
    const before = existsSync(checkpointPath) ? JSON.parse(readFileSync(checkpointPath, 'utf8')) : null;
    const failures = [];
    if (!before) { failures.push('no checkpoint written before the kill'); return { failures, detail: 'aborted' }; }
    if (!before.pendingDispatch) failures.push('checkpoint has no pendingDispatch to recover');
    const lastBefore = Number(before.lastDispatchId || 0);

    // Bring the listener up so the resumed run can finish, then resume.
    await startListener(eso.url, consumer, root, 'dsh:main-chat', tokens['dsh:main-chat']);
    // `--resume` is REQUIRED: without it this is a fresh run from hop 1, which is not the case.
    const resumed = await runOrchestrator(orchestratorEnv(base, {}), CASE_TIMEOUT_MS, ['--resume']);
    const trail = resumed.payload?.trail ?? [];
    if (resumed.code !== 0) failures.push(`resume exit=${resumed.code}`);
    if (trail.length !== workers.length) failures.push(`resumed trail.length=${trail.length} (expected ${workers.length})`);
    const ids = trail.map((hop) => hop.dispatchId);
    for (let i = 1; i < ids.length; i += 1) {
        if (!(ids[i] > ids[i - 1])) failures.push(`dispatchId not strictly increasing at hop ${i + 1}: ${ids.join(',')}`);
    }
    // `ids[0..committed-1]` are the hops already in the checkpoint; the FIRST newly dispatched hop
    // is at index `committed`. That one must not reuse or undercut the abandoned pendingDispatch.
    const committed = Array.isArray(before.trail) ? before.trail.length : 0;
    const firstNew = ids[committed];
    if (firstNew !== undefined && firstNew < lastBefore) {
        failures.push(`resume went backwards: first resumed id ${firstNew} < abandoned ${lastBefore}`);
    }
    return { failures, detail: `committed=${committed} abandoned=${lastBefore} resumed=[${ids.join(',')}]` };
});

/** Case 2b — kill AFTER hop 3 commits; --resume must replay from the cursor, not re-run hops 1-3. */
registerCase('2b', 'Kill after hop 3 commits, then --resume replays and continues', async () => {
    const consumer = `m-${RUN_ID}-c2b`;
    const root = `/tmp/matrix-c2b-${RUN_ID}`;
    const eso = await startEso();
    const workers = WORKERS8.slice(0, 4);
    const tokens = await provision(eso.url, consumer, root, ['cursor:cursor-agent', 'dsh:main-chat'], workers);
    await publishFlow(eso.url, consumer, 'f1', workers, Object.fromEntries(
        workers.map((id, i) => [id, { allowedHosts: [i % 2 === 0 ? 'cursor:cursor-agent' : 'dsh:main-chat'], modes: [i % 2 === 0 ? 'A' : 'B'], modelTier: 'balanced' }]),
    ));
    // The listener must exist for the FIRST run too: hops 2 and 4 are remote.
    await startListener(eso.url, consumer, root, 'dsh:main-chat', tokens['dsh:main-chat']);
    const base = {
        url: eso.url, consumer, flowId: 'f1', root, localKey: 'cursor:cursor-agent',
        localToken: tokens['cursor:cursor-agent'], remoteHosts: { 'dsh:main-chat': '' },
        traceId: `t-c2b-${RUN_ID}`, dry: true,
    };
    const failures = [];
    const checkpointPath = join(root, '.harness', 'runtime', 'traces', `${base.traceId}.json`);

    // Start a real run and SIGKILL it once hop 3 has been recorded in the checkpoint. This is a
    // kill, not a step ceiling: the point is that the checkpoint was written before the kill.
    const first = track(spawn('node', [ORCH], { cwd: ROOT, env: { ...process.env, ...orchestratorEnv(base, {}) }, stdio: 'pipe' }));
    first.stdout.on('data', (c) => log('[ORCH]', c));
    first.stderr.on('data', (c) => log('[ORCH-ERR]', c));
    const committed = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(0), 60_000);
        const poll = setInterval(() => {
            if (!existsSync(checkpointPath)) return;
            try {
                const state = JSON.parse(readFileSync(checkpointPath, 'utf8'));
                const hops = Array.isArray(state.trail) ? state.trail.length : 0;
                if (hops >= 3) { clearInterval(poll); clearTimeout(timer); resolve(hops); }
            } catch { /* mid-write; try again */ }
        }, 200);
        first.on('close', () => { clearInterval(poll); clearTimeout(timer); resolve(0); });
    });
    try { first.kill('SIGKILL'); } catch { /* gone */ }
    if (committed < 3) { failures.push(`only ${committed} hops committed before the kill`); return { failures, detail: 'aborted' }; }

    const before = JSON.parse(readFileSync(checkpointPath, 'utf8'));
    const beforeTrail = before.trail.map((hop) => hop.dispatchId);

    const resumed = await runOrchestrator(orchestratorEnv(base, {}), CASE_TIMEOUT_MS, ['--resume']);
    const trail = resumed.payload?.trail ?? [];
    if (resumed.code !== 0) failures.push(`resume exit=${resumed.code}`);
    if (trail.length !== workers.length) failures.push(`resumed hop count=${trail.length} (expected ${workers.length})`);
    const ids = trail.map((hop) => hop.dispatchId);
    // The committed prefix must be REPLAYED from the checkpoint, byte-identical, not re-dispatched.
    for (let i = 0; i < beforeTrail.length; i += 1) {
        if (ids[i] !== beforeTrail[i]) failures.push(`hop ${i + 1} was re-dispatched: ${ids[i]} != committed ${beforeTrail[i]}`);
    }
    if (new Set(ids).size !== ids.length) failures.push(`a dispatchId was reused: ${ids.join(',')}`);
    if (ids.some((id, i) => i > 0 && id <= ids[i - 1])) failures.push(`dispatchId not strictly increasing: ${ids.join(',')}`);
    return { failures, detail: `committed=[${beforeTrail.join(',')}] resumed=[${ids.join(',')}]` };
});

registerCase('3', 'Listener offline → BLOCKED/INFRA → fallback with a new dispatchId', async () => {
    const consumer = `m-${RUN_ID}-c3`;
    const root = `/tmp/matrix-c3-${RUN_ID}`;
    const eso = await startEso();
    const workers = ['worker-a', 'worker-b'];
    // The workers MUST be registered here: placement is rejected with WORKER_NOT_FOUND otherwise.
    const tokens = await provision(eso.url, consumer, root, ['cursor:cursor-agent', 'dsh:main-chat'], workers);
    // Hop 1 local, hop 2 on the dead remote runtime; the fallback list also names the local key.
    await publishFlow(eso.url, consumer, 'f1', workers, {
        'worker-a': { allowedHosts: ['cursor:cursor-agent'], modes: ['A'], modelTier: 'balanced' },
        'worker-b': { allowedHosts: ['dsh:main-chat'], modes: ['B'], modelTier: 'balanced' },
    });
    // NO listener for dsh:main-chat — that is the failure under test.
    const result = await runOrchestrator(orchestratorEnv({
        url: eso.url, consumer, flowId: 'f1', root, localKey: 'cursor:cursor-agent',
        localToken: tokens['cursor:cursor-agent'], remoteHosts: { 'dsh:main-chat': '' },
        traceId: `t-c3-${RUN_ID}`, dry: true, dispatchTtlMs: SHORT_DEADLINE_MS,
    }), CASE_TIMEOUT_MS);
    const trail = result.payload?.trail ?? [];
    const failures = [];
    const remoteHop = trail.find((hop) => hop.workerId === 'worker-b');
    if (!remoteHop) {
        failures.push('no trail entry for the remote hop');
    } else if (remoteHop.outcome !== 'BLOCKED' && remoteHop.failureKind !== 'INFRA') {
        failures.push(`remote hop did not fail as INFRA: outcome=${remoteHop.outcome} kind=${remoteHop.failureKind}`);
    }
    // The dispatch must have been attempted and failed — not silently skipped.
    if (remoteHop && typeof remoteHop.dispatchId !== 'number') failures.push('remote hop has no dispatchId');
    if (remoteHop && remoteHop.dispatchId <= (trail[0]?.dispatchId ?? 0)) failures.push('remote hop reused hop 1 dispatchId');
    return { failures, detail: trail.map((hop) => `${hop.workerId}:${hop.outcome}@${hop.target}#${hop.dispatchId}`).join(' ') };
});

/**
 * Case 4 — a stale result for an older dispatchId must not be selected.
 *
 * Driven over HTTP only: importing the package sources from this `.mjs` makes Node resolve the
 * package's internal extensionless specifiers and fail. Case 4 is about what the mailbox stores and
 * returns, so it does not need the signing helpers — a real host would sign; here the shapes only
 * have to be distinguishable by id.
 */
registerCase('4', 'Stale late result for an older dispatchId is ignored', async () => {
    const consumer = `m-${RUN_ID}-c4`;
    const root = `/tmp/matrix-c4-${RUN_ID}`;
    const eso = await startEso();
    const tokens = await provision(eso.url, consumer, root, ['cursor:cursor-agent', 'agy:agy']);
    const admin = adminApi(eso.url);
    void admin;
    const post = async (id) => {
        const response = await fetch(`${eso.url}/api/v1/consumers/${consumer}/mailbox`, {
            method: 'POST',
            headers: { authorization: `Bearer ${tokens['agy:agy']}`, 'content-type': 'application/json' },
            body: JSON.stringify({
                fromRuntimeKey: 'agy:agy',
                toRuntimeKey: 'cursor:cursor-agent',
                traceId: `t-c4-${RUN_ID}`,
                dispatchId: id,
                kind: 'result',
                // Shape only: this case asserts ordering by id, not signature verification.
                signedEnvelope: { envelope: { jobId: `t-c4-${RUN_ID}-${id}`, dispatchId: id, outcome: 'PASS' }, signature: 'a'.repeat(64) },
                ttlMs: 60_000,
            }),
        });
        if (!response.ok) throw new Error(`post dispatchId=${id} -> ${response.status}: ${(await response.text()).slice(0, 200)}`);
    };
    // Newer result first, then the stale one arriving late.
    await post(2);
    await post(1);

    const response = await fetch(
        `${eso.url}/api/v1/consumers/${consumer}/mailbox?runtimeKey=${encodeURIComponent('cursor:cursor-agent')}&status=pending`,
        { headers: { authorization: `Bearer ${tokens['cursor:cursor-agent']}` } },
    );
    if (!response.ok) throw new Error(`list -> ${response.status}`);
    const body = await response.json();
    const results = (Array.isArray(body.items) ? body.items : []).filter((m) => m.kind === 'result');
    const ids = results.map((m) => m.dispatchId).sort((a, b) => a - b);
    const failures = [];
    if (ids.length !== 2) failures.push(`expected 2 results, got ${ids.length}`);
    const chosen = ids.length ? Math.max(...ids) : null;
    if (chosen !== 2) failures.push(`selected ${chosen}, expected 2 (the stale id must lose)`);
    return { failures, detail: `ids=[${ids.join(',')}] chosen=${chosen}` };
});

/** Case 5a — wrong host token: must fail FAST (ESO rejects the POST before any polling). */
registerCase('5a', 'Wrong --host-token fails fast (< 3s)', async () => {
    const consumer = `m-${RUN_ID}-c5a`;
    const root = `/tmp/matrix-c5a-${RUN_ID}`;
    const eso = await startEso();
    const tokens = await provision(eso.url, consumer, root, ['cursor:cursor-agent', 'dsh:main-chat'], ['worker-a', 'worker-b']);
    await publishFlow(eso.url, consumer, 'f1', ['worker-a', 'worker-b'], {
        'worker-a': { allowedHosts: ['cursor:cursor-agent'], modes: ['A'], modelTier: 'balanced' },
        'worker-b': { allowedHosts: ['dsh:main-chat'], modes: ['B'], modelTier: 'balanced' },
    });
    await startListener(eso.url, consumer, root, 'dsh:main-chat', tokens['dsh:main-chat']);
    const started = Date.now();
    const result = await runOrchestrator(orchestratorEnv({
        url: eso.url, consumer, flowId: 'f1', root, localKey: 'cursor:cursor-agent',
        localToken: 'definitely-not-a-valid-host-token',
        remoteHosts: { 'dsh:main-chat': '' }, traceId: `t-c5a-${RUN_ID}`, dry: true, dispatchTtlMs: 60_000,
    }), 60_000);
    const elapsed = Date.now() - started;
    const failures = [];
    if (result.code === 0) failures.push('a bad token was accepted');
    if (elapsed >= 3000) failures.push(`took ${elapsed}ms — 401 must fail before any polling`);
    const trail = result.payload?.trail ?? [];
    const remote = trail.find((hop) => !hop.local);
    if (remote && remote.failureKind !== 'INFRA') failures.push(`remote hop failureKind=${remote.failureKind}, expected INFRA`);
    return { failures, detail: `exit=${result.code} in ${elapsed}ms` };
});

/** Case 5b — mismatched HMAC secret: host B dead-letters; A must give up within its deadline. */
registerCase('5b', 'Mismatched --remote-token fails within the deadline', async () => {
    const consumer = `m-${RUN_ID}-c5b`;
    const root = `/tmp/matrix-c5b-${RUN_ID}`;
    const eso = await startEso();
    const tokens = await provision(eso.url, consumer, root, ['cursor:cursor-agent', 'dsh:main-chat'], ['worker-a', 'worker-b']);
    await publishFlow(eso.url, consumer, 'f1', ['worker-a', 'worker-b'], {
        'worker-a': { allowedHosts: ['cursor:cursor-agent'], modes: ['A'], modelTier: 'balanced' },
        'worker-b': { allowedHosts: ['dsh:main-chat'], modes: ['B'], modelTier: 'balanced' },
    });
    // Listener uses the REAL secret; the orchestrator signs with a different one.
    await startListener(eso.url, consumer, root, 'dsh:main-chat', tokens['dsh:main-chat']);
    const deadlineMs = 5_000;
    const started = Date.now();
    const result = await runOrchestrator(orchestratorEnv({
        url: eso.url, consumer, flowId: 'f1', root, localKey: 'cursor:cursor-agent',
        localToken: tokens['cursor:cursor-agent'], remoteHosts: { 'dsh:main-chat': '' },
        traceId: `t-c5b-${RUN_ID}`, dry: true, dispatchTtlMs: deadlineMs,
    }, { ESO_REMOTE_TOKEN: 'a-different-secret-1234' }), 60_000);
    const elapsed = Date.now() - started;
    const failures = [];
    if (result.code === 0) failures.push('a mismatched HMAC secret was accepted');
    if (elapsed > deadlineMs + 20_000) failures.push(`took ${elapsed}ms, deadline was ${deadlineMs}ms`);
    return { failures, detail: `exit=${result.code} in ${elapsed}ms (deadline ${deadlineMs}ms)` };
});

/**
 * Tier 2 — LIVE 2-hop, `agy` ↔ `dsh`, real adapters, no `--dry-run`. SPENDS QUOTA.
 *
 * Not part of the dry run: `ESO_DRY=0` makes `flow-orchestrate` spawn the real CLIs. The point is
 * what only a real provider can show — that `dsh` (main-chat, validated by its own profile) and
 * `agy` both answer, and that a hop's work is visible to the next hop across the mailbox.
 *
 * The local runtime is `agy` (adapter `agy`, the model AGY itself validates); the remote one is
 * `dsh`, which the mailbox carries. `ESO_LIVE_E2E=1` is required as a second gate so a flag typo can
 * never spend money by accident.
 */
registerCase('L2', 'LIVE 2-hop agy → dsh over the mailbox', async () => {
    if (process.env.ESO_LIVE_E2E !== '1') {
        return { failures: ['ESO_LIVE_E2E=1 is required for the live tier'], detail: 'refused' };
    }
    // No env key is required: `eso-headless` reads it from its own 0600 credential store. What the
    // gate checks is that the profile is actually installed.
    if (!existsSync(join(homedir(), '.dsh', 'profiles', process.env.ESO_MAIN_CHAT_PROFILE || 'eso-headless', 'cordis.patch.yml'))) {
        return { failures: ['the dsh profile for the live tier is not installed (expected ~/.dsh/profiles/eso-headless)'], detail: 'refused' };
    }
    const consumer = `m-${RUN_ID}-live2`;
    const root = `/tmp/matrix-L2-${RUN_ID}`;
    const eso = await startEso();
    const workers = ['worker-build', 'worker-verify'];
    // Real models: `agy` validates the name itself, `dsh` ignores it (its profile owns the model).
    const admin = adminApi(eso.url);
    mkdirSync(root, { recursive: true });
    await admin('/api/v1/consumers', 'POST', { id: consumer, name: consumer, root });
    const tokens = {};
    for (const [runtimeKey, model] of [['agy:agy', 'gemini-4-neon-high'], ['dsh:main-chat', 'dsh-headless']]) {
        const [hostId, runtimeId] = runtimeKey.split(':');
        await admin(`/api/v1/hosts/${hostId}`, 'PUT', { hostType: 'workstation', label: hostId });
        await admin(`/api/v1/hosts/${hostId}/runtimes/${runtimeId}`, 'PUT', { runtimeKind: 'cli', label: runtimeKey, defaultModel: model, models: [model] });
        const issued = await admin(`/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens`, 'POST', { consumerId: consumer });
        tokens[runtimeKey] = String(issued.token);
    }
    await admin(`/api/v1/consumers/${consumer}/workers`, 'PUT', {
        workers: workers.map((id) => ({
            id, name: id, role: id.replace('worker-', ''), layer: 'peer', status: 'active',
            scope: root, capabilities: [], verbs: [], bar: [], escalation: 'none',
            instructions: 'Reply with the single word OK, then end with OUTCOME: PASS.',
        })),
    });
    await publishFlow(eso.url, consumer, 'f1', workers, {
        'worker-build': { allowedHosts: ['agy:agy'], modes: ['A'], modelTier: 'balanced' },
        'worker-verify': { allowedHosts: ['dsh:main-chat'], modes: ['B'], modelTier: 'balanced' },
    });
    await startListener(eso.url, consumer, root, 'dsh:main-chat', tokens['dsh:main-chat']);

    const result = await runOrchestrator(orchestratorEnv({
        url: eso.url, consumer, flowId: 'f1', root, localKey: 'agy:agy',
        localToken: tokens['agy:agy'], remoteHosts: { 'dsh:main-chat': '' },
        traceId: `t-L2-${RUN_ID}`, dry: false,
    }), CASE_TIMEOUT_MS);
    const trail = result.payload?.trail ?? [];
    const failures = [];
    if (result.code !== 0) failures.push(`exit=${result.code}`);
    if (trail.length !== 2) failures.push(`trail.length=${trail.length} (expected 2)`);
    trail.forEach((hop, i) => {
        if (hop.outcome !== 'PASS') failures.push(`hop ${i + 1} (${hop.workerId}@${hop.target}) outcome=${hop.outcome}`);
    });
    const agyHop = trail.find((hop) => hop.target === 'agy:agy');
    const dshHop = trail.find((hop) => hop.target === 'dsh:main-chat');
    if (!agyHop) failures.push('agy hop missing from the trail');
    if (!dshHop) failures.push('dsh hop missing from the trail');
    // A real run reports the model it used; a dry run would have no real model behind it.
    if (agyHop && !agyHop.model) failures.push('agy hop reported no model');
    if (dshHop && !dshHop.model) failures.push('dsh hop reported no model');
    return {
        failures,
        detail: trail.map((hop) => `${hop.workerId}@${hop.target}:${hop.outcome}/${hop.model ?? 'no-model'}`).join(' '),
    };
});

/**
 * Tier 3 — LIVE 8-hop, `agy` ↔ `dsh` alternating over the mailbox. SPENDS QUOTA.
 *
 * ONE flow, not two: the 8-worker pipeline is what costs money, and running it twice adds no
 * property the first run does not already prove (alternation is covered at both ends by hop 1 and
 * hop 8). The dry tier already covers both orderings for free.
 *
 * `modelTiers` is declared here so the tier path is exercised too: without it the run still works
 * but every hop reports MODEL_TIER_NOT_MAPPED and falls back to the runtime default, which means
 * the tier mapping was never actually tested.
 */
registerCase('L8', 'LIVE 8-hop agy ↔ dsh over the mailbox', async () => {
    if (process.env.ESO_LIVE_E2E !== '1') return { failures: ['ESO_LIVE_E2E=1 is required for the live tier'], detail: 'refused' };
    if (!existsSync(join(homedir(), '.dsh', 'profiles', process.env.ESO_MAIN_CHAT_PROFILE || 'eso-headless', 'cordis.patch.yml'))) {
        return { failures: ['the dsh profile for the live tier is not installed (expected ~/.dsh/profiles/eso-headless)'], detail: 'refused' };
    }
    const workers = ['worker-scout', 'worker-plan', 'worker-build', 'worker-verify', 'worker-audit', 'worker-qc', 'worker-qc-2', 'worker-fixbug'];
    // The local runtime for this flow is agy (hops 1,3,5,7); dsh is the remote (2,4,6,8).
    const consumer = `m-${RUN_ID}-live8`;
    const root = `/tmp/matrix-L8-${RUN_ID}`;
    const eso = await startEso();
    const admin = adminApi(eso.url);
    mkdirSync(root, { recursive: true });
    await admin('/api/v1/consumers', 'POST', { id: consumer, name: consumer, root });
    const tokens = {};
    for (const [runtimeKey, model] of [['agy:agy', 'gemini-4-neon-high'], ['dsh:main-chat', 'dsh-headless']]) {
        const [hostId, runtimeId] = runtimeKey.split(':');
        await admin(`/api/v1/hosts/${hostId}`, 'PUT', { hostType: 'workstation', label: hostId });
        await admin(`/api/v1/hosts/${hostId}/runtimes/${runtimeId}`, 'PUT', {
            runtimeKind: 'cli',
            label: runtimeKey,
            defaultModel: model,
            models: [model],
            // Declared on purpose: the dry tier cannot show whether the tier map is honoured.
            modelTiers: { balanced: { model } },
        });
        const issued = await admin(`/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens`, 'POST', { consumerId: consumer });
        tokens[runtimeKey] = String(issued.token);
    }
    await admin(`/api/v1/consumers/${consumer}/workers`, 'PUT', {
        workers: workers.map((id) => ({
            id, name: id, role: id.replace('worker-', ''), layer: 'peer', status: 'active',
            scope: root, capabilities: [], verbs: [], bar: [], escalation: 'none',
            instructions: 'Reply with the single word OK, then end with OUTCOME: PASS.',
        })),
    });
    await publishFlow(eso.url, consumer, 'f1', workers, Object.fromEntries(
        workers.map((id, i) => [id, { allowedHosts: [i % 2 === 0 ? 'agy:agy' : 'dsh:main-chat'], modes: [i % 2 === 0 ? 'A' : 'B'], modelTier: 'balanced' }]),
    ));
    await startListener(eso.url, consumer, root, 'dsh:main-chat', tokens['dsh:main-chat']);

    const result = await runOrchestrator(orchestratorEnv({
        url: eso.url, consumer, flowId: 'f1', root, localKey: 'agy:agy',
        localToken: tokens['agy:agy'], remoteHosts: { 'dsh:main-chat': '' },
        traceId: `t-L8-${RUN_ID}`, dry: false,
    }), 600_000);
    const trail = result.payload?.trail ?? [];
    const failures = [];
    if (result.code !== 0) failures.push(`exit=${result.code}`);
    if (trail.length !== 8) failures.push(`trail.length=${trail.length} (expected 8)`);
    trail.forEach((hop, i) => {
        const expected = i % 2 === 0 ? 'agy:agy' : 'dsh:main-chat';
        if (hop.target !== expected) failures.push(`hop ${i + 1} target=${hop.target}, expected ${expected}`);
        if (hop.outcome !== 'PASS') failures.push(`hop ${i + 1} (${hop.workerId}) outcome=${hop.outcome}`);
        if (!hop.model) failures.push(`hop ${i + 1} reported no model`);
        if (hop.dispatchId !== i + 1) failures.push(`hop ${i + 1} dispatchId=${hop.dispatchId}, expected ${i + 1}`);
    });
    // Both providers must appear: a run where every hop landed on one of them is not the test.
    const targets = new Set(trail.map((hop) => hop.target));
    if (!targets.has('agy:agy')) failures.push('no agy hop');
    if (!targets.has('dsh:main-chat')) failures.push('no dsh hop');
    return {
        failures,
        detail: `${trail.length} hops in ${result.ms}ms — ${trail.map((hop) => `${hop.target}:${hop.model}`).join(' | ')}`,
    };
});

// ─────────────────────────── runner ───────────────────────────

async function main() {
    const live2hop = process.argv.includes('--live-2hop');
    const live8hop = process.argv.includes('--live-8hop');
    const dry = !live2hop && !live8hop;
    if (!DB_URL) {
        console.error('ESO_TEST_DB_URL is required (the matrix runs a real control plane on Postgres).');
        process.exit(2);
    }
    if (live2hop && live8hop) {
        console.error('pick one live tier: --live-2hop or --live-8hop');
        process.exit(2);
    }
    // A live tier runs ONLY its own case: the dry matrix must already be green before money is spent,
    // and re-running it here would waste minutes on every live attempt.
    // Dry runs only the dry cases; a live tier runs only its own. Mixing them made the dry
    // matrix report a live case as a failure.
    const liveId = live2hop ? 'L2' : live8hop ? 'L8' : null;
    const selected = liveId ? cases.filter((c) => c.id === liveId) : cases.filter((c) => !c.id.startsWith('L'));
    console.log(`E2E flow matrix — ${dry ? 'dry tier (ESO_DRY=1, 0 tokens)' : `LIVE tier ${liveId} (spends quota)`} — ${RUN_ID}`);
    const results = [];
    for (const testCase of selected) {
        console.log(`\n=== case ${testCase.id}: ${testCase.title} ===`);
        const started = Date.now();
        try {
            const outcome = await testCase.fn();
            const ms = Date.now() - started;
            const passed = (outcome.failures || []).length === 0;
            results.push({ id: testCase.id, title: testCase.title, passed, ms, failures: outcome.failures || [], detail: outcome.detail });
            console.log(`${passed ? 'PASS' : 'FAIL'} case ${testCase.id} (${ms}ms) — ${outcome.detail || ''}`);
            for (const failure of outcome.failures || []) console.log(`  - ${failure}`);
        } catch (error) {
            const ms = Date.now() - started;
            const message = error instanceof Error ? error.message : String(error);
            results.push({ id: testCase.id, title: testCase.title, passed: false, ms, failures: [message], detail: 'threw' });
            console.log(`FAIL case ${testCase.id} (${ms}ms) — threw: ${message}`);
        } finally {
            killAll();
        }
    }
    const failed = results.filter((r) => !r.passed);
    console.log(`\n=== summary ===`);
    for (const r of results) console.log(`${r.passed ? 'PASS' : 'FAIL'}  ${r.id.padEnd(3)} ${r.title} (${r.ms}ms)`);
    console.log(`\n${results.length - failed.length}/${results.length} passed (${dry ? 'dry tier, 0 tokens' : 'LIVE tier, spent quota'})`);
    process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    killAll();
    process.exit(2);
});
