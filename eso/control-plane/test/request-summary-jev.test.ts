/**
 * The request list carries a three-field JEV summary so the grid can filter mismatches without
 * fetching every detail page. The rules mirror Request Detail: a turn with no JEV block is `null`
 * (never an invented `open`), and `match` is the adjudicated value, not a re-derivation here.
 *
 * Run: cd eso/control-plane && bun test test/request-summary-jev.test.ts
 */
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryVerdictObsRepo } from './helpers/in-memory-verdict-obs.repo.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RequestService } from '../src/modules/requests/request.service.js';
import { ReceiptService } from '../src/modules/receipt/receipt.service.js';
import { VerdictService } from '../src/modules/verdict/verdict.service.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture(id: string) {
    const store = new InMemoryVerdictObsRepo();
    const root = mkdtempSync(join(tmpdir(), 'eso-summary-jev-'));
    roots.push(root);
    mkdirSync(join(root, '.harness'), { recursive: true });
    writeFileSync(join(root, '.harness', 'config.json'), JSON.stringify({
        profile: { integration: { jev: { mode: 'active', consent: true } } },
    }));
    const now = new Date().toISOString();
    await store.insertConsumer({
        id, name: id, root, sdlcRoot: 'sdlc', schemaName: `c_${id.replace(/[^a-z0-9]/g, '_')}`,
        status: 'ready', version: 1, storageMode: 'schema', materializedHash: null, createdAt: now, updatedAt: now,
    });
    const service = new RequestService(store, undefined, undefined, new ReceiptService(store, new VerdictService(store)));
    return { store, service };
}

async function seed(store: InMemoryVerdictObsRepo, id: string, traceId: string, jev?: Record<string, unknown>) {
    const base = { traceId, hostId: 'agy', runtimeKey: 'agy:agy', workerId: 'worker-build' };
    await store.insertObservation(id, {
        observationId: `${traceId}-prompt`, ...base, event: 'prompt.submitted', outcome: 'SUBMITTED',
        evidence: { userQuery: 'do work', workerId: 'worker-build' },
        at: '2026-12-05T10:00:00.000Z', idempotencyKey: `${traceId}-prompt`,
    });
    await store.insertObservation(id, {
        observationId: `${traceId}-decision`, ...base, event: 'decision.recorded', outcome: 'PASS',
        evidence: { verdict: 'allow', winner: 'worker-build', schemaVersion: 1, ...(jev ? { jev } : {}) },
        at: '2026-12-05T10:00:02.000Z', idempotencyKey: `${traceId}-decision`,
    });
}

describe('request summary — JEV projection', () => {
    test('a matching turn carries mode, band and match=true', async () => {
        const id = 'sum-match';
        const { store, service } = await fixture(id);
        await seed(store, id, 't-match', { mode: 'active', consent: true, confidence: 0.9, label: 'auto', band: 'auto' });
        const { items } = await service.list(id);
        assert.equal(items.length, 1);
        assert.deepEqual(items[0].jev, { mode: 'active', band: 'auto', match: true });
    });

    test('a turn whose reported band contradicts its label is filtered as a mismatch', async () => {
        const id = 'sum-mismatch';
        const { store, service } = await fixture(id);
        // label open + confidence 1 keeps the expected band at open, so reporting `auto` mismatches.
        await seed(store, id, 't-mismatch', { mode: 'active', consent: true, confidence: 1, label: 'open', band: 'auto' });
        const { items } = await service.list(id);
        assert.deepEqual(items[0].jev, { mode: 'active', band: 'auto', match: false });
    });

    test('a turn without a JEV block reports null, never a synthesised band', async () => {
        const id = 'sum-none';
        const { store, service } = await fixture(id);
        await seed(store, id, 't-plain');
        const { items } = await service.list(id);
        assert.equal(items[0].jev, null);
    });
});
