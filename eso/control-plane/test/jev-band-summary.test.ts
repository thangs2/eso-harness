/**
 * W-JEV-7 — the JEV band roll-up is DESCRIPTIVE, and it must never turn absence into a zero.
 *
 * `28` §2 luật 1: a step with no data is `not captured`, not a green tick. The same rule applies to
 * a band nobody has produced yet: `{ turns: 0 }` with `pass: 0` would read as "we measured zero
 * passes", which is a claim. So the metrics are omitted and `notCaptured` says why.
 *
 * Run: cd eso/control-plane && bun test test/jev-band-summary.test.ts
 */
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryVerdictObsRepo } from './helpers/in-memory-verdict-obs.repo.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RequestService, jevBandSummaryOf, medianOf } from '../src/modules/requests/request.service.js';
import { ReceiptService } from '../src/modules/receipt/receipt.service.js';
import { VerdictService } from '../src/modules/verdict/verdict.service.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture(id: string, jev: Record<string, unknown> = { mode: 'active', consent: true }) {
    const store = new InMemoryVerdictObsRepo();
    const root = mkdtempSync(join(tmpdir(), 'eso-band-'));
    roots.push(root);
    mkdirSync(join(root, '.harness'), { recursive: true });
    writeFileSync(join(root, '.harness', 'config.json'), JSON.stringify({ profile: { integration: { jev } } }));
    const now = new Date().toISOString();
    await store.insertConsumer({
        id, name: id, root, sdlcRoot: 'sdlc', schemaName: `c_${id.replace(/[^a-z0-9]/g, '_')}`,
        status: 'ready', version: 1, storageMode: 'schema', materializedHash: null, createdAt: now, updatedAt: now,
    });
    const service = new RequestService(store, undefined, undefined, new ReceiptService(store, new VerdictService(store)));
    return { store, service, root };
}

/** One turn: prompt at `startedAt`, decision with a reported JEV block at `endedAt`. */
async function seedTurn(
    store: InMemoryVerdictObsRepo, id: string,
    traceId: string,
    options: {
        startedAt: string;
        endedAt: string;
        jev?: Record<string, unknown>;
        outcome?: 'PASS' | 'FAIL' | 'BLOCKED';
        tokens?: { input: number; output: number };
    },
) {
    const base = { traceId, hostId: 'agy', runtimeKey: 'agy:agy', workerId: 'worker-build' };
    await store.insertObservation(id, {
        observationId: `${traceId}-prompt`, ...base, event: 'prompt.submitted', outcome: 'SUBMITTED',
        evidence: { userQuery: 'do work', workerId: 'worker-build' },
        at: options.startedAt, idempotencyKey: `${traceId}-prompt`,
    });
    await store.insertObservation(id, {
        observationId: `${traceId}-decision`, ...base, event: 'decision.recorded',
        outcome: options.outcome ?? 'PASS',
        evidence: {
            verdict: 'allow',
            winner: 'worker-build',
            schemaVersion: 1,
            ...(options.tokens ? { inputTokens: options.tokens.input, outputTokens: options.tokens.output } : {}),
            ...(options.jev ? { jev: options.jev } : {}),
        },
        at: options.endedAt, idempotencyKey: `${traceId}-decision`,
    });
}

describe('W-JEV-7 — median is deterministic', () => {
    test('lower median for even counts, exact middle for odd', () => {
        assert.equal(medianOf([]), null);
        assert.equal(medianOf([5]), 5);
        assert.equal(medianOf([10, 2, 6]), 6);
        assert.equal(medianOf([4, 1, 9, 7]), 4);
    });
});

describe('W-JEV-7 — AC-7-1: absence is not zero', () => {
    test('a band with no turns reports notCaptured and omits every metric', async () => {
        const id = 'band-empty';
        const { store, service } = await fixture(id);
        await seedTurn(store, id, 't-open', {
            startedAt: '2026-12-05T10:00:00.000Z',
            endedAt: '2026-12-05T10:00:02.000Z',
            jev: { mode: 'active', consent: true, confidence: 0.2, band: 'open', decision: 'ask' },
        });
        const summary = await service.jevBandSummary(id);

        assert.deepEqual(summary.bands.auto, { turns: 0, notCaptured: true });
        assert.deepEqual(summary.bands.confirm, { turns: 0, notCaptured: true });
        assert.equal(summary.bands.open.turns, 1);
        // No zero-filled metrics on the bands that were never observed.
        for (const band of ['auto', 'confirm'] as const) {
            const stats = summary.bands[band] as Record<string, unknown>;
            assert.equal('pass' in stats, false, `${band} must not claim pass: 0`);
            assert.equal('p50LatencyMs' in stats, false, `${band} must not claim a latency it never measured`);
            assert.equal('matched' in stats, false);
        }
    });

    test('a turn with no JEV block is notCaptured, never bucketed as open', async () => {
        const id = 'band-none';
        const { store, service } = await fixture(id);
        await seedTurn(store, id, 't-plain', {
            startedAt: '2026-12-05T10:00:00.000Z',
            endedAt: '2026-12-05T10:00:02.000Z',
        });
        const summary = await service.jevBandSummary(id);
        assert.equal(summary.notCapturedTurns, 1);
        assert.equal(summary.totalTurns, 1);
        assert.equal(summary.bands.open.turns, 0);
        assert.equal(summary.bands.open.notCaptured, true);
    });
});

