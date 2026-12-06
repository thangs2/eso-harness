import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { runEntrypoint } from '../src/entrypoint';
import { buildJevState } from '../src/jev/state';
import type { AdapterRequest, AdapterResult, HostAdapter } from '../src/adapters/types';
import type { ConfigSnapshot, FetchLike } from '../src/config-client';
import { makeSnapshot, snapshotPayload, TEST_CONSUMER, TEST_RUNTIME_KEY } from './fixtures';
import { computeSnapshotVersion, snapshotPayload as payloadOf } from '../src/config-client';

/**
 * `W-JEV-6b` — System 1 wired into the step, in `shadow`, behind a stub transport.
 *
 * The live probe against `test-eso` is an operator action (real key, real model, real spend); these
 * tests prove the wiring, the isolation and the emit conditions without touching a network.
 */

function adapter(seen: { called: boolean; prompts?: string[] }): HostAdapter {
    return {
        name: 'stub',
        async run(request: AdapterRequest): Promise<AdapterResult> {
            seen.called = true;
            seen.prompts?.push(String(request.prompt ?? ''));
            return {
                adapter: 'stub', command: null, ok: true, exitCode: 0,
                stdout: 'OUTCOME: PASS\n', stderr: '', durationMs: 1, timedOut: false, blocked: false, dry: true,
            };
        },
    };
}

const CHOICE = (choice: string, confidence: number) => {
    const rest = (1 - confidence) / 2;
    const probabilities: Record<string, number> = { auto: rest, confirm: rest, open: rest };
    probabilities[choice] = confidence;
    return { type: 'choice', choice, confidence, probabilities };
};

/** Only `decision_band` carries the three band criteria; `recon_plan` carries tool names. */
function isBandQuestion(body: Record<string, any>): boolean {
    const criteria = body.criteria;
    return Boolean(criteria) && 'auto' in criteria && 'confirm' in criteria && 'open' in criteria;
}

const BLOCKING_VERDICT = {
    verdict: { level: 'cannot-judge', mode: 'block' },
    decision: 'block',
    wouldBlock: true,
    enforcement: 'enforce',
    gaps: { total_gaps: 1, gap_items: [{ what: 'AC-1', exists: 'unknown', status: 'unknown' }] },
};
const PASSING_VERDICT = {
    verdict: { level: 'sufficient', mode: 'do' },
    decision: 'allow',
    wouldBlock: false,
    enforcement: 'enforce',
    gaps: { total_gaps: 0, gap_items: [] },
};

interface SetupOptions {
    jev?: Record<string, unknown>;
    env?: Record<string, string | undefined>;
    judgmentVerdict?: any;
    jevTransport?: 'ok' | 'http-error' | 'hang' | 'no-noul';
    /** Value the fake `risk_guard` returns; 0.9 crosses the advisory ceiling. */
    risk?: number;
    /** What the fake `recon_plan` answers. */
    recon?: 'direct_read_edit' | 'codegraph_first';
    /** Requirement subjects shipped by the snapshot (`judgment.requirements[workerId]`). */
    requirements?: Array<{ subject: string }>;
    /** Force a state mode instead of letting the host choose. */
    jevStateMode?: 'fast' | 'enriched';
}

