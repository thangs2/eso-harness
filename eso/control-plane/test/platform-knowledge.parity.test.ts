import { test, setDefaultTimeout } from 'bun:test';
setDefaultTimeout(30000);
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

qcTest('Knowledge/artifacts/arch routes parity', async () => {
    const pool = new PgPoolService(); const runner = new PgSqlRunner(pool.getPool()); const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema(); const registry = new RegistryService(store); await registry.initialize();
    const idO = testConsumerId('knw-o'); const idP = testConsumerId('knw-p'); const rootO = mkdtempSync(join(tmpdir(), 'eso-knw-o-')); const rootP = mkdtempSync(join(tmpdir(), 'eso-knw-p-'));
    for (const [id, root] of [[idO, rootO], [idP, rootP]] as const) {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'probe' }));
        mkdirSync(join(root, 'sdlc'), { recursive: true }); writeFileSync(join(root, 'sdlc', '01.md'), '# Probe');
        await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]);
        await registry.createConsumer({ id, name: id, root, actor: { kind: 'operator', label: 'knw@test' } });
        await store.ensureKnowledgeSchema(id);
    }
    const noRoot = testConsumerId('knw-noroot');
    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`; let oracle: any; let platform: any;
    try {
        oracle = await createPlatformServer({ store, auth: new AuthService({ user: 'operator', password: 'secret', token: 't' }), scoped: new PgScopedDb(runner) });
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 't' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const bases = [[`http://127.0.0.1:${oracle.server.address().port}`, idO], [`http://127.0.0.1:${platform.getHttpServer().address().port}`, idP]] as const;
        for (const [base, id] of bases) {
            for (const path of ['knowledge', 'knowledge/flows', 'knowledge/edge-claims', 'knowledge/coverage', 'knowledge/inventory?kinds=spec', 'knowledge/sufficiency?kinds=spec', 'knowledge/docs', 'knowledge/findings', 'knowledge/mapping', 'knowledge/mapping/check', 'reconciliation/gaps']) {
                const response = await read(await fetch(`${base}/api/v1/consumers/${id}/${path}`, { headers: { authorization: basic } }));
                assert.equal(response.status, 200, `${path}: ${response.status} ${response.text.slice(0, 120)}`);
            }
            const artifact = await read(await fetch(`${base}/api/v1/consumers/${id}/artifacts`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ id: `art-${id}`, kind: 'note', title: 'Probe', body: 'hello' }) }));
            assert.equal(artifact.status, 201, JSON.stringify(artifact.body));
            const list = await read(await fetch(`${base}/api/v1/consumers/${id}/artifacts`, { headers: { authorization: basic } }));
            assert.equal(list.status, 200);
            const artId = artifact.body.id;
            const gotArtifact = await read(await fetch(`${base}/api/v1/consumers/${id}/artifacts/${artId}`, { headers: { authorization: basic } }));
            assert.equal(gotArtifact.status, 200, JSON.stringify(gotArtifact.body));
            const promoted = await read(await fetch(`${base}/api/v1/consumers/${id}/artifacts/${artId}/promote`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.equal(promoted.status, 200, JSON.stringify(promoted.body));
            assert.equal(promoted.body.ktState, 'approved');
            const missing = await read(await fetch(`${base}/api/v1/consumers/${id}/artifacts/missing`, { headers: { authorization: basic } }));
            assert.equal(missing.status, 404); assert.equal(missing.body.code, 'NOT_FOUND');
            const archMissing = await read(await fetch(`${base}/api/v1/consumers/not-a-consumer/arch/ask`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ question: 'q' }) }));
            assert.equal(archMissing.status, 404); assert.equal(archMissing.body.code, 'CONSUMER_NOT_FOUND');
            const index = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/index`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
            assert.equal(index.status, 200);
            const docs = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/docs`, { headers: { authorization: basic } }));
            assert.equal(docs.status, 200);
            const docId = docs.body?.[0]?.docId ?? docs.body?.[0]?.doc_id;
            if (docId) { const doc = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/docs/${docId}`, { headers: { authorization: basic } })); assert.equal(doc.status, 200); }
            const retrieve = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/retrieve`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ query: 'hello' }) }));
            assert.equal(retrieve.status, 200);
            const embeddings = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/embeddings`, { headers: { authorization: basic } })); assert.equal(embeddings.status, 200);
            const search = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/search?q=hello&context=%7B%7D`, { headers: { authorization: basic } })); assert.equal(search.status, 200);
            const check = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/check`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' })); assert.equal(check.status, 200);
            const external = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/external-refs`, { headers: { authorization: basic } })); assert.equal(external.status, 200);
            const scopedArch = await read(await fetch(`${base}/api/v1/consumers/${id}/arch/ask`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'monolith', task: 'impact', module: 'src/core.ts' }) })); assert.equal(scopedArch.status, 200, JSON.stringify(scopedArch.body)); assert.ok(scopedArch.body.root);
        }
        const impactO = await read(await fetch(`${bases[0][0]}/api/v1/consumers/${idO}/graph/impact?target=x&kind=file`, { headers: { authorization: basic } }));
        const impactP = await read(await fetch(`${bases[1][0]}/api/v1/consumers/${idP}/graph/impact?target=x&kind=file`, { headers: { authorization: basic } }));
        assert.equal(impactP.status, impactO.status); assert.equal(typeof impactP.body, typeof impactO.body);
        for (const [base] of bases) {
            const legacy = await read(await fetch(`${base}/api/v1/arch/ask`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'monolith', task: 'impact', module: 'src/core.ts' }) }));
            assert.equal(legacy.status, 200);
        }
        await store.insertConsumer({ id: noRoot, name: noRoot, root: '', sdlcRoot: null, schemaName: `c_${noRoot}`, status: 'ready', version: 1, storageMode: 'schema', materializedHash: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
        for (const [base] of bases) { const response = await read(await fetch(`${base}/api/v1/consumers/${noRoot}/arch/ask`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ question: 'q' }) })); assert.equal(response.status, 422); assert.equal(response.body.code, 'ROOT_NOT_FOUND'); }
    } finally {
        try { await platform?.close(); } catch {} try { await oracle?.close(); } catch {}
        for (const id of [idO, idP, noRoot]) { await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined); }
        await pool.onModuleDestroy(); rmSync(rootO, { recursive: true, force: true }); rmSync(rootP, { recursive: true, force: true });
    }
});