describe('W-JEV-7 — AC-7-3 / AC-7-4: counts come from the existing detail', () => {
    test('p50LatencyMs equals the median of the same durationMs the detail reports', async () => {
        const id = 'band-latency';
        const { store, service } = await fixture(id);
        const durations = [1000, 3000, 5000];
        for (let i = 0; i < durations.length; i += 1) {
            const start = Date.parse('2026-12-05T10:00:00.000Z') + i * 10_000;
            await seedTurn(store, id, `t-lat-${i}`, {
                startedAt: new Date(start).toISOString(),
                endedAt: new Date(start + durations[i]).toISOString(),
                jev: { mode: 'active', consent: true, confidence: 0.55, band: 'confirm', decision: 'confirm' },
            });
        }
        const summary = await service.jevBandSummary(id);
        assert.equal(summary.bands.confirm.turns, 3);
        assert.equal(summary.bands.confirm.p50LatencyMs, 3000);

        // Cross-check against the per-request surface the UI already shows.
        const detail = await service.get(id, 't-lat-2');
        assert.equal(detail.effectiveness.durationMs, 5000);
    });

    test('matched and mismatched are counted from adjudicateReported', async () => {
        const id = 'band-match';
        const { store, service } = await fixture(id);
        // 0.55 under 0.8/0.5 ⇒ confirm: agrees with the report.
        await seedTurn(store, id, 't-ok', {
            startedAt: '2026-12-05T10:00:00.000Z', endedAt: '2026-12-05T10:00:01.000Z',
            jev: { mode: 'active', consent: true, confidence: 0.55, band: 'confirm', decision: 'confirm' },
        });
        // 0.55 reported as `auto`: contradicts the thresholds ⇒ a mismatch, still not a denial.
        await seedTurn(store, id, 't-bad', {
            startedAt: '2026-12-05T10:00:02.000Z', endedAt: '2026-12-05T10:00:03.000Z',
            jev: { mode: 'active', consent: true, confidence: 0.55, band: 'auto', decision: 'auto' },
        });
        const summary = await service.jevBandSummary(id);
        assert.equal(summary.bands.confirm.matched, 1);
        assert.equal(summary.bands.auto.mismatched, 1);
        assert.equal(summary.bands.auto.matched, 0);
    });

    test('pass and blocked follow the turn outcome', async () => {
        const id = 'band-outcome';
        const { store, service } = await fixture(id);
        await seedTurn(store, id, 't-pass', {
            startedAt: '2026-12-05T10:00:00.000Z', endedAt: '2026-12-05T10:00:01.000Z', outcome: 'PASS',
            jev: { mode: 'active', consent: true, confidence: 0.2, band: 'open', decision: 'ask' },
        });
        await seedTurn(store, id, 't-block', {
            startedAt: '2026-12-05T10:00:02.000Z', endedAt: '2026-12-05T10:00:03.000Z', outcome: 'BLOCKED',
            jev: { mode: 'active', consent: true, confidence: 0.2, band: 'open', decision: 'ask' },
        });
        const summary = await service.jevBandSummary(id);
        assert.equal(summary.bands.open.pass, 1);
        assert.equal(summary.bands.open.blocked, 1);
    });

    test('receiptSealedTurns counts only turns already sealed', async () => {
        const id = 'band-seal';
        const { store, service } = await fixture(id);
        await seedTurn(store, id, 't-sealed', {
            startedAt: '2026-12-05T10:00:00.000Z', endedAt: '2026-12-05T10:00:01.000Z',
            jev: { mode: 'active', consent: true, confidence: 0.2, band: 'open', decision: 'ask' },
        });
        await seedTurn(store, id, 't-unsealed', {
            startedAt: '2026-12-05T10:00:02.000Z', endedAt: '2026-12-05T10:00:03.000Z',
            jev: { mode: 'active', consent: true, confidence: 0.2, band: 'open', decision: 'ask' },
        });
        // Sealing one turn is done through the receipt service, as the pipeline does.
        await new ReceiptService(store, new VerdictService(store)).issue(id, 't-sealed');
        const summary = await service.jevBandSummary(id);
        assert.equal(summary.bands.open.turns, 2);
        assert.equal(summary.bands.open.receiptSealedTurns, 1);
    });

    test('the summary is read-only: it does not seal a receipt for what it counts', async () => {
        const id = 'band-readonly';
        const { store, service } = await fixture(id);
        await seedTurn(store, id, 't-ro', {
            startedAt: '2026-12-05T10:00:00.000Z', endedAt: '2026-12-05T10:00:01.000Z',
            jev: { mode: 'active', consent: true, confidence: 0.2, band: 'open', decision: 'ask' },
        });
        const before = (await store.listReceipts(id)).length;
        await service.jevBandSummary(id);
        assert.equal((await store.listReceipts(id)).length, before, 'a summary must not create receipts');
    });
});

