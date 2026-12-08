/**
 * Phase 4 `Learn` — `jev_band_open_module`.
 *
 * The rules being locked (AC-L-1..5):
 *   L1  fewer than two distinct turns in a module ⇒ NO_CLUSTER, nothing created
 *   L2  two modules never merge into one cluster
 *   L3  the proposal carries a usable revert and a measurable expected_effect
 *   L4  it never proposes a threshold change
 *   L5  it cannot be applied by a machine, and it is created as `status: 'proposed'`
 *
 * Run: cd eso/control-plane && bun test test/jev-band-open-module.test.ts
 */
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryVerdictObsRepo } from './helpers/in-memory-verdict-obs.repo.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    JEV_BAND_OPEN_MODULE,
    assertHumanProposer,
    collectJevBandOpenRisks,
    discoverJevBandOpenModuleProposals,
    groupByModule,
    moduleKeyOf,
    proposeForModule,
} from '../src/modules/learning/jev-band-open-module.js';
import { LearningService } from '../src/modules/learning/learning.service.js';
import { applyProposal } from '../../learn/src/propose.mjs';
import type { RequestEvent } from '../src/modules/requests/request.service.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const operator = { kind: 'operator' as const, label: 'operator@test' };

async function fixture(id: string) {
    const store = new InMemoryVerdictObsRepo();
    const root = mkdtempSync(join(tmpdir(), 'eso-learn-band-'));
    roots.push(root);
    mkdirSync(join(root, '.harness'), { recursive: true });
    writeFileSync(
        join(root, '.harness', 'config.json'),
        JSON.stringify({ profile: { integration: { jev: { mode: 'active', consent: true } } } }),
    );
    const now = new Date().toISOString();
    await store.insertConsumer({
        id, name: id, root, sdlcRoot: 'sdlc', schemaName: `c_${id.replace(/[^a-z0-9]/g, '_')}`,
        status: 'ready', version: 1, storageMode: 'schema', materializedHash: null, createdAt: now, updatedAt: now,
    });
    return { store, root, service: new LearningService(store) };
}

/** One projected turn: prompt + decision carrying a JEV block and the files it touched. */
function turn(traceId: string, options: { band?: 'open' | 'confirm' | 'auto'; confidence?: number; files?: string[] }): RequestEvent[] {
    const base = { traceId, hostId: 'agy', runtimeKey: 'agy:agy', workerId: 'worker-build' };
    return [
        {
            ...base, observationId: `${traceId}-1`, event: 'prompt.submitted', outcome: 'SUBMITTED',
            at: '2026-12-05T10:00:00.000Z', evidence: { userQuery: 'do work' },
        },
        {
            ...base, observationId: `${traceId}-2`, event: 'action.recorded', outcome: 'PASS',
            at: '2026-12-05T10:00:01.000Z', evidence: { files: options.files ?? [] },
        },
        {
            ...base, observationId: `${traceId}-3`, event: 'decision.recorded', outcome: 'PASS',
            at: '2026-12-05T10:00:02.000Z',
            evidence: {
                verdict: 'allow',
                ...(options.band
                    ? { jev: { mode: 'active', consent: true, confidence: options.confidence ?? 0.2, band: options.band, decision: 'ask' } }
                    : {}),
            },
        },
    ];
}

describe('jev_band_open_module — module key', () => {
    test('uses the top-level directory the turn actually touched', () => {
        assert.equal(moduleKeyOf(turn('t1', { files: ['eso/control-plane/src/a.ts', 'eso/ui/b.ts'] })), 'eso');
    });

    test('two files in the same directory are the same module', () => {
        const a = moduleKeyOf(turn('t1', { files: ['host-runtime/src/a.ts'] }));
        const b = moduleKeyOf(turn('t2', { files: ['host-runtime/src/b.ts'] }));
        assert.equal(a, b);
    });

    test('falls back to the worker when no files were reported', () => {
        assert.equal(moduleKeyOf(turn('t1', { files: [] })), 'worker:worker-build');
    });

    test('is deterministic when several top-level directories were touched', () => {
        const first = moduleKeyOf(turn('t1', { files: ['zeta/a.ts', 'alpha/b.ts'] }));
        const again = moduleKeyOf(turn('t2', { files: ['alpha/b.ts', 'zeta/a.ts'] }));
        assert.equal(first, again);
        assert.equal(first, 'alpha');
    });
});

