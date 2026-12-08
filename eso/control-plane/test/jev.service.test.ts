import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { JevService } from '../src/modules/judgment/jev.service.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture(jev: any) {
    const record: any = { id: 'jev-consumer', name: 'JEV', root: '', sdlcRoot: 'sdlc', schemaName: 'c_jev', status: 'ready', version: 1, storageMode: 'schema', materializedHash: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const events: any[] = [];
    const store: any = { getConsumer: async (id: string) => id === 'jev-consumer' ? record : null, appendEvent: async (e: any) => { events.push(e); return e; }, listEvents: async (id: string) => events.filter((e: any) => e.consumerId === id) };
    const root = mkdtempSync(join(tmpdir(), 'eso-jev-'));
    roots.push(root);
    mkdirSync(join(root, '.harness'), { recursive: true });
    writeFileSync(join(root, '.harness', 'config.json'), JSON.stringify({ profile: { profile: { integration: { jev } } } }));
    record.root = root;
    return { service: new JevService(store), store };
}

describe('JEV decision facade', () => {
    it('off never decides', async () => {
        const { service } = await fixture({ mode: 'off' });
        const result = await service.decide('jev-consumer', { confidence: 0.99 });
        assert.equal(result.decision, 'ask');
        assert.equal(result.band, null);
    });

    it('active maps confidence to auto/confirm/ask bands', async () => {
        const { service, store } = await fixture({ mode: 'active', consent: true, autoThreshold: 0.8, confirmThreshold: 0.5 });
        assert.equal((await service.decide('jev-consumer', { confidence: 0.9 })).decision, 'auto');
        assert.equal((await service.decide('jev-consumer', { confidence: 0.6 })).decision, 'confirm');
        assert.equal((await service.decide('jev-consumer', { confidence: 0.2 })).decision, 'ask');
        const events = await store.listEvents('jev-consumer');
        assert.equal(events.some((event) => event.detail?.jevDecision?.decision === 'auto'), true);
    });

    it('shadow observes and never decides', async () => {
        const { service } = await fixture({ mode: 'shadow', consent: true, autoThreshold: 0.8, confirmThreshold: 0.5 });
        const result = await service.decide('jev-consumer', { confidence: 0.95 });
        assert.equal(result.decision, 'observe');
        assert.equal(result.band, 'auto');
    });

    it('rejects missing consent and invalid confidence', async () => {
        const { service } = await fixture({ mode: 'active', consent: false });
        await assert.rejects(service.decide('jev-consumer', { confidence: 0.9 }), (error: any) => /consent/.test(String(error.detail)));
        await assert.rejects(service.decide('jev-consumer', { confidence: 2 }), (error: any) => /confidence/.test(String(error.detail)));
    });
});

/**
 * `moreConservative(label, bandForConfidence(confidence))` — the measured cases from `api.typesafe.ai`.
 *
 * `confidence` is the model's certainty in the LABEL it chose, not a clarity score. `"Fix the bug."`
 * measured `open @ 1.00`: certainty that the task is ambiguous. Scoring confidence alone promoted
 * that to `auto`. Every case below was observed on the live API (6/6), so a change to the rule that
 * flips any of them is a regression, not a preference.
 */
describe('CJEV — label + confidence must not promote autonomy', () => {
    const cases: Array<[string, { label: string; confidence: number; band: string }, string]> = [
        ['A1 auto @ 0.89', { label: 'auto', confidence: 0.89, band: 'auto' }, 'auto'],
        ['A2 auto @ 1.00', { label: 'auto', confidence: 1.0, band: 'auto' }, 'auto'],
        ['B1 confirm @ 0.82', { label: 'confirm', confidence: 0.82, band: 'confirm' }, 'confirm'],
        ['B2 confirm @ 0.42', { label: 'confirm', confidence: 0.42, band: 'open' }, 'open'],
        ['C1 open @ 1.00', { label: 'open', confidence: 1.0, band: 'open' }, 'open'],
        ['C2 open @ 1.00', { label: 'open', confidence: 1.0, band: 'open' }, 'open'],
    ];

    for (const [name, reported, expected] of cases) {
        it(`${name} -> expectedBand ${expected}, match true`, async () => {
            const { } = await fixture({ mode: 'active', consent: true, autoThreshold: 0.8, confirmThreshold: 0.5 });
            const root = roots[roots.length - 1];
            const { adjudicateReported } = await import('../src/modules/judgment/jev.service.js');
            const result = adjudicateReported(root, { mode: 'active', consent: true, ...reported });
            assert.equal(result.expectedBand, expected);
            assert.equal(result.match, true);
        });
    }

    it('an inflated band is still caught', async () => {
        const { } = await fixture({ mode: 'active', consent: true, autoThreshold: 0.8, confirmThreshold: 0.5 });
        const root = roots[roots.length - 1];
        const { adjudicateReported } = await import('../src/modules/judgment/jev.service.js');
        // `"Fix the bug."` reported as auto: the label says open, so this is the exact inflation the
        // rule exists to catch.
        const result = adjudicateReported(root, { mode: 'active', consent: true, label: 'open', confidence: 1, band: 'auto' });
        assert.equal(result.expectedBand, 'open');
        assert.equal(result.match, false);
    });

    it('backward compatible: no label keeps the confidence-only rule', async () => {
        const { } = await fixture({ mode: 'active', consent: true, autoThreshold: 0.8, confirmThreshold: 0.5 });
        const root = roots[roots.length - 1];
        const { adjudicateReported } = await import('../src/modules/judgment/jev.service.js');
        assert.equal(adjudicateReported(root, { mode: 'active', consent: true, confidence: 0.9, band: 'auto' }).expectedBand, 'auto');
        assert.equal(adjudicateReported(root, { mode: 'active', consent: true, confidence: 0.6, band: 'confirm' }).expectedBand, 'confirm');
        assert.equal(adjudicateReported(root, { mode: 'active', consent: true, confidence: 0.2, band: 'open' }).expectedBand, 'open');
    });
});
