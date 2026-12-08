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
import { ensureMemorySchema } from '../src/modules/store/postgres.store.js';
import { HostTokenService } from '../src/common/auth/host-token.service.js';
import { PgHostTokenRepository } from '../src/common/infrastructure/persistence/repositories/pg-host-token.repository.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;
async function read(response: Response) { const text = await response.text(); let body: any = null; try { body = text ? JSON.parse(text) : null; } catch {} return { status: response.status, body, text }; }

qcTest('Verdict/observatory routes parity', async () => {
    const pool = new PgPoolService(); const runner = new PgSqlRunner(pool.getPool()); const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema(); const registry = new RegistryService(store); await registry.initialize();
    const id = testConsumerId('verdict'); const other = testConsumerId('verdict-other'); const root = mkdtempSync(join(tmpdir(), 'eso-verdict-'));
    await store.dropSchema(id).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]);
    await registry.createConsumer({ id, name: id, root, actor: { kind: 'operator', label: 'verdict@test' } });
    for (const consumer of [id, other]) { await store.dropSchema(consumer).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [consumer]); await registry.createConsumer({ id: consumer, name: consumer, root, actor: { kind: 'operator', label: 'verdict@test' } }); await store.ensureKnowledgeSchema(consumer); await ensureMemorySchema(new PgScopedDb(runner), consumer); }
    await store.upsertHost({ hostId: 'vh', hostType: 'cli', label: 'vh' }); await store.upsertHostRuntime({ hostId: 'vh', runtimeId: 'vr', runtimeKind: 'cli' });
    const hostTokens = new HostTokenService(new PgHostTokenRepository(pool)); const issued = await hostTokens.issue('vh', 'vr', id);
    const hostAuth = `Bearer ${issued.token}`;
    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`; let oracle: any; let platform: any;
    try {
        oracle = await createPlatformServer({ store, auth: new AuthService({ user: 'operator', password: 'secret', token: 't' }), scoped: new PgScopedDb(runner) });
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 't' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const o = `http://127.0.0.1:${oracle.server.address().port}`; const p = `http://127.0.0.1:${platform.getHttpServer().address().port}`;
        const paths = ['/requests', '/prompts', '/observatory/team', '/observatory/jev-band-summary'];
        for (const path of paths) {
            const left = await read(await fetch(`${o}/api/v1/consumers/${id}${path}`, { headers: { authorization: basic } }));
            const right = await read(await fetch(`${p}/api/v1/consumers/${id}${path}`, { headers: { authorization: basic } }));
            assert.equal(right.status, left.status, `${path}: ${left.status} vs ${right.status}`);
        }
        const traceId = 'trace-parity';
        await store.insertObservation(id, { observationId: 'obs-prompt', traceId, hostId: 'h', runtimeKey: 'h:r', workerId: 'worker-lead', event: 'prompt.submitted', outcome: null, evidence: { userQuery: 'parity query' }, at: new Date().toISOString(), idempotencyKey: 'obs-prompt' });
        for (const base of [o, p]) {
            const detail = await read(await fetch(`${base}/api/v1/consumers/${id}/requests/${traceId}`, { headers: { authorization: basic } }));
            assert.equal(detail.status, 200);
            assert.equal(detail.body.traceId ?? detail.body.request?.traceId, traceId);
            const verdictResponse = await read(await fetch(`${base}/api/v1/consumers/${id}/requests/${traceId}/verdict`, { headers: { authorization: basic } }));
            assert.equal(verdictResponse.status, 200);
            assert.equal(verdictResponse.body.traceId, traceId);
            const receiptResponse = await read(await fetch(`${base}/api/v1/consumers/${id}/requests/${traceId}/receipt`, { headers: { authorization: basic } }));
            assert.equal(receiptResponse.status, 200);
            const verified = await read(await fetch(`${base}/api/v1/consumers/${id}/receipts/${receiptResponse.body.receiptId}/verify`, { headers: { authorization: basic } }));
            assert.equal(verified.status, 200);
            assert.equal(verified.body.ok, true);
        }

        for (const [path, body] of [
            ['/jev/decide', { confidence: 0.5, consent: true }],
            ['/parity', {}],
            ['/sufficiency', { confidence: 0.5 }],
            ['/scope/check', { allowedFiles: [], target: 'x' }],
        ] as const) {
            const init = { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify(body) } as RequestInit;
            const left = await read(await fetch(`${o}/api/v1/consumers/${id}${path}`, init));
            const right = await read(await fetch(`${p}/api/v1/consumers/${id}${path}`, init));
            assert.equal(right.status, left.status, `${path}: ${left.status} vs ${right.status}`);
        }
        for (const base of [o, p]) {
            const own = await read(await fetch(`${base}/api/v1/consumers/${id}/sufficiency`, { method: 'POST', headers: { authorization: hostAuth, 'content-type': 'application/json' }, body: JSON.stringify({ confidence: 0.5 }) }));
            assert.equal(own.status, 200);
            const cross = await read(await fetch(`${base}/api/v1/consumers/${other}/sufficiency`, { method: 'POST', headers: { authorization: hostAuth, 'content-type': 'application/json' }, body: JSON.stringify({ confidence: 0.5 }) }));
            assert.equal(cross.status, 401);
            assert.equal(cross.body.code, 'AUTH_INVALID');
        }
    } finally {
        try { await platform?.close(); } catch {} try { await oracle?.close(); } catch {}
        for (const consumer of [id, other]) { await store.dropSchema(consumer).catch(() => undefined); await runner.query('DELETE FROM platform.consumer WHERE id = $1', [consumer]).catch(() => undefined); }
        await pool.onModuleDestroy(); rmSync(root, { recursive: true, force: true });
    }
});