async function setup(input: SetupOptions = {}) {
    const base = await makeSnapshot();
    const snapshot: ConfigSnapshot = {
        ...base,
        consumer: {
            ...base.consumer,
            ...(input.jev ? { jev: input.jev as any } : {}),
        },
    };
    snapshot.version = await computeSnapshotVersion(snapshotPayload({ consumer: snapshot.consumer }));
    if (input.requirements) {
        (snapshot as any).judgment = {
            enforcement: 'off',
            requirements: { 'worker-build': input.requirements.map((r) => ({ subject: r.subject, asks: 'evidence', min_basis: 'retrieved', source: 'work', where_hint: '' })) },
        };
        // The version covers `judgment`, so recompute after adding it — using the EXTRACTOR, not
        // the fixture builder (which would fold `version`/`generatedAt` into the hash).
        snapshot.version = await computeSnapshotVersion(payloadOf(snapshot));
    }

    const cache = mkdtempSync(join(tmpdir(), 'hr-jev-'));
    const seen = { called: false, prompts: [] as string[] };
    const observations: any[] = [];
    const jevCalls: string[] = [];

    const fetchImpl: FetchLike = async (url, init) => {
        if (url.includes('config-snapshot')) {
            return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'content-type': 'application/json', etag: snapshot.version } });
        }
        if (url.endsWith('/sufficiency')) {
            return new Response(JSON.stringify(input.judgmentVerdict ?? PASSING_VERDICT), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.endsWith('/observations')) {
            if (typeof init?.body === 'string') observations.push(JSON.parse(init.body));
            return new Response(JSON.stringify({ created: true, observation: { observationId: 'obs-stub' } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('{}', { status: 404 });
    };

    const jevBodies: Array<Record<string, any>> = [];
    const jevFetchImpl: FetchLike = async (url, init) => {
        jevCalls.push(url);
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
        jevBodies.push(body);
        const transport = input.jevTransport ?? 'ok';
        if (transport === 'http-error') return new Response('nope', { status: 500 });
        if (transport === 'hang') {
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => {
                    const error = new Error('aborted');
                    error.name = 'AbortError';
                    reject(error);
                });
            });
        }
        const questions = body.questions ?? {};
        const answer = {
            model: 'jev-1.14.0',
            answers: {
                decision_band: CHOICE('confirm', 0.55),
                recon_plan: CHOICE(input.recon ?? 'direct_read_edit', 0.6),
                ...(transport === 'no-noul' ? {} : { risk_guard: { type: 'noul', noul: input.risk ?? 0.1 } }),
            },
            usage: { input_tokens: 300, output_tokens: 40 },
        };
        // Guard the contract: the request must be the measured single-call shape.
        if (!questions.decision_band || !questions.recon_plan || !questions.risk_guard) {
            return new Response(JSON.stringify({ detail: 'bad request' }), { status: 400 });
        }
        return new Response(JSON.stringify(answer), { status: 200 });
    };

    const options = {
        baseUrl: 'http://cp.test',
        authToken: 'token',
        authKind: 'host' as const,
        consumer: TEST_CONSUMER,
        runtimeKey: TEST_RUNTIME_KEY,
        prompt: 'do work',
        flowId: 'that-tinh-tran',
        workerId: 'worker-build',
        maxSteps: 1,
        fetchImpl,
        adapterOverride: adapter(seen),
        traceId: 'trace-jev',
        env: input.env ?? { TYPESAFE_API_KEY: 'k' },
        homeDir: '/nonexistent',
        log: () => undefined,
        sleepImpl: async () => undefined,
        cacheDir: cache,
        bufferDir: join(cache, 'observations'),
        jevFetchImpl,
        jevTimeoutMs: 20,
        ...(input.jevStateMode ? { jevStateMode: input.jevStateMode } : {}),
        ...(input.judgmentVerdict
            ? { judgment: { requirements: [{ subject: 'AC-1', source: 'work', min_basis: 'retrieved' }], enforcement: 'enforce' as const } }
            : {}),
    };

    return {
        options,
        snapshot,
        seen,
        observations,
        jevCalls,
        jevBodies,
        decisions: () => observations.filter((o) => o.event === 'decision.recorded'),
        cleanup: () => rmSync(cache, { recursive: true, force: true }),
    };
}

