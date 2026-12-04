import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
    buildStepJobId,
    computeMaxDispatchId,
    orchestrateFlow,
    resolveNextDispatch,
    traceCheckpointPath,
} from '../../scripts/flow-orchestrate.mjs';
import { makeTempDir } from './remote-fixtures';

type Checkpoint = {
    traceId: string;
    lastDispatchId: number;
    nextWorkerId: string;
    trail: Array<Record<string, any>>;
    seen: Record<string, number>;
    pendingDispatch: Record<string, any> | null;
};

function seedCheckpoint(tempDir: string, state: Partial<Checkpoint>): string {
    const file = traceCheckpointPath('trace-orch-1', tempDir);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
        file,
        JSON.stringify({
            traceId: 'trace-orch-1',
            lastDispatchId: 0,
            nextWorkerId: '',
            trail: [],
            seen: {},
            pendingDispatch: null,
            ...state,
        }),
        'utf8',
    );
    return file;
}

function readCheckpoint(file: string): Checkpoint {
    return JSON.parse(readFileSync(file, 'utf8')) as Checkpoint;
}

/** Three single-target hops so each step has exactly one candidate (no fallback ambiguity). */
function threeStepFlow() {
    return {
        id: 'f1',
        status: 'published',
        taskType: 'build',
        nodes: [{ workerId: 'w1' }, { workerId: 'w2' }, { workerId: 'w3' }],
        edges: [
            { from: 'w1', on: 'PASS', to: 'w2' },
            { from: 'w2', on: 'PASS', to: 'w3' },
        ],
    };
}

function placementFor(hosts: Record<string, string[]>) {
    return { items: Object.entries(hosts).map(([workerId, allowedHosts]) => ({ workerId, allowedHosts, modes: ['A', 'B'] })) };
}

function baseEnv(tempDir: string, extra: Record<string, string> = {}) {
    return {
        ESO_CONSUMER: 'testeso',
        ESO_FLOW: 'f1',
        ESO_PROMPT: 'Run task',
        ESO_RUNTIME_KEY: 'cursor:cursor-agent',
        ESO_REMOTE_TOKEN: 'secret-token-123',
        ESO_REMOTE_HOSTS: JSON.stringify({ 'agy:agy': 'http://127.0.0.1:9999' }),
        ESO_WORKSPACE_REPO: tempDir,
        ESO_OPERATOR_TOKEN: 'op-token',
        ESO_TRACE_ID: 'trace-orch-1',
        ESO_DRY: '1',
        ...extra,
    };
}

function twoStepFlow() {
    return {
        id: 'f1',
        status: 'published',
        taskType: 'build',
        nodes: [{ workerId: 'worker-build' }, { workerId: 'worker-verify' }],
        edges: [{ from: 'worker-build', on: 'PASS', to: 'worker-verify' }],
    };
}

function twoStepPlacement() {
    return {
        items: [
            { workerId: 'worker-build', allowedHosts: ['cursor:cursor-agent'], modes: ['A'] },
            { workerId: 'worker-verify', allowedHosts: ['agy:agy'], modes: ['B'] },
        ],
    };
}

