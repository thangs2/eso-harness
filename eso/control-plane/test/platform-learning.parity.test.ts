import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testConsumerId } from './helpers/pg-test-db.js';
import { PgPoolService } from '../src/common/infrastructure/persistence/pg-pool.service.js';
import { PgSqlRunner } from '../src/common/infrastructure/persistence/pg-sql-runner.js';
import { PgPlatformStore } from '../src/platform/registry/store.js';
import { PgScopedDb } from '../src/common/db/isolation.js';
import { RegistryService } from '../src/platform/registry/index.js';
import { AuthService } from '../src/common/auth/auth.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { createPlatformControlPlane } from '../src/main.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;
async function read(response: Response) { const text = await response.text(); let body: any = null; try { body = text ? JSON.parse(text) : null; } catch {} return { status: response.status, body, text }; }
const input = { risk_kind: 'missing_test', risks: [{ risk_id: 'r1' }, { risk_id: 'r2' }], expected_effect: 'reduce missing tests', revert: { action: 'restore previous skill version' } };

qcTest('Learning routes parity', async () => {
    const pool = new PgPoolService(); const runner = new PgSqlRunner(pool.getPool()); const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema(); const registry = new RegistryService(store); await registry.initialize();
    const idO = testConsumerId('learn-o'); const idP = testConsumerId('learn-p');
    const rootO = mkdtempSync(join(tmpdir(), 'eso-learn-o-')); const rootP = mkdtempSync(join(tmpdir(), 'eso-learn-p-'));
    for (const [id, root] of [[idO, rootO], [idP, rootP]] as const) {
        await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]);
        await registry.createConsumer({ id, name: id, root, actor: { kind: 'operator', label: 'learn@test' } });
    }
    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`; const bearer = 'Bearer t';
    let oracle: any; let platform: any;
    try {
        oracle = await createPlatformServer({ store, auth: new AuthService({ user: 'operator', password: 'secret', token: 't' }), scoped: new PgScopedDb(runner) });
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 't' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const bases = [[`http://127.0.0.1:${oracle.server.address().port}`, idO], [`http://127.0.0.1:${platform.getHttpServer().address().port}`, idP]] as const;
        for (const [base, id] of bases) {
            const list = await read(await fetch(`${base}/api/v1/consumers/${id}/learning/proposals`, { headers: { authorization: basic } }));
            assert.equal(list.status, 200); assert.ok(Array.isArray(list.body.proposals));
            const discover = await read(await fetch(`${base}/api/v1/consumers/${id}/learning/jev-band/discover`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.equal(discover.status, 200);
        }
        const proposals: any[] = [];
        for (const [base, id] of bases) {
            const proposal = await read(await fetch(`${base}/api/v1/consumers/${id}/learning/proposals`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify(input) }));
            assert.equal(proposal.status, 200, JSON.stringify(proposal.body)); assert.equal(proposal.body.status, 'proposed'); proposals.push({ base, id, proposalId: proposal.body.proposal_id });
            const approved = await read(await fetch(`${base}/api/v1/consumers/${id}/learning/proposals/${proposal.body.proposal_id}/approve`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.equal(approved.status, 200); assert.equal(approved.body.status, 'approved');
            const applied = await read(await fetch(`${base}/api/v1/consumers/${id}/learning/proposals/${proposal.body.proposal_id}/apply`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.equal(applied.status, 200); assert.equal(applied.body.status, 'applied');
            const measured = await read(await fetch(`${base}/api/v1/consumers/${id}/learning/proposals/${proposal.body.proposal_id}/measure`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ now: new Date(Date.now() + 32 * 86400000).toISOString(), metrics: { before: { unsat_rate: 0.5, defect_rate: 2 }, after: { unsat_rate: 0.2, defect_rate: 2 } } }) }));
            assert.equal(measured.status, 200); assert.equal(measured.body.evaluation.effective, true);
            const reverted = await read(await fetch(`${base}/api/v1/consumers/${id}/learning/proposals/${proposal.body.proposal_id}/revert`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'rollback test' }) }));
            assert.equal(reverted.status, 200); assert.equal(reverted.body.status, 'reverted');
        }
        for (const first of proposals) {
            const rejected = await read(await fetch(`${first.base}/api/v1/consumers/${first.id}/learning/proposals`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ ...input, risk_kind: 'other' }) }));
            const rejected2 = await read(await fetch(`${first.base}/api/v1/consumers/${first.id}/learning/proposals/${rejected.body.proposal_id}/reject`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'not needed' }) }));
            assert.equal(rejected2.status, 200); assert.equal(rejected2.body.status, 'rejected');
            const early = await read(await fetch(`${first.base}/api/v1/consumers/${first.id}/learning/proposals`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ ...input, risk_kind: 'early' }) }));
            await fetch(`${first.base}/api/v1/consumers/${first.id}/learning/proposals/${early.body.proposal_id}/approve`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' });
            await fetch(`${first.base}/api/v1/consumers/${first.id}/learning/proposals/${early.body.proposal_id}/apply`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' });
            const earlyMeasure = await read(await fetch(`${first.base}/api/v1/consumers/${first.id}/learning/proposals/${early.body.proposal_id}/measure`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ metrics: { before: {}, after: {} } }) }));
            assert.notEqual(earlyMeasure.status, 200); assert.match(earlyMeasure.text, /NO_MEASUREMENT/);

            const noRevert = await read(await fetch(`${first.base}/api/v1/consumers/${first.id}/learning/proposals`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ ...input, revert: {} }) }));
            assert.notEqual(noRevert.status, 200); assert.match(noRevert.text, /NO_REVERT/);
            const machineProposal = await read(await fetch(`${first.base}/api/v1/consumers/${first.id}/learning/proposals`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ ...input, risk_kind: 'rbac' }) }));
            const machineApprove = await read(await fetch(`${first.base}/api/v1/consumers/${first.id}/learning/proposals/${machineProposal.body.proposal_id}/approve`, { method: 'POST', headers: { authorization: bearer, 'content-type': 'application/json' }, body: '{}' }));
            assert.notEqual(machineApprove.status, 200); assert.match(machineApprove.text, /operator/i);
        }
    } finally {
        try { await platform?.close(); } catch {} try { await oracle?.close(); } catch {}
        for (const id of [idO, idP]) { await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined); }
        await pool.onModuleDestroy(); rmSync(rootO, { recursive: true, force: true }); rmSync(rootP, { recursive: true, force: true });
    }
});
