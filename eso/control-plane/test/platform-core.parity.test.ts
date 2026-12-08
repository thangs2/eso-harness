/**
 * Phase 1 — 1:1 core-route parity: server.ts oracle vs PlatformAppModule.
 * Covers /health, /api/v1/auth/*, /api/v1/fs/*, unified 404, CORS, traversal, bodyLimit.
 */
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
import { AuthService } from '../src/common/auth/auth.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { createPlatformControlPlane } from '../src/main.js';
import { RegistryService } from '../src/platform/registry/index.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;

async function request(base: string, path: string, init: RequestInit = {}) {
    const response = await fetch(base + path, init);
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    return { status: response.status, headers: response.headers, text, body };
}

qcTest('Phase 1 core routes match the frozen Fastify oracle', async () => {
    const pool = new PgPoolService();
    const runner = new PgSqlRunner(pool.getPool());
    const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema();
    const registry = new RegistryService(store);
    await registry.initialize();
    const consumer = testConsumerId('core1');
    const root = mkdtempSync(join(tmpdir(), 'eso-core1-'));
    await store.dropSchema(consumer).catch(() => undefined);
    await runner.query('DELETE FROM platform.consumer WHERE id = $1', [consumer]);
    await registry.createConsumer({ id: consumer, name: consumer, root, actor: { kind: 'operator', label: 'core@test' } });

    const auth = new AuthService({ user: 'operator', password: 'secret', token: 'operator-token' });
    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
    let oracle: any;
    let platform: any;
    try {
        oracle = await createPlatformServer({ store, auth, scoped: new PgScopedDb(runner) });
        oracle.post('/__parity_body_limit', async () => ({ ok: true }));
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 'operator-token' } });
        platform.getHttpAdapter().getInstance().post('/__parity_body_limit', async () => ({ ok: true }));
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const oracleBase = `http://127.0.0.1:${oracle.server.address().port}`;
        const platformBase = `http://127.0.0.1:${platform.getHttpServer().address().port}`;

        const healthO = await request(oracleBase, '/health');
        const healthP = await request(platformBase, '/health');
        assert.equal(healthO.status, 200);
        assert.equal(healthP.status, 200);
        assert.equal(healthP.body.status, 'ok');
        assert.equal(healthP.body.service, 'eso-control-plane');
        assert.equal(typeof healthP.body.timestamp, 'string');

        for (const [label, path, headers, status] of [
            ['me basic', '/api/v1/auth/me', { authorization: basic }, 200],
            ['me bearer', '/api/v1/auth/me', { authorization: 'Bearer operator-token' }, 200],
            ['me missing', '/api/v1/auth/me', {}, 401],
            ['dev credential', '/api/v1/auth/dev-credential', {}, 200],
            ['fs list', '/api/v1/fs/list', { authorization: basic }, 200],
            ['fs resolve', '/api/v1/fs/resolve-directory?name=Workspaces', { authorization: basic }, 200],
            ['unknown', '/api/v1/no-such-core-route', {}, 404],
        ] as const) {
            const left = await request(oracleBase, path, { method: 'GET', headers });
            const right = await request(platformBase, path, { method: 'GET', headers });
            assert.equal(left.status, status, `${label}: oracle status`);
            assert.equal(right.status, status, `${label}: platform status`);
        }

        const meP = await request(platformBase, '/api/v1/auth/me', { headers: { authorization: basic } });
        assert.deepEqual(meP.body, { kind: 'operator', configured: true });
        const devP = await request(platformBase, '/api/v1/auth/dev-credential');
        assert.deepEqual(devP.body, { user: 'operator', password: 'secret' });

        const notFoundO = await request(oracleBase, '/api/v1/no-such-core-route');
        const notFoundP = await request(platformBase, '/api/v1/no-such-core-route');
        assert.deepEqual(notFoundO.body, { code: 'CONSUMER_NOT_FOUND', message: 'Consumer not found' });
        assert.deepEqual(notFoundP.body, { code: 'CONSUMER_NOT_FOUND', message: 'Consumer not found' });

        const preflight = {
            method: 'OPTIONS',
            headers: {
                origin: 'http://localhost:4200',
                'access-control-request-method': 'GET',
            },
        } as const;
        const preflightO = await request(oracleBase, '/api/v1/fs/list', preflight);
        const preflightP = await request(platformBase, '/api/v1/fs/list', preflight);
        assert.equal(preflightO.status, 204);
        assert.equal(preflightP.status, 204);
        assert.equal(preflightP.headers.get('access-control-allow-origin'), 'http://localhost:4200');

        const traversal = '/api/v1/c/%2e%2e%2fsecret/x';
        const origin = 'http://localhost:4200';
        const traversalO = await request(oracleBase, traversal, { headers: { authorization: basic, origin } });
        const traversalP = await request(platformBase, traversal, { headers: { authorization: basic, origin } });
        assert.equal(traversalO.status, 400);
        assert.equal(traversalP.status, 400);
        assert.equal(traversalP.body.code, 'INVALID_CONSUMER_ID');
        assert.equal(traversalP.headers.get('access-control-allow-origin'), origin);

        const over = JSON.stringify({ pad: 'a'.repeat(2_000_100) });
        const bodyO = await request(oracleBase, '/__parity_body_limit', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: over,
        });
        const bodyP = await request(platformBase, '/__parity_body_limit', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: over,
        });
        assert.equal(bodyO.status, 413);
        assert.equal(bodyP.status, 413);
    } finally {
        try { await platform?.close(); } catch {}
        try { await oracle?.close(); } catch {}
        try {
            await store.dropSchema(consumer).catch(() => undefined);
            await runner.query('DELETE FROM platform.consumer WHERE id = $1', [consumer]).catch(() => undefined);
            await pool.onModuleDestroy();
            rmSync(root, { recursive: true, force: true });
        } catch {}
    }
});
