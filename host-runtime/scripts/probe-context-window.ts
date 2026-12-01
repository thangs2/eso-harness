#!/usr/bin/env bun
/**
 * A1 — measure whether a host's context truncation is observable, before spending tokens on A2.
 *
 *   1. dry adapter  — proves the plumbing and the classifier without a model (always safe)
 *   2. mock adapter — simulates "silent truncation", "refusal" and "healthy echo", so each verdict
 *                     is demonstrated, not asserted
 *   3. live adapter — only if `--live` is passed; a handful of small sizes, never a wide sweep
 *
 * Usage:
 *   bun host-runtime/scripts/probe-context-window.ts                 # dry + mock only
 *   bun host-runtime/scripts/probe-context-window.ts --live dsh --sizes 20000,40000
 *
 * The report is JSON on stdout; nothing here writes to a repo, and no size is written into any
 * budget. The stress-testing/installing/direct calls that some ideas of "measure the window" need
 * are exactly what this does not do.
 */
import { DryAdapter } from '../src/adapters/dry';
import { AgyAdapter } from '../src/adapters/agy';
import { MainChatAdapter } from '../src/adapters/main-chat';
import { CursorAdapter } from '../src/adapters/cursor';
import type { HostAdapter } from '../src/adapters/types';
import {
    buildNeedlePrompt,
    classifyNeedleProbe,
    concludeProbe,
    makeNeedles,
    type NeedleProbeResult,
    type NeedleVerdict,
} from '../src/context-probe';

interface RunOptions {
    adapter: HostAdapter;
    model: string;
    sizes: number[];
    timeoutMs: number;
}

const adapterFor = (name: string): HostAdapter | null => {
    switch (name) {
        case 'dry': return new DryAdapter();
        case 'agy': return new AgyAdapter();
        case 'main-chat':
        case 'dsh': return new MainChatAdapter();
        case 'cursor': return new CursorAdapter();
        default: return null;
    }
};

/**
 * Run one adapter over the sizes and classify each answer.
 *
 * `stopOn` implements the operator's stop condition for A2: the moment a size returns a verdict
 * that already answers the question (`start-only` = the breaking point, `neither` = refused), the
 * remaining sizes are not sent — the same spent calls must not grow past what was approved.
 */
async function probe({ adapter, model, sizes, timeoutMs, stopOn = [] as NeedleVerdict[] }: RunOptions & { stopOn?: NeedleVerdict[] }): Promise<NeedleProbeResult[]> {
    const results: NeedleProbeResult[] = [];
    for (const size of sizes) {
        const needles = makeNeedles();
        const prompt = buildNeedlePrompt(needles, size);
        const sent = prompt.length;
        const outcome = await adapter.run({ workerId: 'context-probe', model, prompt, timeoutMs });
        const unavailable = outcome.blocked;
        // stderr is included on purpose: an invocation failure (quota, incompatible plugin, bad
        // model id) shows up there, and it must be classified as `error`, not as `neither`.
        const verdict = classifyNeedleProbe(`${outcome.stdout}\n${outcome.stderr}`, needles, unavailable);
        results.push({
            size: sent,
            verdict,
            ...(unavailable ? { detail: outcome.detail ?? outcome.reason ?? 'adapter unavailable' } : {}),
            ...(outcome.timedOut ? { detail: `timed out after ${timeoutMs} ms` } : {}),
            // A failure to invoke the adapter is not a measurement: record why, and stop rather
            // than spend the remaining calls on a broken invocation.
            ...(!outcome.ok && !unavailable && !outcome.timedOut
                ? { detail: `adapter exited ${outcome.exitCode}: ${(outcome.stderr || outcome.stdout).slice(0, 160)}` }
                : {}),
        });
        if (stopOn.includes(verdict)) break;
        if (!outcome.ok && !unavailable) break;
    }
    return results;
}

/**
 * A mock adapter that reproduces the three behaviours A1 must tell apart. It exists so the
 * classifier is shown working on real-shaped output, not only on synthetic strings.
 */
class MockAdapter implements HostAdapter {
    readonly name = 'mock';
    constructor(private readonly mode: 'echoes-both' | 'drops-tail' | 'refuses') {}

    async run(request: { prompt: string }): Promise<any> {
        // Must match what `makeNeedles` produces exactly (uppercase hex, no separators).
        // Two earlier versions failed here: `[a-z0-9]+` stopped at a dash, `[a-z0-9-]` missed
        // the uppercase needle — and both showed up as "every probe reads `neither`".
        const start = request.prompt.match(/NEEDLE_START_[A-Z0-9]+/)?.[0] ?? '';
        const end = request.prompt.match(/NEEDLE_END_[A-Z0-9]+/)?.[0] ?? '';
        const stdout =
            this.mode === 'refuses'
                ? 'I cannot process a request this large.'
                : this.mode === 'drops-tail'
                    ? `START=${start}\nOUTCOME: PASS`
                    : `START=${start}\nEND=${end}\nOUTCOME: PASS`;
        return { adapter: this.name, command: null, ok: true, exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false, blocked: false, dry: false };
    }
}

/**
 * Resolve the model the way the product does — from the ESO config snapshot, never from a default
 * typed into this script:
 *
 *   placement.modelTier (every worker's tier, from the snapshot) → hostRuntime.modelTiers[tier].model
 *   → hostRuntime.defaultModel
 *
 * `resolveModel` is the same function `entrypoint` uses, so the probe asks the model the host would
 * actually run for this worker. Passing `--model` still wins (it is the documented explicit
 * override), but it is no longer the way to pick one.
 */
