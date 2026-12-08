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

qcTest('Workers/Flows/Rules routes parity', async () => {
    const pool = new PgPoolService(); const runner = new PgSqlRunner(pool.getPool()); const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema(); const registry = new RegistryService(store); await registry.initialize();
    const idO = testConsumerId('wfr-o'); const idP = testConsumerId('wfr-p'); const rootO = mkdtempSync(join(tmpdir(), 'eso-wfr-o-')); const rootP = mkdtempSync(join(tmpdir(), 'eso-wfr-p-'));
    for (const [id, root] of [[idO, rootO], [idP, rootP]] as const) {
        await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]);
        await registry.createConsumer({ id, name: id, root, actor: { kind: 'operator', label: 'wfr@test' } });
    }
    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`; let oracle: any; let platform: any;
    try {
        oracle = await createPlatformServer({ store, auth: new AuthService({ user: 'operator', password: 'secret', token: 't' }), scoped: new PgScopedDb(runner) });
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 't' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const bases = [[`http://127.0.0.1:${oracle.server.address().port}`, idO], [`http://127.0.0.1:${platform.getHttpServer().address().port}`, idP]] as const;
        for (const [base, id] of bases) {
            for (const path of ['flows', 'workers', 'workers/sync/status', 'workers/imports', 'rules', 'material/summary']) {
                const response = await read(await fetch(`${base}/api/v1/consumers/${id}/${path}`, { headers: { authorization: basic } }));
                assert.equal(response.status, 200, `${path}: ${response.status} ${response.text.slice(0, 100)}`);
            }
            const edges = await read(await fetch(`${base}/api/v1/consumers/${id}/workers`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ workers: [], edges: [{ id: 'e1' }] }) }));
            assert.equal(edges.status, 422, JSON.stringify(edges.body));
            assert.equal(edges.body.code, 'EDGES_MOVED_TO_FLOW');
            const workersBody = { workers: [{ id: 'worker-a', name: 'A', role: 'worker', layer: 'peer', scope: 'x', status: 'active' }, { id: 'worker-b', name: 'B', role: 'worker', layer: 'peer', scope: 'x', status: 'active' }], edges: [] };
            const putWorkers = await read(await fetch(`${base}/api/v1/consumers/${id}/workers`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify(workersBody) }));
            assert.equal(putWorkers.status, 200, JSON.stringify(putWorkers.body));
            const readWorkers = await read(await fetch(`${base}/api/v1/consumers/${id}/workers`, { headers: { authorization: basic } }));
            assert.equal(readWorkers.status, 200);
            assert.deepEqual(readWorkers.body.workers.map((w: any) => w.id), ['worker-a', 'worker-b']);
            const flowBody = { id: 'flow-main', name: 'Main', nodes: [{ workerId: 'worker-a', x: 0, y: 0 }, { workerId: 'worker-b', x: 200, y: 0 }], edges: [{ id: 'e1', from: 'worker-a', to: 'worker-b', on: 'WORKER_COMPLETED' }], viewport: { x: 0, y: 0, zoom: 1 } };
            const draft = await read(await fetch(`${base}/api/v1/consumers/${id}/flows/flow-main`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify(flowBody) }));
            assert.equal(draft.status, 200, JSON.stringify(draft.body));
            const valid = await read(await fetch(`${base}/api/v1/consumers/${id}/flows/flow-main/validate`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.equal(valid.status, 200); assert.equal(valid.body.ok, true);
            const published = await read(await fetch(`${base}/api/v1/consumers/${id}/flows/flow-main/publish`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.equal(published.status, 200, JSON.stringify(published.body));
            const versions = await read(await fetch(`${base}/api/v1/consumers/${id}/flows/flow-main/versions`, { headers: { authorization: basic } }));
            assert.equal(versions.status, 200); assert.equal(versions.body[0]?.version, 1);
            const setDefault = await read(await fetch(`${base}/api/v1/consumers/${id}/flows/default`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ flowId: 'flow-main', version: 1 }) }));
            assert.equal(setDefault.status, 200, JSON.stringify(setDefault.body));
            const getDefault = await read(await fetch(`${base}/api/v1/consumers/${id}/flows/default`, { headers: { authorization: basic } }));
            assert.equal(getDefault.status, 200); assert.equal(getDefault.body.id, 'flow-main');
            const noDraft = await read(await fetch(`${base}/api/v1/consumers/${id}/flows/missing-flow/publish`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.notEqual(noDraft.status, 200); assert.equal(noDraft.body.code, 'FLOW_NO_DRAFT');
            const sync = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/sync`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.equal(sync.status, 200);
            const importPreview = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/import/preview`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ files: [] }) }));
            assert.equal(importPreview.status, 200);
            const audit = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/import/audit`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ sourceFile: 'a.md', sourceHash: 'h1', sourceType: 'agent', workerId: 'worker-a', action: 'import' }) }));
            assert.equal(audit.status, 200);
            const imports = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/imports`, { headers: { authorization: basic } }));
            assert.equal(imports.status, 200); assert.ok(imports.body.some((row: any) => row.worker_id === 'worker-a' || row.workerId === 'worker-a'));
            const rulePreview = await read(await fetch(`${base}/api/v1/consumers/${id}/rules/import/preview`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ files: [] }) }));
            assert.equal(rulePreview.status, 200);
            const ruleApply = await read(await fetch(`${base}/api/v1/consumers/${id}/rules/import/apply`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ candidates: [] }) }));
            assert.equal(ruleApply.status, 200);
            const getFlowMain = await read(await fetch(`${base}/api/v1/consumers/${id}/flows/flow-main`, { headers: { authorization: basic } }));
            assert.equal(getFlowMain.status, 200); assert.equal(getFlowMain.body.id, 'flow-main');
            const draftFlow = await read(await fetch(`${base}/api/v1/consumers/${id}/flows/flow-draft`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ ...flowBody, id: 'flow-draft' }) }));
            assert.equal(draftFlow.status, 200);
            const deleteDraft = await read(await fetch(`${base}/api/v1/consumers/${id}/flows/flow-draft/draft`, { method: 'DELETE', headers: { authorization: basic } }));
            assert.equal(deleteDraft.status, 200);
            const proposalPreview = await read(await fetch(`${base}/api/v1/consumers/${id}/slp/flow-proposal`, { headers: { authorization: basic } }));
            assert.equal(proposalPreview.status, 200);
            const proposalApply = await read(await fetch(`${base}/api/v1/consumers/${id}/slp/flow-proposal/apply`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.notEqual(proposalApply.status, 500);
            const promote = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/sync/promote/worker-a`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.equal(promote.status, 200);
            const check = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/worker-a/check`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ verb: 'read', path: 'x/probe.txt', evidence: [] }) }));
            assert.equal(check.status, 200); assert.equal(check.body.decision, 'ALLOW', JSON.stringify(check.body));
            const write = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/worker-a/write`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ path: 'x/probe.txt', content: 'ok\n', evidence: [] }) }));
            assert.equal(write.status, 200);
            const handoff = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/worker-a/handoff`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ toWorkerId: 'worker-b', evidence: [], work: { task: 't1' }, outcome: 'PASS' }) }));
            assert.equal(handoff.status, 200);
            const handoffId = handoff.body.handoff?.handoffId ?? handoff.body.handoffId;
            const handoffs = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/worker-b/handoffs`, { headers: { authorization: basic } }));
            assert.equal(handoffs.status, 200);
            if (handoffId) {
                assert.ok(handoffs.body.some((row: any) => (row.handoffId ?? row.handoff_id) === handoffId));
                const accepted = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/worker-b/handoffs/${handoffId}/accept`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
                assert.equal(accepted.status, 200);
            }
            const workerEvents = await read(await fetch(`${base}/api/v1/consumers/${id}/workers/worker-a/events`, { headers: { authorization: basic } }));
            assert.equal(workerEvents.status, 200); assert.ok(Array.isArray(workerEvents.body));
            const missingRule = await read(await fetch(`${base}/api/v1/consumers/${id}/rules/missing-rule`, { method: 'DELETE', headers: { authorization: basic } }));
            assert.notEqual(missingRule.status, 500);
        }
    } finally {
        try { await platform?.close(); } catch {} try { await oracle?.close(); } catch {}
        for (const id of [idO, idP]) { await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined); }
        await pool.onModuleDestroy(); rmSync(rootO, { recursive: true, force: true }); rmSync(rootP, { recursive: true, force: true });
    }
});