describe('P1.3 flow-orchestrate', () => {
    it('1.3.1: --start-worker starts from specified worker and skips earlier workers', async () => {
        const temp = makeTempDir('hr-orch-');
        const invokedWorkers: string[] = [];
        try {
            const res = await orchestrateFlow({
                env: baseEnv(temp.dir),
                argv: ['--start-worker', 'worker-verify', '--dry-run'],
                getImpl: async (path: string) => (path.includes('/flows/') ? twoStepFlow() : twoStepPlacement()),
                runImpl: (_cmd: string, args: string[]) => {
                    const wIdx = args.indexOf('--worker');
                    invokedWorkers.push(args[wIdx + 1]);
                    return { ok: true, outcome: 'PASS' };
                },
            });
            expect(res.exitCode).toBe(0);
            expect(invokedWorkers).toEqual(['worker-verify']);
        } finally {
            temp.cleanup();
        }
    });

    it('1.3.2: saves and restores seen/trail on resume without repeating committed steps', async () => {
        const temp = makeTempDir('hr-orch-');
        const calls: string[] = [];
        try {
            // First run: worker-build PASS, worker-verify fails INFRA (stops at step 2)
            const first = await orchestrateFlow({
                env: baseEnv(temp.dir),
                getImpl: async (path: string) => (path.includes('/flows/') ? twoStepFlow() : twoStepPlacement()),
                runImpl: (_cmd: string, args: string[]) => {
                    const worker = args[args.indexOf('--worker') + 1];
                    calls.push(`run1:${worker}`);
                    if (worker === 'worker-build') {
                        return { ok: true, steps: [{ outcome: 'PASS', observationId: 'obs-1' }] };
                    }
                    return { ok: false, outcome: 'BLOCKED', failureKind: 'INFRA', errorCode: 'REMOTE_UNREACHABLE' };
                },
            });
            expect(first.exitCode).toBe(2);
            expect(calls).toEqual(['run1:worker-build', 'run1:worker-verify']);

            // Second run with --resume: should resume at worker-verify and NOT re-run worker-build
            const second = await orchestrateFlow({
                env: baseEnv(temp.dir),
                argv: ['--resume'],
                getImpl: async (path: string) => (path.includes('/flows/') ? twoStepFlow() : twoStepPlacement()),
                runImpl: (_cmd: string, args: string[]) => {
                    const worker = args[args.indexOf('--worker') + 1];
                    calls.push(`run2:${worker}`);
                    return { ok: true, outcome: 'PASS' };
                },
            });
            expect(second.exitCode).toBe(0);
            expect(calls).toEqual(['run1:worker-build', 'run1:worker-verify', 'run2:worker-verify']);
        } finally {
            temp.cleanup();
        }
    });

    it('1.3.3: writes lastDispatchId atomically to traces/<traceId>.json BEFORE invoking worker', async () => {
        const temp = makeTempDir('hr-orch-');
        const ckPath = traceCheckpointPath('trace-orch-1', temp.dir);
        let fileExistedDuringCall = false;
        // Dispatch id persisted on disk at the moment each worker call started. A local run that
        // throws is now an INFRA result (not an escape), so the orchestrator may fall back and call
        // again: every call must still observe the dispatch it was allocated already on disk.
        const persistedDispatchBeforeSend: number[] = [];
        try {
            const res = await orchestrateFlow({
                env: baseEnv(temp.dir),
                getImpl: async (path: string) => (path.includes('/flows/') ? twoStepFlow() : twoStepPlacement()),
                runImpl: () => {
                    fileExistedDuringCall = existsSync(ckPath);
                    if (fileExistedDuringCall) {
                        const raw = JSON.parse(readFileSync(ckPath, 'utf8')) as { lastDispatchId: number };
                        persistedDispatchBeforeSend.push(raw.lastDispatchId);
                    }
                    throw new Error('simulated crash mid-send');
                },
            });
            expect(res.payload.stoppedReason).toBe('BLOCKED_INFRA');
        } finally {
            expect(fileExistedDuringCall).toBe(true);
            expect(persistedDispatchBeforeSend.length).toBeGreaterThan(0);
            expect(persistedDispatchBeforeSend[0]).toBe(1);
            // Strictly increasing: never two calls sharing one persisted dispatch id.
            expect(new Set(persistedDispatchBeforeSend).size).toBe(persistedDispatchBeforeSend.length);
            temp.cleanup();
        }
    });

    it('1.3.4: computeMaxDispatchId & resolveNextDispatch handle local, mailbox, and observation sources', () => {
        expect(computeMaxDispatchId({ localLast: 0, mailboxDispatches: [], observationDispatches: [] })).toBe(0);
        expect(computeMaxDispatchId({ localLast: 0, mailboxDispatches: [2, 4], observationDispatches: [1] })).toBe(4);
        expect(computeMaxDispatchId({ localLast: 3, mailboxDispatches: [2], observationDispatches: [7] })).toBe(7);

        const now = Date.parse('2026-12-02T10:00:00.000Z');
        expect(
            resolveNextDispatch({
                dMax: 4,
                pendingDispatch: { dispatchId: 4, deadlineAt: '2026-12-02T10:05:00.000Z' },
                now,
            }),
        ).toEqual({ dispatchId: 4, reusedPending: true });

        expect(
            resolveNextDispatch({
                dMax: 4,
                pendingDispatch: { dispatchId: 4, deadlineAt: '2026-12-02T09:59:00.000Z' },
                now,
            }),
        ).toEqual({ dispatchId: 5, reusedPending: false });
    });

    it('1.3.5: buildStepJobId includes dispatchId so two dispatches on same step get distinct jobIds', () => {
        const j1 = buildStepJobId('trace-1', 2, 1);
        const j2 = buildStepJobId('trace-1', 2, 2);
        expect(j1).not.toBe(j2);
        expect(j1).toBe('trace-1-2-1');
        expect(j2).toBe('trace-1-2-2');
    });

    it('1.3.6: resumed run with a non-null unexpired pendingDispatch still allocates strictly increasing dispatchIds', async () => {
        const temp = makeTempDir('hr-orch-');
        const dispatched: number[] = [];
        try {
            const now = Date.parse('2026-12-02T10:00:00.000Z');
            // A resumed run whose checkpoint carries a live pendingDispatch for the worker it is about
            // to run. The bug fed this stale value back into resolveNextDispatch on every step, so
            // lastDispatchId advanced while the allocated dispatchId did not.
            const file = seedCheckpoint(temp.dir, {
                lastDispatchId: 7,
                nextWorkerId: 'w1',
                pendingDispatch: { dispatchId: 7, deadlineAt: '2026-12-02T11:00:00.000Z', workerId: 'w1', target: 'agy:agy' },
            });
            const res = await orchestrateFlow({
                env: baseEnv(temp.dir),
                argv: ['--resume'],
                nowImpl: () => now,
                getImpl: async (path: string) =>
                    path.includes('/flows/')
                        ? threeStepFlow()
                        : placementFor({ w1: ['agy:agy'], w2: ['agy:agy'], w3: ['agy:agy'] }),
                runImpl: (_cmd: string, args: string[]) => {
                    dispatched.push(Number(args[args.indexOf('--dispatch-id') + 1]));
                    return { ok: true, outcome: 'PASS' };
                },
            });
            expect(res.exitCode).toBe(0);
            // Same worker + same target, so the checkpointed dispatch 7 legitimately resumes the
            // interrupted attempt; the following steps must allocate NEW ids, not repeat 7 forever.
            expect(dispatched).toEqual([7, 8, 9]);
            expect(new Set(dispatched).size).toBe(dispatched.length);
            for (let i = 1; i < dispatched.length; i += 1) expect(dispatched[i]).toBeGreaterThan(dispatched[i - 1]);
            // The checkpoint must not keep a dispatch that has already finished on disk either.
            expect(readCheckpoint(file).pendingDispatch).toBeNull();
        } finally {
            temp.cleanup();
        }
    });

    it('1.3.7: a pending dispatch is only reusable for the same worker AND the same target', () => {
        const now = Date.parse('2026-12-02T10:00:00.000Z');
        const deadlineAt = '2026-12-02T10:05:00.000Z';
        // Same worker + same target -> reuse.
        expect(resolveNextDispatch({ dMax: 4, now, workerId: 'w1', target: 'agy:agy', pendingDispatch: { dispatchId: 4, deadlineAt, workerId: 'w1', target: 'agy:agy' } })).toEqual({ dispatchId: 4, reusedPending: true });
        // Different worker -> must NOT reuse.
        expect(resolveNextDispatch({ dMax: 4, now, workerId: 'w2', target: 'agy:agy', pendingDispatch: { dispatchId: 4, deadlineAt, workerId: 'w1', target: 'agy:agy' } })).toEqual({ dispatchId: 5, reusedPending: false });
        // Same worker, different target -> must NOT reuse.
        expect(resolveNextDispatch({ dMax: 4, now, workerId: 'w1', target: 'main-chat', pendingDispatch: { dispatchId: 4, deadlineAt, workerId: 'w1', target: 'agy:agy' } })).toEqual({ dispatchId: 5, reusedPending: false });
        // Callers that pass no identity keep the legacy behaviour.
        expect(resolveNextDispatch({ dMax: 4, now, pendingDispatch: { dispatchId: 4, deadlineAt } })).toEqual({ dispatchId: 4, reusedPending: true });
    });

    it('1.3.8: --resume replays a completed trail entry instead of re-running that worker', async () => {
        const temp = makeTempDir('hr-orch-');
        const invoked: string[] = [];
        try {
            // Crash window: w1 finished (its entry is in the trail) but nextWorkerId was never
            // advanced, so the checkpoint still points at w1.
            // `seen` is persisted together with the trail entry, so a completed w1 has its count.
            const trail = [{ step: 1, workerId: 'w1', target: 'agy:agy', dispatchId: 5, jobId: 'j1', outcome: 'PASS' }];
            const seen = { 'w1:PASS': 1 };
            const file = seedCheckpoint(temp.dir, { lastDispatchId: 5, nextWorkerId: 'w1', trail, seen });

            const res = await orchestrateFlow({
                env: baseEnv(temp.dir),
                argv: ['--resume'],
                getImpl: async (path: string) =>
                    path.includes('/flows/')
                        ? threeStepFlow()
                        : placementFor({ w1: ['agy:agy'], w2: ['agy:agy'], w3: ['agy:agy'] }),
                runImpl: (_cmd: string, args: string[]) => {
                    invoked.push(args[args.indexOf('--worker') + 1]);
                    return { ok: true, outcome: 'PASS' };
                },
            });
            expect(res.exitCode).toBe(0);
            // w1 was NOT run again; the flow continued from its recorded outcome.
            expect(invoked).toEqual(['w2', 'w3']);
            const saved = readCheckpoint(file);
            // trail stays the source of truth: the replayed entry is kept, never duplicated.
            expect(saved.trail.filter((entry) => entry.workerId === 'w1')).toHaveLength(1);
            expect(saved.trail.map((entry) => entry.workerId)).toEqual(['w1', 'w2', 'w3']);
            // seen was restored, not reset.
            expect(saved.seen['w1:PASS']).toBe(1);
            // lastDispatchId is still restored and keeps growing past the recorded value.
            expect(saved.lastDispatchId).toBeGreaterThanOrEqual(6);
        } finally {
            temp.cleanup();
        }
    });

    it('1.3.9: --start-worker still restores trail/seen/lastDispatchId while overriding only the starting worker', async () => {
        const temp = makeTempDir('hr-orch-');
        const invoked: string[] = [];
        try {
            const trail = [{ step: 1, workerId: 'w1', target: 'agy:agy', dispatchId: 3, jobId: 'j1', outcome: 'PASS' }];
            const file = seedCheckpoint(temp.dir, { lastDispatchId: 3, nextWorkerId: 'w2', trail, seen: { 'w1:PASS': 1 } });
            const res = await orchestrateFlow({
                env: baseEnv(temp.dir),
                argv: ['--resume', '--start-worker', 'w3'],
                getImpl: async (path: string) =>
                    path.includes('/flows/')
                        ? threeStepFlow()
                        : placementFor({ w1: ['agy:agy'], w2: ['agy:agy'], w3: ['agy:agy'] }),
                runImpl: (_cmd: string, args: string[]) => {
                    invoked.push(args[args.indexOf('--worker') + 1]);
                    return { ok: true, outcome: 'PASS' };
                },
            });
            expect(res.exitCode).toBe(0);
            expect(invoked).toEqual(['w3']);
            const saved = readCheckpoint(file);
            expect(saved.trail.map((entry) => entry.workerId)).toEqual(['w1', 'w3']);
            expect(saved.seen['w1:PASS']).toBe(1);
            expect(saved.lastDispatchId).toBeGreaterThan(3);
        } finally {
            temp.cleanup();
        }
    });

    it('1.3.10: a local run that throws becomes BLOCKED/INFRA and lets the fallback candidate continue', async () => {
        const temp = makeTempDir('hr-orch-');
        const invoked: string[] = [];
        try {
            // worker-verify lists the LOCAL runtime key first and the remote host second, so the
            // local branch crashes and the remote fallback must still rescue the step.
            const localFirst = {
                items: [
                    { workerId: 'worker-build', allowedHosts: ['cursor:cursor-agent'], modes: ['A'] },
                    { workerId: 'worker-verify', allowedHosts: ['cursor:cursor-agent', 'agy:agy'], modes: ['A', 'B'] },
                ],
            };
            let res: any = null;
            let thrown: unknown = null;
            try {
                res = await orchestrateFlow({
                    env: baseEnv(temp.dir),
                    getImpl: async (path: string) => (path.includes('/flows/') ? twoStepFlow() : localFirst),
                    runImpl: (_cmd: string, args: string[]) => {
                        const worker = args[args.indexOf('--worker') + 1];
                        // Only the `dispatch` subcommand carries --to-runtime-key; `run` is the local branch.
                        const isRemote = args.includes('dispatch');
                        invoked.push(`${worker}:${isRemote ? 'remote' : 'local'}`);
                        if (worker === 'worker-verify' && !isRemote) throw new Error('local runtime exploded');
                        return { ok: true, outcome: 'PASS' };
                    },
                });
            } catch (error) {
                thrown = error;
            }
            // The local crash must not escape orchestrateFlow.
            expect(thrown).toBeNull();
            expect(res.exitCode).toBe(0);
            expect(res.payload.ok).toBe(true);
            // Local attempt threw -> INFRA -> same step retried on the remote fallback, which passed.
            expect(invoked).toEqual(['worker-build:local', 'worker-verify:local', 'worker-verify:remote']);
            expect(res.payload.trail.map((entry: any) => [entry.workerId, entry.outcome, entry.target])).toEqual([
                ['worker-build', 'PASS', 'cursor:cursor-agent'],
                ['worker-verify', 'PASS', 'agy:agy'],
            ]);
        } finally {
            temp.cleanup();
        }
    });

    it('1.3.11: --resume runs the checkpointed nextWorkerId live when the trail does not lead into it', async () => {
        const temp = makeTempDir('hr-orch-');
        const invoked: string[] = [];
        try {
            // A clean stop between steps: worker-build finished and `nextWorkerId` was advanced to
            // worker-verify, but the process died before worker-verify ran. The last trail entry
            // therefore belongs to worker-build, not to the worker the resume cursor points at.
            // That mismatch means "nothing to replay for this worker", NOT "the flow is exhausted".
            const trail = [{ step: 1, workerId: 'worker-build', target: 'cursor:cursor-agent', dispatchId: 4, jobId: 'j1', outcome: 'PASS' }];
            // `worker-verify:PASS` is seeded at 1 with ESO_MAX_REPEATS=2 on purpose: if the stale
            // build entry were ever replayed into `seen`, its count would climb and the repeat guard
            // would stop the flow as `cycle-detected` instead of letting worker-verify finish.
            const seen = { 'worker-build:PASS': 1, 'worker-verify:PASS': 1 };
            const file = seedCheckpoint(temp.dir, { lastDispatchId: 4, nextWorkerId: 'worker-verify', trail, seen });

            const res = await orchestrateFlow({
                env: baseEnv(temp.dir, { ESO_MAX_STEPS: '2', ESO_MAX_REPEATS: '2' }),
                argv: ['--resume'],
                getImpl: async (path: string) => (path.includes('/flows/') ? twoStepFlow() : twoStepPlacement()),
                runImpl: (_cmd: string, args: string[]) => {
                    invoked.push(args[args.indexOf('--worker') + 1]);
                    return { ok: true, outcome: 'PASS' };
                },
            });
            expect(invoked).toEqual(['worker-verify']);
            expect(res.exitCode).toBe(0);
            expect(res.payload.stoppedReason).toBeUndefined();
            const saved = readCheckpoint(file);
            expect(saved.trail.map((entry) => entry.workerId)).toEqual(['worker-build', 'worker-verify']);
            expect(saved.seen['worker-build:PASS']).toBe(1);
        } finally {
            temp.cleanup();
        }
    });

    it('1.3.12: --resume with two recorded steps runs the third worker live after two recorded steps', async () => {
        const temp = makeTempDir('hr-orch-');
        const invoked: string[] = [];
        try {
            // The trail ids are the flow's own node ids: `workerAtStep` derives step -> worker by
            // walking the edges from w1, so these entries are the ones the resume cursor replays.
            const trail = [
                { step: 1, workerId: 'w1', target: 'cursor:cursor-agent', dispatchId: 4, jobId: 'j1', outcome: 'PASS' },
                { step: 2, workerId: 'w2', target: 'agy:agy', dispatchId: 5, jobId: 'j2', outcome: 'PASS' },
            ];
            const seen = { 'w1:PASS': 1, 'w2:PASS': 1 };
            const file = seedCheckpoint(temp.dir, { lastDispatchId: 5, nextWorkerId: 'w3', trail, seen });

            const res = await orchestrateFlow({
                env: baseEnv(temp.dir),
                argv: ['--resume'],
                getImpl: async (path: string) =>
                    path.includes('/flows/')
                        ? threeStepFlow()
                        : placementFor({ w1: ['cursor:cursor-agent'], w2: ['agy:agy'], w3: ['agy:agy'] }),
                runImpl: (_cmd: string, args: string[]) => {
                    invoked.push(args[args.indexOf('--worker') + 1]);
                    return { ok: true, outcome: 'PASS' };
                },
            });
            expect(invoked).toEqual(['w3']);
            expect(res.exitCode).toBe(0);
        } finally {
            temp.cleanup();
        }
    });

    it('1.3.13: a recorded audit FAIL on the resume cursor still ends the flow as BLOCKED_HUMAN', async () => {
        const temp = makeTempDir('hr-orch-');
        const invoked: string[] = [];
        try {
            // Regression guard: the "trail does not reach the cursor" handling must not swallow the
            // one legitimate exhausted case — an audit entry that already recorded FAIL.
            const trail = [{ step: 1, workerId: 'worker-build', target: 'cursor:cursor-agent', dispatchId: 4, jobId: 'j1', outcome: 'FAIL' }];
            const seen = { 'worker-build:FAIL': 1 };
            seedCheckpoint(temp.dir, { lastDispatchId: 4, nextWorkerId: 'worker-build', trail, seen });

            const res = await orchestrateFlow({
                env: baseEnv(temp.dir, { ESO_TASK_TYPE: 'audit' }),
                argv: ['--resume'],
                getImpl: async (path: string) =>
                    path.includes('/flows/')
                        ? { ...twoStepFlow(), taskType: 'audit' }
                        : twoStepPlacement(),
                runImpl: (_cmd: string, args: string[]) => {
                    invoked.push(args[args.indexOf('--worker') + 1]);
                    return { ok: true, outcome: 'PASS' };
                },
            });
            expect(invoked).toEqual([]);
            expect(res.exitCode).toBe(2);
            expect(res.payload.stoppedReason).toBe('BLOCKED_HUMAN');
        } finally {
            temp.cleanup();
        }
    });
});

