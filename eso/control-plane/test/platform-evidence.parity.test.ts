import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testConsumerId } from './helpers/pg-test-db.js';
import { randomUUID } from 'node:crypto';
import { PgPoolService } from '../src/common/infrastructure/persistence/pg-pool.service.js';
import { PgSqlRunner } from '../src/common/infrastructure/persistence/pg-sql-runner.js';
import { PgPlatformStore } from '../src/platform/registry/store.js';
import { PgScopedDb } from '../src/common/db/isolation.js';
import { RegistryService } from '../src/platform/registry/index.js';
import { AuthService } from '../src/common/auth/auth.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { createPlatformControlPlane } from '../src/main.js';
import { ensureMemorySchema } from '../src/modules/store/postgres.store.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;
async function read(response: Response) { const text = await response.text(); let body: any = null; try { body = text ? JSON.parse(text) : null; } catch {} return { status: response.status, body, text, headers: response.headers }; }

qcTest('Evidence routes parity', async () => {
    const pool = new PgPoolService(); const runner = new PgSqlRunner(pool.getPool()); const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema(); const registry = new RegistryService(store); await registry.initialize();
    const id = testConsumerId('evidence'); const root = mkdtempSync(join(tmpdir(), 'eso-evidence-'));
    await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]);
    await registry.createConsumer({ id, name: id, root, actor: { kind: 'operator', label: 'evidence@test' } });
    await store.ensureKnowledgeSchema(id); await ensureMemorySchema(new PgScopedDb(runner), id);
    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`; let oracle: any; let platform: any;
    try {
        oracle = await createPlatformServer({ store, auth: new AuthService({ user: 'operator', password: 'secret', token: 't' }), scoped: new PgScopedDb(runner) });
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 't' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const o = `http://127.0.0.1:${oracle.server.address().port}`; const p = `http://127.0.0.1:${platform.getHttpServer().address().port}`;
        const evidence = { id: 'ev-parity', kind: 'note', contentHash: 'a'.repeat(64), sourceHash: 'a'.repeat(64) };
        for (const [index, base] of [o, p].entries()) {
            const ev = { ...evidence, id: `ev-parity-${index}` };
            const create = await read(await fetch(`${base}/api/v1/consumers/${id}/evidence`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify(ev) }));
            assert.equal(create.status, 201);
            const get = await read(await fetch(`${base}/api/v1/consumers/${id}/evidence/${ev.id}`, { headers: { authorization: basic } }));
            assert.equal(get.status, 200);
            const missing = await read(await fetch(`${base}/api/v1/consumers/${id}/evidence/not-there`, { headers: { authorization: basic } }));
            assert.equal(missing.status, 404);

            for (const method of ['PUT', 'DELETE']) {
                const blocked = await read(await fetch(`${base}/api/v1/consumers/${id}/evidence/${ev.id}`, { method, headers: { authorization: basic } }));
                assert.equal(blocked.status, 405);
                assert.deepEqual(blocked.body, { code: 'METHOD_NOT_ALLOWED', message: 'evidence ledger is append-only' });
            }
            const eventId = randomUUID();
            const batch = { schema: 'eso.event.v1', events: [{ event_id: eventId, occurred_at: new Date().toISOString(), kind: 'parity.probe', payload: { ok: true } }] };
            const ingested = await read(await fetch(`${base}/api/v1/consumers/${id}/ingest/events`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify(batch) }));
            assert.equal(ingested.status, 202);
            assert.equal(ingested.body.accepted, 1);
            const duplicate = await read(await fetch(`${base}/api/v1/consumers/${id}/ingest/events`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify(batch) }));
            assert.equal(duplicate.status, 202);
            assert.equal(duplicate.body.duplicate, 1);
            const unknown = await read(await fetch(`${base}/api/v1/consumers/${id}/ingest/events`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ schema: 'nope', events: [{ event_id: randomUUID(), occurred_at: new Date().toISOString(), kind: 'x' }] }) }));
            assert.equal(unknown.status, 400);
            assert.equal(unknown.body.code, 'UNKNOWN_SCHEMA');
            const records = await read(await fetch(`${base}/api/v1/consumers/${id}/ingest/events`, { headers: { authorization: basic } }));
            assert.equal(records.status, 200);
            assert.ok(Array.isArray(records.body) && records.body.some((row: any) => row.eventId === eventId));

            const score = await read(await fetch(`${base}/api/v1/consumers/${id}/evidence-score`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ verdict: { basis: 'verified' }, provenance: { covered: 1, total: 1 } }) }));
            assert.equal(score.status, 200);
        }
    } finally {
        try { await platform?.close(); } catch {} try { await oracle?.close(); } catch {}
        await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined);
        await pool.onModuleDestroy(); rmSync(root, { recursive: true, force: true });
    }
});