describe('W-JEV-7 — AC-7-2: descriptive only, no causal vocabulary', () => {
    test('the payload carries descriptiveOnly and no calibration field', async () => {
        const id = 'band-words';
        const { store, service } = await fixture(id);
        await seedTurn(store, id, 't-w', {
            startedAt: '2026-12-05T10:00:00.000Z', endedAt: '2026-12-05T10:00:01.000Z',
            jev: { mode: 'active', consent: true, confidence: 0.2, band: 'open', decision: 'ask' },
        });
        const summary = await service.jevBandSummary(id);
        assert.equal(summary.descriptiveOnly, true);
        const json = JSON.stringify(summary).toLowerCase();
        for (const forbidden of ['calibration', 'overconfident', 'confidenceaccuracy', 'accuracy']) {
            assert.equal(json.includes(forbidden), false, `payload must not contain "${forbidden}"`);
        }
    });

    test('criteriaDenominators reports the thresholds the bands were produced under', async () => {
        const id = 'band-denom';
        // No ConfigSnapshotService in this fixture ⇒ denominators are honestly null, not guessed.
        const { store, service } = await fixture(id);
        await seedTurn(store, id, 't-d', {
            startedAt: '2026-12-05T10:00:00.000Z', endedAt: '2026-12-05T10:00:01.000Z',
            jev: { mode: 'active', consent: true, confidence: 0.2, band: 'open', decision: 'ask' },
        });
        const summary = await service.jevBandSummary(id);
        assert.equal(summary.criteriaDenominators, null);
    });
});

describe('W-JEV-7 — window filter', () => {
    test('from/to excludes turns outside the window', async () => {
        const id = 'band-window';
        const { store, service } = await fixture(id);
        await seedTurn(store, id, 't-early', {
            startedAt: '2026-12-01T10:00:00.000Z', endedAt: '2026-12-01T10:00:01.000Z',
            jev: { mode: 'active', consent: true, confidence: 0.2, band: 'open', decision: 'ask' },
        });
        await seedTurn(store, id, 't-late', {
            startedAt: '2026-12-05T10:00:00.000Z', endedAt: '2026-12-05T10:00:01.000Z',
            jev: { mode: 'active', consent: true, confidence: 0.2, band: 'open', decision: 'ask' },
        });
        const summary = await service.jevBandSummary(id, { from: '2026-12-03T00:00:00.000Z' });
        assert.equal(summary.totalTurns, 1);
        assert.equal(summary.bands.open.turns, 1);
    });
});

describe('W-JEV-7 — pure aggregate', () => {
    test('an empty input yields three notCaptured bands and zero totals', () => {
        const summary = jevBandSummaryOf('x', [], { consumerRoot: '/tmp/none', sealedTraceIds: new Set() });
        assert.deepEqual(summary.bands.auto, { turns: 0, notCaptured: true });
        assert.equal(summary.totalTurns, 0);
        assert.equal(summary.notCapturedTurns, 0);
        assert.equal(summary.descriptiveOnly, true);
    });
});

/**
 * The Request Detail surface must not drop the label.
 *
 * Measured on `x79`: `decision.recorded.evidence.jev` carried `label: "auto"`, but the API returned
 * `label: null` because `jevOf` never mapped it — so a reader could see the granted band without
 * seeing the answer it was derived from, which is the one input `adjudicateReported` used.
 */
describe('jevOf exposes label', () => {
    const event = (jev: Record<string, unknown>) => ([{
        observationId: 'd1', traceId: 't-label', hostId: 'agy', runtimeKey: 'agy:agy',
        workerId: 'worker-build', event: 'decision.recorded', outcome: 'PASS',
        at: '2026-12-05T10:00:00.000Z', evidence: { verdict: 'allow', winner: 'worker-build', jev },
    }]);

    test('reports the label the host sent', async () => {
        const { jevOf } = await import('../src/modules/requests/request.service.js');
        const jev = jevOf(event({ mode: 'active', consent: true, confidence: 0.92, label: 'auto', band: 'auto', decision: 'auto' }) as any, '/tmp/none');
        assert.equal(jev?.label, 'auto');
        assert.equal(jev?.band, 'auto');
    });

    test('a demoted grant keeps both values visible', async () => {
        const { jevOf } = await import('../src/modules/requests/request.service.js');
        // `"Fix the bug."` measured `open @ 1.00`: the label must survive even when the grant is open.
        const jev = jevOf(event({ mode: 'active', consent: true, confidence: 1, label: 'open', band: 'open', decision: 'ask' }) as any, '/tmp/none');
        assert.equal(jev?.label, 'open');
        assert.equal(jev?.band, 'open');
    });

    test('reports null when the label was never sent (legacy rows)', async () => {
        const { jevOf } = await import('../src/modules/requests/request.service.js');
        const jev = jevOf(event({ mode: 'active', consent: true, confidence: 0.55, band: 'confirm', decision: 'confirm' }) as any, '/tmp/none');
        assert.equal(jev?.label, null);
        assert.equal(jev?.band, 'confirm');
    });
});