describe('W-JEV-6b — System 1 in shadow', () => {
    it('emits evidence.jev with band and decision "observe" for shadow', async () => {
        const s = await setup({ jev: { mode: 'shadow', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' } });
        try {
            const report = await runEntrypoint(s.options as any);
            expect(report.jevMode).toBe('shadow');
            expect(s.seen.called).toBe(true);
            const decisions = s.decisions();
            expect(decisions.length).toBe(1);
            const jev = decisions[0].evidence.jev;
            expect(jev).toMatchObject({ mode: 'shadow', consent: true, confidence: 0.55, band: 'confirm', decision: 'observe' });
            // `open` is never a decision.
            expect(jev.decision).not.toBe('open');
            expect(s.jevCalls.length).toBe(1);
        } finally {
            s.cleanup();
        }
    });

    it('mode active reports the band decision (ask for open)', async () => {
        const s = await setup({
            jev: { mode: 'active', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY', autoThreshold: 0.8, confirmThreshold: 0.5 },
        });
        try {
            await runEntrypoint(s.options as any);
            const jev = s.decisions()[0].evidence.jev;
            expect(jev).toMatchObject({ mode: 'active', band: 'confirm', decision: 'confirm' });
        } finally {
            s.cleanup();
        }
    });

    it('mode off makes no JEV call and emits no evidence.jev', async () => {
        const s = await setup({});
        try {
            await runEntrypoint(s.options as any);
            expect(s.jevCalls.length).toBe(0);
            const decisions = s.decisions();
            expect(decisions.length).toBe(1);
            expect(decisions[0].evidence.jev).toBeUndefined();
        } finally {
            s.cleanup();
        }
    });

    it('a missing key leaves the turn running with no evidence.jev (INV-JEV-5)', async () => {
        const s = await setup({ jev: { mode: 'shadow', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' }, env: {} });
        try {
            const report = await runEntrypoint(s.options as any);
            expect(s.seen.called).toBe(true);
            expect(s.jevCalls.length).toBe(0);
            expect(report.warnings.some((w) => w.includes('JEV_NOT_CAPTURED:NO_KEY'))).toBe(true);
            expect(s.decisions()[0].evidence.jev).toBeUndefined();
        } finally {
            s.cleanup();
        }
    });

    it('consent off reports NO_CONSENT and never calls the API', async () => {
        const s = await setup({ jev: { mode: 'shadow', consent: false, apiKeyRef: 'env:TYPESAFE_API_KEY' } });
        try {
            const report = await runEntrypoint(s.options as any);
            expect(s.jevCalls.length).toBe(0);
            expect(report.warnings.some((w) => w.includes('JEV_NOT_CAPTURED:NO_CONSENT'))).toBe(true);
            expect(s.decisions()[0].evidence.jev).toBeUndefined();
        } finally {
            s.cleanup();
        }
    });

    it('an HTTP error or a timeout is not captured, and does not block the turn', async () => {
        for (const transport of ['http-error', 'hang'] as const) {
            const s = await setup({ jev: { mode: 'shadow', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' }, jevTransport: transport });
            try {
                const report = await runEntrypoint(s.options as any);
                expect(s.seen.called).toBe(true);
                expect(report.warnings.some((w) => w.startsWith('JEV_NOT_CAPTURED:'))).toBe(true);
                expect(s.decisions()[0].evidence.jev).toBeUndefined();
            } finally {
                s.cleanup();
            }
        }
    });

    it('a shadow/active consumer without apiKeyRef warns and does not call', async () => {
        const s = await setup({ jev: { mode: 'shadow', consent: true } });
        try {
            const report = await runEntrypoint(s.options as any);
            expect(report.warnings.some((w) => w.startsWith('JEV_API_KEY_REF_MISSING'))).toBe(true);
            expect(s.jevCalls.length).toBe(0);
        } finally {
            s.cleanup();
        }
    });

    it('flags JEV_ENGINE_NOT_IMPLEMENTED is gone once the engine runs', async () => {
        const s = await setup({ jev: { mode: 'shadow', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' } });
        try {
            const report = await runEntrypoint(s.options as any);
            expect(report.warnings.some((w) => w.startsWith('JEV_ENGINE_NOT_IMPLEMENTED'))).toBe(false);
        } finally {
            s.cleanup();
        }
    });
});

describe('W-JEV-6b — INV-JEV-6: a blocked turn still records evidence.jev', () => {
    it('emits decision.recorded with jev when the judgment gate blocks (enforce)', async () => {
        const s = await setup({
            jev: { mode: 'shadow', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' },
            judgmentVerdict: BLOCKING_VERDICT,
        });
        try {
            const report = await runEntrypoint(s.options as any);
            expect(report.stoppedReason).toBe('JUDGMENT_BLOCKED');
            // The adapter never ran...
            expect(s.seen.called).toBe(false);
            // ...but the decision is on the record, with the JEV band that was computed.
            const decisions = s.decisions();
            expect(decisions.length).toBe(1);
            expect(decisions[0].outcome).toBe('BLOCKED');
            expect(decisions[0].evidence.jev).toMatchObject({ mode: 'shadow', band: 'confirm', decision: 'observe' });
        } finally {
            s.cleanup();
        }
    });

    it('a blocked turn with no JEV evidence does not invent one', async () => {
        const s = await setup({
            judgmentVerdict: BLOCKING_VERDICT,
        });
        try {
            await runEntrypoint(s.options as any);
            expect(s.decisions().length).toBe(0);
        } finally {
            s.cleanup();
        }
    });
});

describe('W-JEV-6b — INC-JEV-3 isolation: JEV runs before the gate and never reads it', () => {
    it('the JEV call happens even when the gate will block', async () => {
        const s = await setup({
            jev: { mode: 'shadow', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' },
            judgmentVerdict: BLOCKING_VERDICT,
        });
        try {
            await runEntrypoint(s.options as any);
            // Independent facts: the band was produced from the turn's own state, not from the verdict.
            expect(s.jevCalls.length).toBe(1);
            expect(s.decisions()[0].evidence.jev.band).toBe('confirm');
            expect(s.decisions()[0].evidence.judgment.level).toBe('cannot-judge');
        } finally {
            s.cleanup();
        }
    });
});

describe('W-JEV-6b — the prompt reaches System 1 unredacted', () => {
    // Regression: the first live probe sent `[prompt redacted]` because the evidence scrubber
    // replaced any 16+ character prompt. System 1 then graded a blank request and always said
    // `open`, while the host reported a confidence it had never measured.
    it('sends the user prompt as written, not the evidence placeholder', async () => {
        const s = await setup({ jev: { mode: 'shadow', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' } });
        try {
            await runEntrypoint(s.options as any);
            const seen = s.jevBodies;
            expect(seen.length).toBe(1);
            expect(seen[0].state).toBe('do work');
            expect(JSON.stringify(seen[0])).not.toContain('[prompt redacted]');
        } finally {
            s.cleanup();
        }
    });
});

describe('W-JEV-6b — state.fast / state.enriched (INV-JEV-4)', () => {
    it('fast carries only the query and law refs', () => {
        const state = buildJevState({ query: 'q', lawRefs: ['AGENTS.md'], retrievedBlock: 'SHOULD NOT APPEAR' });
        expect(state.mode).toBe('fast');
        expect(state.pack.query).toBe('q');
        expect(state.pack.lawRefs).toEqual(['AGENTS.md']);
        expect(JSON.stringify(state.pack)).not.toContain('SHOULD NOT APPEAR');
    });

    it('enriched folds in context the turn already holds', () => {
        const state = buildJevState({
            mode: 'enriched',
            query: 'q',
            collectedSubjects: ['src/a.ts'],
            retrievedBlock: 'rule: 28.eso-pipeline-v2',
        });
        expect(state.mode).toBe('enriched');
        expect(state.pack.query).toContain('src/a.ts');
        expect(state.pack.query).toContain('28.eso-pipeline-v2');
    });

    it('enriched is cut to its budget and reports truncation', () => {
        const state = buildJevState({
            mode: 'enriched',
            query: 'q',
            collectedSubjects: Array.from({ length: 400 }, (_, i) => `file-${i}-${'x'.repeat(100)}`),
        });
        expect(state.chars).toBeLessThan(40_000);
        expect(state.truncated).toBe(true);
    });

    it('an unknown mode falls back to fast', () => {
        expect(buildJevState({ mode: 'turbo' as any, query: 'q' }).mode).toBe('fast');
    });
});

/**
 * W-JEV-11 — `recon_plan` steers the prompt only in `active`, and `risk_guard` is an advisory.
 *
 * The boundary matters more than the feature: `shadow` must be behaviourally identical to `off`
 * apart from what it records, or "shadow" would be "active with a different label". And a model
 * probability must never stop a turn — the deterministic stop is the Step 6 write gate.
 */
describe('W-JEV-11 — recon_plan steers the prompt in active only', () => {
    it('active injects the chosen tool as a recon hint', async () => {
        const s = await setup({
            jev: { mode: 'active', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' },
            recon: 'codegraph_first',
        });
        try {
            await runEntrypoint(s.options as any);
            const prompt = s.seen.prompts?.[0] ?? '';
            expect(prompt).toContain('## Recon hint');
            expect(prompt).toContain('codegraph_first');
        } finally {
            s.cleanup();
        }
    });

    it('shadow records the plan but does NOT touch the prompt', async () => {
        const s = await setup({
            jev: { mode: 'shadow', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' },
            recon: 'codegraph_first',
        });
        try {
            await runEntrypoint(s.options as any);
            const prompt = s.seen.prompts?.[0] ?? '';
            expect(prompt).not.toContain('## Recon hint');
            // Still recorded for observation — that is what shadow is for.
            expect(s.decisions()[0].evidence.jev).toBeDefined();
        } finally {
            s.cleanup();
        }
    });

    it('off changes nothing at all', async () => {
        const s = await setup({});
        try {
            await runEntrypoint(s.options as any);
            expect(s.seen.prompts?.[0] ?? '').not.toContain('## Recon hint');
        } finally {
            s.cleanup();
        }
    });
});

describe('W-JEV-11 — risk_guard is advisory, never a gate', () => {
    it('a high noul raises JEV_RISK_HIGH and the turn still runs', async () => {
        const s = await setup({
            jev: { mode: 'active', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' },
            risk: 0.93,
        });
        try {
            const report = await runEntrypoint(s.options as any);
            expect(report.warnings.some((w) => w.startsWith('JEV_RISK_HIGH'))).toBe(true);
            // NOT blocked: the adapter ran and the step completed.
            expect(s.seen.called).toBe(true);
            expect(report.steps[0].outcome).toBe('PASS');
            expect(report.stoppedReason).toBe('max-steps');
            // The advisory is recorded where `validateJev` allows free text.
            const jev = s.decisions()[0].evidence.jev;
            expect(jev.reason ?? '').toContain('risk_guard');
            expect(jev.reason ?? '').toContain('not blocking');
        } finally {
            s.cleanup();
        }
    });

    // `shadow` must be observation-only: the same high risk produces NO warning, and the reason
    // keeps the data summary from the client but not the advisory sentence.
    it('shadow records the risk but raises no warning', async () => {
        const s = await setup({
            jev: { mode: 'shadow', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' },
            risk: 0.93,
        });
        try {
            const report = await runEntrypoint(s.options as any);
            expect(report.warnings.some((w) => w.startsWith('JEV_RISK_HIGH'))).toBe(false);
            expect(s.seen.called).toBe(true);
            const jev = s.decisions()[0].evidence.jev;
            // Observation data still present…
            expect(jev.reason ?? '').toContain('risk=0.93');
            // …but not the active-only advisory sentence.
            expect(jev.reason ?? '').not.toContain('advisory, not blocking');
        } finally {
            s.cleanup();
        }
    });

    it('a low noul raises nothing', async () => {
        const s = await setup({
            jev: { mode: 'active', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' },
            risk: 0.1,
        });
        try {
            const report = await runEntrypoint(s.options as any);
            expect(report.warnings.some((w) => w.startsWith('JEV_RISK_HIGH'))).toBe(false);
        } finally {
            s.cleanup();
        }
    });

    it('the risk question describes what the host is about to do, not "(no action yet)"', async () => {
        const s = await setup({
            jev: { mode: 'active', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' },
        });
        try {
            await runEntrypoint(s.options as any);
            const body = s.jevBodies[0];
            const instructions = String(body.questions.risk_guard.instructions);
            expect(instructions).not.toContain('(no action yet)');
            expect(instructions).toContain('do work');            // the prompt
            expect(instructions).toContain('worker-build');       // who runs it
            expect(instructions).toContain('step: 1/1');          // where in the flow
        } finally {
            s.cleanup();
        }
    });
});

/**
 * W-JEV-12 — `state.enriched` (INV-JEV-4).
 *
 * `enriched` may only fold in context the turn ALREADY paid for: retrieval happened above, and the
 * requirement subjects come from the config snapshot. It must never spawn a CLI or make an extra
 * request — which the fake transport can prove, because every JEV call is counted.
 */
describe('W-JEV-12 — enriched uses only context already in hand', () => {
    it('with requirement subjects the state is enriched and carries them', async () => {
        const s = await setup({
            jev: { mode: 'active', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' },
            requirements: [{ subject: 'AC-1' }, { subject: 'host-runtime/src/jev' }],
        });
        try {
            await runEntrypoint(s.options as any);
            const body = s.jevBodies[0];
            // `state` is what the API receives; enriched folds the subjects into it.
            expect(String(body.state)).toContain('AC-1');
            expect(String(body.state)).toContain('host-runtime/src/jev');
            // Still exactly ONE JEV request: enrichment is not a second lookup.
            expect(s.jevCalls.length).toBe(1);
        } finally {
            s.cleanup();
        }
    });

    it('with no extra context the state stays fast (no enrichment, no extra I/O)', async () => {
        const s = await setup({ jev: { mode: 'active', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' } });
        try {
            await runEntrypoint(s.options as any);
            const body = s.jevBodies[0];
            expect(String(body.state)).toBe('do work');
            expect(s.jevCalls.length).toBe(1);
        } finally {
            s.cleanup();
        }
    });

    it('an explicit jevStateMode wins over the automatic choice', async () => {
        const s = await setup({
            jev: { mode: 'active', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' },
            requirements: [{ subject: 'AC-1' }],
            jevStateMode: 'fast',
        });
        try {
            await runEntrypoint(s.options as any);
            expect(String(s.jevBodies[0].state)).toBe('do work');
        } finally {
            s.cleanup();
        }
    });
});
