/**
 * G-35-d (A) — `worker-policy` reads the same bar as the pre-execution gate.
 *
 * Before this, `requirementsOf` kept only entries carrying `kind`, so the evidence bars the gate
 * grades (`{evidence_kind: 'AGENTS.md', min_basis: 'verified'}`) were dropped outright — measured:
 * `[{kind:'audit', metric:'rubric', op:'>=', value:85}, {evidence_kind:'AGENTS.md'}]` came out as
 * `["audit"]`. The two paths therefore disagreed about one field: each graded the half of the bar
 * the other ignored, so a turn could be certified `sufficient` on its evidence while its quality
 * metric was never looked at, or the reverse.
 *
 * What must hold after delegating to `parseWorkerBar`:
 *   - a metric bar still gates exactly as before (kind/metric/op/value preserved);
 *   - an evidence bar is no longer dropped, and an `AGENTS.md` answer satisfies it;
 *   - a missing `AGENTS.md` is reported as missing, not silently ignored.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { WorkerPolicyService } from '../src/modules/workers/worker-policy.service.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function storeWithBar(bar: unknown[]): any {
    const root = mkdtempSync(join(tmpdir(), 'eso-g35d-'));
    roots.push(root);
    return {
        getConsumer: async () => ({ id: 'c-g35d', root, status: 'ready' }),
        knowledgeWorker: async (_consumerId: string, workerId: string) => ({
            id: workerId, name: workerId, role: workerId, layer: 'gate',
            scope: '**', status: 'active', verbs: ['read', 'approve'], bar,
        }),
        recordWorkerEvent: async () => undefined,
    };
}

const auditBar = { kind: 'audit', metric: 'rubric', op: '>=', value: 85 };
const agentsBar = { evidence_kind: 'AGENTS.md', min_basis: 'verified' };

describe('G-35-d · worker-policy reads evidence and metric bars', () => {
    test('a metric bar still gates on rubric exactly as before', async () => {
        const service = new WorkerPolicyService(storeWithBar([auditBar]));
        const pass = await service.check('c-g35d', 'worker-audit', { verb: 'approve', evidence: [{ kind: 'audit', rubric: 90 }] });
        assert.equal(pass.decision, 'ALLOW');
        const fail = await service.check('c-g35d', 'worker-audit', { verb: 'approve', evidence: [{ kind: 'audit', rubric: 60 }] });
        assert.equal(fail.decision, 'DENY');
        assert.match(String(fail.reasons.join(',')), /EVIDENCE_FAILED:Audit rubric >= 85/);
    });

    test('an evidence bar is no longer dropped: a present AGENTS.md satisfies it', async () => {
        const service = new WorkerPolicyService(storeWithBar([agentsBar]));
        const result = await service.check('c-g35d', 'worker-audit', { verb: 'approve',
            evidence: [{ kind: 'manual', label: 'AGENTS.md', basis: 'verified' }],
        });
        assert.equal(result.decision, 'ALLOW', 'the evidence bar must be graded, and it is present');
    });

    test('a missing AGENTS.md is reported, not silently ignored', async () => {
        const service = new WorkerPolicyService(storeWithBar([agentsBar]));
        const result = await service.check('c-g35d', 'worker-audit', { verb: 'approve', evidence: [] });
        assert.equal(result.decision, 'DENY');
        assert.match(String(result.reasons.join(',')), /AGENTS\.md/, 'the gap names the file');
    });

    test('both kinds in one bar are both enforced', async () => {
        const service = new WorkerPolicyService(storeWithBar([auditBar, agentsBar]));
        const ok = await service.check('c-g35d', 'worker-audit', { verb: 'approve',
            evidence: [{ kind: 'audit', rubric: 90 }, { kind: 'manual', label: 'AGENTS.md', basis: 'verified' }],
        });
        assert.equal(ok.decision, 'ALLOW');
        // Satisfying the metric but not the evidence must still deny — that was the hole.
        const missing = await service.check('c-g35d', 'worker-audit', { verb: 'approve', evidence: [{ kind: 'audit', rubric: 90 }] });
        assert.equal(missing.decision, 'DENY');
        assert.match(String(missing.reasons.join(',')), /AGENTS\.md/);
    });
});