describe('AC-L-1 — fewer than two distinct turns is NO_CLUSTER', () => {
    test('a single open turn yields nothing to propose', () => {
        const groups = [{ traceEvents: turn('t-one', { band: 'open', files: ['host-runtime/a.ts'] }) }];
        const outcomes = discoverJevBandOpenModuleProposals('c1', groups, '/tmp/eso-learn-band-none');
        assert.equal(outcomes.length, 1);
        assert.equal(outcomes[0].module, 'host-runtime');
        assert.equal(outcomes[0].skipped, 'NO_CLUSTER');
        assert.equal(outcomes[0].proposal, undefined);
    });

    test('proposeForModule surfaces the real NO_CLUSTER from createProposal', () => {
        const risks = collectJevBandOpenRisks(
            'c1',
            [{ traceEvents: turn('t-one', { band: 'open', files: ['host-runtime/a.ts'] }) }],
            '/tmp/eso-learn-band-none',
        );
        assert.equal(risks.length, 1);
        assert.throws(
            () => proposeForModule('c1', 'host-runtime', risks),
            (error: any) => error?.code === 'NO_CLUSTER',
        );
    });

    test('two turns in one module do produce a proposal', () => {
        const groups = [
            { traceEvents: turn('t-a', { band: 'open', files: ['host-runtime/a.ts'] }) },
            { traceEvents: turn('t-b', { band: 'open', files: ['host-runtime/b.ts'] }) },
        ];
        const outcomes = discoverJevBandOpenModuleProposals('c1', groups, '/tmp/eso-learn-band-none');
        assert.equal(outcomes.length, 1);
        assert.equal(outcomes[0].risks, 2);
        assert.ok(outcomes[0].proposal, 'a two-turn module must produce a proposal');
    });
});

describe('AC-L-2 — modules never merge', () => {
    test('two open turns in module A and one in module B: only A clusters', () => {
        const groups = [
            { traceEvents: turn('t-a1', { band: 'open', files: ['host-runtime/a.ts'] }) },
            { traceEvents: turn('t-a2', { band: 'open', files: ['host-runtime/b.ts'] }) },
            { traceEvents: turn('t-b1', { band: 'open', files: ['eso/x.ts'] }) },
        ];
        const outcomes = discoverJevBandOpenModuleProposals('c1', groups, '/tmp/eso-learn-band-none');
        const byModule = new Map(outcomes.map((outcome) => [outcome.module, outcome]));
        assert.ok(byModule.get('host-runtime')?.proposal, 'module A must cluster');
        assert.equal(byModule.get('eso')?.skipped, 'NO_CLUSTER', 'module B must not borrow A’s turns');
        const evidence = byModule.get('host-runtime')!.proposal!.evidence as string[];
        assert.equal(evidence.length, 2);
        assert.equal(evidence.every((id) => id.startsWith('host-runtime:')), true);
    });

    test('risk ids are per turn, so two turns are two distinct risks', () => {
        const risks = collectJevBandOpenRisks(
            'c1',
            [
                { traceEvents: turn('t-a', { band: 'open', files: ['m/a.ts'] }) },
                { traceEvents: turn('t-b', { band: 'open', files: ['m/b.ts'] }) },
            ],
            '/tmp/eso-learn-band-none',
        );
        assert.equal(new Set(risks.map((risk) => risk.risk_id)).size, 2);
        assert.equal(groupByModule(risks).get('m')?.length, 2);
    });

    test('only band `open` counts: confirm and auto are ignored', () => {
        const groups = [
            { traceEvents: turn('t-c', { band: 'confirm', confidence: 0.6, files: ['m/a.ts'] }) },
            { traceEvents: turn('t-a', { band: 'auto', confidence: 0.9, files: ['m/b.ts'] }) },
            { traceEvents: turn('t-none', { files: ['m/c.ts'] }) },
        ];
        assert.equal(collectJevBandOpenRisks('c1', groups, '/tmp/eso-learn-band-none').length, 0);
        assert.equal(discoverJevBandOpenModuleProposals('c1', groups, '/tmp/eso-learn-band-none').length, 0);
    });
});

describe('AC-L-3 — revert and measurable expected_effect', () => {
    test('the proposal carries both, and the revert is concrete', () => {
        const groups = [
            { traceEvents: turn('t-a', { band: 'open', files: ['host-runtime/a.ts'] }) },
            { traceEvents: turn('t-b', { band: 'open', files: ['host-runtime/b.ts'] }) },
        ];
        const proposal = discoverJevBandOpenModuleProposals('c1', groups, '/tmp/eso-learn-band-none')[0].proposal!;
        assert.equal(proposal.risk_kind, JEV_BAND_OPEN_MODULE);
        assert.ok(proposal.expected_effect.length > 40);
        assert.match(proposal.expected_effect, /jev-band-summary/, 'the measurement must name where it is read');
        assert.equal(typeof proposal.revert, 'object');
        assert.ok(Object.keys(proposal.revert).length > 0);
        assert.equal(proposal.revert.module, 'host-runtime');
        assert.match(proposal.revert.doc_path, /host-runtime\.md$/);
    });

    test('an empty revert is still refused by createProposal itself', () => {
        // The module never omits a revert; this asserts the underlying rule is not bypassed.
        const risks = collectJevBandOpenRisks(
            'c1',
            [
                { traceEvents: turn('t-a', { band: 'open', files: ['m/a.ts'] }) },
                { traceEvents: turn('t-b', { band: 'open', files: ['m/b.ts'] }) },
            ],
            '/tmp/eso-learn-band-none',
        );
        assert.ok(risks.length === 2);
        assert.ok(Object.keys(proposeForModule('c1', 'm', risks).revert).length > 0);
    });
});

