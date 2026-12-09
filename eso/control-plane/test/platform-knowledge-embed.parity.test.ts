import { afterAll, beforeAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testConsumerId } from './helpers/pg-test-db.js';
import { PgPoolService } from '../src/common/infrastructure/persistence/pg-pool.service.js';
import { PgSqlRunner } from '../src/common/infrastructure/persistence/pg-sql-runner.js';
import { PgPlatformStore } from '../src/platform/registry/store.js';
import { RegistryService } from '../src/platform/registry/index.js';
import { createPlatformControlPlane } from '../src/main.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;
async function read(response: Response) { const text = await response.text(); let body: any = null; try { body = text ? JSON.parse(text) : null; } catch {} return { status: response.status, body, text }; }

let pool: PgPoolService; let runner: PgSqlRunner; let store: PgPlatformStore; let platform: any; let id: string; let root: string; const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`;

beforeAll(async () => {
    if (!process.env.ESO_TEST_DB_URL) return;
    pool = new PgPoolService(); runner = new PgSqlRunner(pool.getPool()); store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema(); const registry = new RegistryService(store); await registry.initialize();
    id = testConsumerId('knw-embed'); root = mkdtempSync(join(tmpdir(), 'eso-knw-embed-'));
    mkdirSync(join(root, 'sdlc'), { recursive: true }); writeFileSync(join(root, 'sdlc', '01.md'), '# Probe');
    await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]);
    await registry.createConsumer({ id, name: id, root, actor: { kind: 'operator', label: 'embed@test' } }); await store.ensureKnowledgeSchema(id);
    platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 't' } });
    await platform.listen({ port: 0, host: '127.0.0.1' });
}, 15000);

afterAll(async () => {
    try { await platform?.close(); } catch {}
    if (store && runner) { await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined); }
    await pool?.onModuleDestroy(); if (root) rmSync(root, { recursive: true, force: true });
}, 15000);

qcTest('Knowledge live ONNX embed via HTTP (<5s)', async () => {
    const base = `http://127.0.0.1:${(platform.getHttpServer().address() as any).port}`;
    const index = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/index`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
    assert.equal(index.status, 200);
    const embed = await read(await fetch(`${base}/api/v1/consumers/${id}/knowledge/embed`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ batchSize: 1 }) }));
    assert.equal(embed.status, 200, JSON.stringify(embed.body));
    assert.equal(embed.body.model, 'BAAI/bge-m3');
    assert.ok(embed.body.embedded >= 1);
    assert.equal(embed.body.pending, 0);
});