qcTest('Knowledge embed/evaluate/reconciliation and graph impact parity', async () => {
    const pool = new PgPoolService(); const runner = new PgSqlRunner(pool.getPool()); const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema(); const registry = new RegistryService(store); await registry.initialize();
    const idO = testConsumerId('knw2-o'); const idP = testConsumerId('knw2-p'); const rootO = mkdtempSync(join(tmpdir(), 'eso-knw2-o-')); const rootP = mkdtempSync(join(tmpdir(), 'eso-knw2-p-'));
    for (const [id, root] of [[idO, rootO], [idP, rootP]] as const) {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'probe' })); mkdirSync(join(root, 'sdlc'), { recursive: true }); writeFileSync(join(root, 'sdlc', '01.md'), '# Probe');
        await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]);
        await registry.createConsumer({ id, name: id, root, actor: { kind: 'operator', label: 'knw2@test' } }); await store.ensureKnowledgeSchema(id);
    }
    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`; let oracle: any; let platform: any;
    try {
        oracle = await createPlatformServer({ store, auth: new AuthService({ user: 'operator', password: 'secret', token: 't' }), scoped: new PgScopedDb(runner) });
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 't' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const bases = [[`http://127.0.0.1:${oracle.server.address().port}`, idO], [`http://127.0.0.1:${platform.getHttpServer().address().port}`, idP]] as const;
        const ignoreResponses: any[] = []; const relockResponses: any[] = [];
        for (const [base, id] of bases) {
            const emptyEmbed = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/embed`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ batchSize: 4 }) }));
            assert.equal(emptyEmbed.status, 200);
            assert.deepEqual(emptyEmbed.body, { model: 'BAAI/bge-m3', embedded: 0, pending: 0, total: 0 });
            const index = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/index`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' })); assert.equal(index.status, 200);
            const evaluate = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/evaluate`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ cases: [] }) })); assert.equal(evaluate.status, 200);
            const scan = await read(await fetch(`${base}/api/v1/consumers/${id}/reconciliation/scan`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' })); assert.equal(scan.status, 200);
            const ignore = await read(await fetch(`${base}/api/v1/consumers/${id}/reconciliation/ignore`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ filePath: 'sdlc/01.md', reason: 'test' }) })); ignoreResponses.push(ignore);
            const relock = await read(await fetch(`${base}/api/v1/consumers/${id}/reconciliation/relock`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ filePath: 'sdlc/01.md' }) })); relockResponses.push(relock);
            const sync = await read(await fetch(`${base}/api/v1/consumers/${id}/reconciliation/sync-index`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' })); assert.equal(sync.status, 200);
        }
        assert.equal(ignoreResponses[1].status, ignoreResponses[0].status); assert.equal(relockResponses[1].status, relockResponses[0].status);
        const impactO = await read(await fetch(`${bases[0][0]}/api/v1/consumers/${idO}/graph/impact?target=x&kind=file`, { headers: { authorization: basic } }));
        const impactP = await read(await fetch(`${bases[1][0]}/api/v1/consumers/${idP}/graph/impact?target=x&kind=file`, { headers: { authorization: basic } }));
        assert.equal(impactP.status, impactO.status);
        const normalize = (body: any) => ({ ...body, consumerId: 'c', project: 'c' });
        assert.deepEqual(normalize(impactP.body), normalize(impactO.body));
    } finally {
        try { await platform?.close(); } catch {} try { await oracle?.close(); } catch {}
        for (const id of [idO, idP]) { await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined); }
        await pool.onModuleDestroy(); rmSync(rootO, { recursive: true, force: true }); rmSync(rootP, { recursive: true, force: true });
    }
});