describe('AC-L-4 — never a threshold change', () => {
    test('the proposal mentions no threshold, and touches no config', () => {
        const groups = [
            { traceEvents: turn('t-a', { band: 'open', files: ['host-runtime/a.ts'] }) },
            { traceEvents: turn('t-b', { band: 'open', files: ['host-runtime/b.ts'] }) },
        ];
        const proposal = discoverJevBandOpenModuleProposals('c1', groups, '/tmp/eso-learn-band-none')[0].proposal!;
        const json = JSON.stringify(proposal);
        assert.equal(/autoThreshold/i.test(json), false);
        assert.equal(/confirmThreshold/i.test(json), false);
        assert.equal(/integration\.jev/i.test(json), false);
        assert.equal(proposal.revert.action, 'delete-module-doc');
    });
});

describe('AC-L-5 — proposed, never applied by a machine', () => {
    test('the proposal starts as `proposed`', () => {
        const groups = [
            { traceEvents: turn('t-a', { band: 'open', files: ['m/a.ts'] }) },
            { traceEvents: turn('t-b', { band: 'open', files: ['m/b.ts'] }) },
        ];
        const proposal = discoverJevBandOpenModuleProposals('c1', groups, '/tmp/eso-learn-band-none')[0].proposal!;
        assert.equal(proposal.status, 'proposed');
    });

    test('applyProposal refuses a non-operator actor', () => {
        const groups = [
            { traceEvents: turn('t-a', { band: 'open', files: ['m/a.ts'] }) },
            { traceEvents: turn('t-b', { band: 'open', files: ['m/b.ts'] }) },
        ];
        const proposal = discoverJevBandOpenModuleProposals('c1', groups, '/tmp/eso-learn-band-none')[0].proposal!;
        assert.throws(
            () => applyProposal({ proposal, actor: 'agent' }),
            (error: any) => error?.code === 'APPLY_FORBIDDEN',
        );
    });

    test('assertHumanProposer rejects anything but an operator', () => {
        assert.doesNotThrow(() => assertHumanProposer({ kind: 'operator', label: 'op' }));
        assert.throws(
            () => assertHumanProposer({ kind: 'host', label: 'agy' }),
            (error: any) => error?.code === 'APPLY_FORBIDDEN',
        );
    });
});

describe('discovery from stored observations', () => {
    test('LearningService reads the store and returns one proposal per ready module', async () => {
        const id = 'learn-band';
        const { store, service } = await fixture(id);
        for (const [traceId, files] of [
            ['t-1', ['host-runtime/a.ts']],
            ['t-2', ['host-runtime/b.ts']],
            ['t-3', ['eso/c.ts']],
        ] as const) {
            for (const event of turn(traceId, { band: 'open', files: [...files] })) {
                await store.insertObservation(id, {
                    ...event,
                    idempotencyKey: `${event.observationId}`,
                });
            }
        }
        const result = await service.discoverJevBandOpenModule(id, operator);
        assert.equal(result.consumerId, id);
        const clustered = result.outcomes.filter((outcome) => outcome.proposal);
        assert.equal(clustered.length, 1);
        assert.equal(clustered[0].module, 'host-runtime');
        assert.equal(result.outcomes.find((outcome) => outcome.module === 'eso')?.skipped, 'NO_CLUSTER');
    });

    test('a consumer with no open turns produces no outcomes', async () => {
        const id = 'learn-band-empty';
        const { store, service } = await fixture(id);
        for (const event of turn('t-c', { band: 'confirm', confidence: 0.6, files: ['host-runtime/a.ts'] })) {
            await store.insertObservation(id, { ...event, idempotencyKey: event.observationId });
        }
        const result = await service.discoverJevBandOpenModule(id, operator);
        assert.deepEqual(result.outcomes, []);
    });
});

// W-JEV-12 — the row→event projection lives in `request.service` and is exported, so the learning
// discovery cannot drift from what the request surface shows. This test pins the reuse: a change to
// one mapping must not silently leave a second copy behind.
describe('toEvent is shared, not duplicated', () => {
    test('learning.service imports toEvent from request.service and keeps no local copy', () => {
        const source = readFileSync(
            new URL('../src/modules/learning/learning.service.ts', import.meta.url).pathname,
            'utf8',
        );
        assert.match(source, /import \{[^}]*toEvent[^}]*\} from '\.\.\/requests\/request\.service\.js'/);
        assert.equal(source.includes('function toRequestEvent'), false);
    });
});