describe('P6/P5 — host token forwarding', () => {
    it('forwards --host-token on the mailbox dispatch path', async () => {
        const temp = makeTempDir('hr-orch-token-');
        const calls: string[][] = [];
        try {
            await orchestrateFlow({
                env: baseEnv(temp.dir, {
                    ESO_VIA_MAILBOX: '1',
                    ESO_HOST_TOKEN: 'host-a-token',
                    ESO_REMOTE_HOSTS: JSON.stringify({ 'agy:agy': '' }),
                }) as any,
                argv: ['--dry-run'],
                getImpl: async (path: string) => (path.includes('/flows/') ? twoStepFlow() : twoStepPlacement()),
                runImpl: (_cmd: string, args: string[]) => {
                    calls.push(args);
                    return { ok: true, outcome: 'PASS', steps: [{ outcome: 'PASS' }] };
                },
            });
            const remote = calls.find((args) => args.includes('dispatch'));
            // The mailbox POST is authorised by host A's scoped token; omitting it made the
            // dispatch stall to timeout instead of failing loudly.
            expect(remote).toBeDefined();
            expect(remote).toContain('--via-mailbox');
            expect(remote).toContain('--host-token');
            expect(remote![remote!.indexOf('--host-token') + 1]).toBe('host-a-token');
        } finally {
            temp.cleanup();
        }
    });

    it('forwards --host-token on the local run path too', async () => {
        const temp = makeTempDir('hr-orch-token-');
        const calls: string[][] = [];
        try {
            await orchestrateFlow({
                env: baseEnv(temp.dir, { ESO_HOST_TOKEN: 'host-a-token' }) as any,
                argv: ['--start-worker', 'worker-build', '--dry-run'],
                getImpl: async (path: string) => (path.includes('/flows/') ? twoStepFlow() : twoStepPlacement()),
                runImpl: (_cmd: string, args: string[]) => {
                    calls.push(args);
                    return { ok: true, outcome: 'PASS', steps: [{ outcome: 'PASS' }] };
                },
            });
            const local = calls.find((args) => args.includes('run'));
            expect(local).toBeDefined();
            expect(local![local!.indexOf('--host-token') + 1]).toBe('host-a-token');
        } finally {
            temp.cleanup();
        }
    });
});

describe('max-steps stop', () => {
    it('returns exitCode 2 with the trail instead of throwing', async () => {
        const temp = makeTempDir('hr-orch-max-');
        try {
            // `maxSteps` smaller than the flow: the run must STOP cleanly and report how far it got.
            // Throwing here lost the trail, so a caller could not tell a ceiling from a crash.
            const res = await orchestrateFlow({
                env: baseEnv(temp.dir, { ESO_MAX_STEPS: '1' }) as any,
                argv: ['--dry-run'],
                getImpl: async (path: string) => (path.includes('/flows/') ? twoStepFlow() : twoStepPlacement()),
                runImpl: () => ({ ok: true, outcome: 'PASS', steps: [{ outcome: 'PASS' }] }),
            });
            expect(res.exitCode).toBe(2);
            expect((res as any).payload.stoppedReason).toBe('max-steps');
            expect((res as any).payload.trail).toHaveLength(1);
        } finally {
            temp.cleanup();
        }
    });
});