async function modelFromEsoConfig(hostId: string, runtimeId: string, consumerId: string): Promise<{ model: string; source: string; tier: string | null; workerId: string }> {
    const { resolveModel } = await import('../src/model-resolver');
    const baseUrl = process.env.ESO_BASE_URL || 'http://127.0.0.1:8787';
    const snapshotUrl = `${baseUrl.replace(/\/+$/, '')}/api/v1/consumers/${encodeURIComponent(consumerId)}/config-snapshot?runtimeKey=${encodeURIComponent(`${hostId}:${runtimeId}`)}`;
    const response = await fetch(snapshotUrl, {
        headers: process.env.ESO_HOST_TOKEN ? { authorization: `Bearer ${process.env.ESO_HOST_TOKEN}` } : {},
    });
    if (!response.ok) throw new Error(`config-snapshot answered ${response.status}; pass --model or set ESO_HOST_TOKEN`);
    const snapshot: any = await response.json();
    const host = (snapshot.hosts ?? []).find((entry: any) => (entry.hostId ?? entry.host_id) === hostId);
    const runtime = (host?.runtimes ?? []).find((entry: any) => (entry.runtimeId ?? entry.runtime_id) === runtimeId);
    // Every worker carries its own `models[runtimeKey]` in the ESO config, so "the model" depends on
    // which worker is being probed. Default to the lead worker when the caller does not name one,
    // and report the worker in the output so a number is never detached from whose model it is.
    const placements = snapshot.workerPlacement ?? [];
    const workerId = process.env.ESO_PROBE_WORKER || 'worker-build';
    const placement = placements.find((entry: any) => entry.workerId === workerId) ?? placements[0] ?? null;
    const resolution = resolveModel({
        runtime: runtime ? { ...runtime, modelTiers: runtime.modelTiers ?? runtime.model_tiers, defaultModel: runtime.defaultModel ?? runtime.default_model } : null,
        placement,
        runtimeKey: `${hostId}:${runtimeId}`,
    });
    return { model: resolution.model, source: resolution.source, tier: resolution.tier, workerId: placement?.workerId ?? '(none)' } as any;
}

const RUNTIME_IDS: Record<string, string> = { agy: 'agy', cursor: 'cursor-agent', dsh: 'main-chat', 'main-chat': 'main-chat' };

/**
 * Whether the adapter can hand a model to its runtime. `agy` and `cursor` take `--model`; `dsh`
 * headless does not (`dsh --profile headless --help`, measured 2026-12-01).
 */
export function adapterSupportsModel(adapter: string): boolean {
    return adapter !== 'dsh' && adapter !== 'main-chat';
}

function argOf(flag: string): string | undefined {
    const index = process.argv.indexOf(flag);
    return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
    const report: Record<string, unknown> = {};

    // 1. dry — proves the pipeline runs and the prompt really carries its needles.
    const dryRun = await probe({ adapter: new DryAdapter(), model: 'dry', sizes: [2000], timeoutMs: 5_000 });
    report.dry = { results: dryRun, conclusion: concludeProbe(dryRun) };

    // 2. mock — each verdict demonstrated on model-shaped output.
    const mockSizes = [2000, 4000];
    for (const mode of ['echoes-both', 'drops-tail', 'refuses'] as const) {
        const results = await probe({ adapter: new MockAdapter(mode) as HostAdapter, model: 'mock', sizes: mockSizes, timeoutMs: 5_000 });
        report[`mock:${mode}`] = { results, conclusion: concludeProbe(results) };
    }

    // 3. live — opt-in only, small sizes, one adapter.
    const live = argOf('--live');
    if (live) {
        const adapter = adapterFor(live);
        if (!adapter) throw new Error(`unknown adapter for --live: ${live}`);
        const sizes = (argOf('--sizes') ?? '20000,40000')
            .split(',')
            .map((value) => Number(value.trim()))
            .filter((value) => Number.isFinite(value) && value > 0);
        // `dsh` has no `--model` flag (`dsh --profile headless --help` lists none), so a model can
        // be described but not commanded there. Say that instead of printing a model name that the
        // runtime never received.
        const adapterAppliesModel = adapterSupportsModel(live);
        const explicitModel = argOf('--model') ?? '';
        if (explicitModel && !adapterAppliesModel) {
            throw new Error(
                `--model was given for "${live}", but that adapter cannot pass a model to the runtime (dsh headless has no --model flag). ` +
                    'The model is owned by the DSH profile; drop --model and read the profile instead.'
            );
        }
        let model = explicitModel;
        let modelSource = 'explicit';
        let tier: string | null = null;
        let workerId = '(explicit model)';
        if (!model) {
            const consumerId = argOf('--consumer') ?? 'fineso';
            const resolved = await modelFromEsoConfig(live, RUNTIME_IDS[live] ?? live, consumerId);
            model = resolved.model;
            modelSource = resolved.source;
            tier = resolved.tier;
            workerId = resolved.workerId;
        }
        const timeoutMs = Number(argOf('--timeout-ms') ?? 180_000);
        // Operator stop condition: a size that already answers the question ends the run.
        const results = await probe({ adapter, model, sizes, timeoutMs, stopOn: ['start-only', 'neither'] });
        report[live] = {
            model,
            modelSource,
            // False for adapters that cannot command a model: the name above describes the ESO
            // config, it is not what the runtime ran.
            modelApplied: adapterAppliesModel,
            ...(adapterAppliesModel ? {} : { modelNote: 'model is owned by the DSH profile; ESO config describes it, it does not apply it' }),
            workerId,
            tier,
            sizes,
            results,
            conclusion: concludeProbe(results),
        };
    } else {
        report.live = 'skipped (pass --live <adapter> to run against a real host)';
    }

    console.log(JSON.stringify(report, null, 2));
}

if (import.meta.main) await main();
