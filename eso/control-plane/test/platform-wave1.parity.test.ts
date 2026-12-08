/**
 * Phase 2 — Wave 1 parity on the same Option C database.
 * Covers telemetry, boundaries, mailbox/threads, observations/events (2 SSE), memory/transfer.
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
import { ensureMemorySchema } from '../src/modules/store/postgres.store.js';
import { RegistryService } from '../src/platform/registry/index.js';
import { HostTokenService } from '../src/common/auth/host-token.service.js';
import { PgHostTokenRepository } from '../src/common/infrastructure/persistence/repositories/pg-host-token.repository.js';
import { AuthService } from '../src/common/auth/auth.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { createPlatformControlPlane } from '../src/main.js';
import { discoverRouteInventory, fillPath } from './helpers/parity-matrix.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;
const HOST = 'wave1-host';
const RUNTIME = 'wave1-runtime';

async function readJson(response: Response) {
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    return { status: response.status, body, text, contentType: response.headers.get('content-type') };
}

async function readSse(base: string, path: string, authorization: string) {
    const controller = new AbortController();
    const response = await fetch(base + path, { headers: { authorization }, signal: controller.signal });
    const status = response.status;
    const contentType = response.headers.get('content-type') ?? '';
    let text = '';
    if (status === 200 && response.body) {
        const reader = response.body.getReader();
        const chunk = await reader.read();
        text = new TextDecoder().decode(chunk.value ?? new Uint8Array());
        controller.abort();
        await reader.cancel().catch(() => undefined);
    }
    return { status, contentType, text };
}

qcTest('Wave 1 routes match the Fastify oracle and both SSE streams open', async () => {
    const pool = new PgPoolService();
    const runner = new PgSqlRunner(pool.getPool());
    const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema();
    const registry = new RegistryService(store);
    await registry.initialize();
    const id = testConsumerId('wave1');
    const other = testConsumerId('wave1b');
    const root = mkdtempSync(join(tmpdir(), 'eso-wave1-'));
    for (const consumer of [id, other]) {
        await store.dropSchema(consumer).catch(() => undefined);
        await runner.query('DELETE FROM platform.consumer WHERE id = $1', [consumer]);
        await registry.createConsumer({ id: consumer, name: consumer, root, actor: { kind: 'operator', label: 'wave1@test' } });
        await store.ensureKnowledgeSchema(consumer);
        await ensureMemorySchema(new PgScopedDb(runner), consumer);
    }
    await store.upsertHost({ hostId: HOST, hostType: 'cli', label: HOST });
    await store.upsertHostRuntime({ hostId: HOST, runtimeId: RUNTIME, runtimeKind: 'cli' });
    const hostTokens = new HostTokenService(new PgHostTokenRepository(pool));
    const issued = await hostTokens.issue(HOST, RUNTIME, id);

    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
    let oracle: any;
    let platform: any;
    try {
        oracle = await createPlatformServer({
            store,
            auth: new AuthService({ user: 'operator', password: 'secret', token: 'operator-token' }),
            scoped: new PgScopedDb(runner),
        });
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 'operator-token' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const oracleBase = `http://127.0.0.1:${oracle.server.address().port}`;
        const platformBase = `http://127.0.0.1:${platform.getHttpServer().address().port}`;

        const telemetryBody = { surface: 'surface.observatory.open' };
        const telemetryO = await fetch(oracleBase + '/api/v1/telemetry/ui', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(telemetryBody) });
        const telemetryP = await fetch(platformBase + '/api/v1/telemetry/ui', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(telemetryBody) });
        assert.equal(telemetryO.status, 202);
        assert.equal(telemetryP.status, 202);

        for (const path of [
            '/api/v1/telemetry/summary',
            `/api/v1/consumers/${id}/boundaries`,
            `/api/v1/consumers/${id}/mailbox?runtimeKey=${HOST}:${RUNTIME}`,
            `/api/v1/consumers/${id}/observations?limit=10`,
            `/api/v1/consumers/${id}/events?limit=10`,
            `/api/v1/consumers/${id}/memory/facts?limit=10`,
            `/api/v1/consumers/${id}/memory/read?limit=10`,
            `/api/v1/consumers/${id}/transfers?limit=10`,
            `/api/v1/consumers/${id}/transfers/entries?limit=10`,
        ]) {
            const left = await readJson(await fetch(oracleBase + path, { headers: { authorization: basic } }));
            const right = await readJson(await fetch(platformBase + path, { headers: { authorization: basic } }));
            assert.equal(left.status, right.status, `${path} status parity`);
            if (right.status !== 200) assert.equal(left.body?.code, right.body?.code, `${path} error code parity`);
        }

        const own = await fetch(platformBase + `/api/v1/consumers/${id}/memory/working?limit=10`, {
            headers: { authorization: `Bearer ${issued.token}` },
        });
        assert.equal(own.status, 200, 'host token works through the platform guard');
        const cross = await fetch(platformBase + `/api/v1/consumers/${other}/memory/working?limit=10`, {
            headers: { authorization: `Bearer ${issued.token}` },
        });
        assert.equal(cross.status, 401, 'host token cannot cross consumer scope');
        assert.equal((await readJson(cross)).body.code, 'AUTH_INVALID');

        for (const path of [
            `/api/v1/consumers/${id}/observations/stream`,
            `/api/v1/consumers/${id}/mailbox/stream?runtimeKey=${HOST}:${RUNTIME}`,
        ]) {
            const oracleSse = await readSse(oracleBase, path, basic);
            const platformSse = await readSse(platformBase, path, basic);
            assert.equal(oracleSse.status, 200, `${path} oracle`);
            assert.equal(platformSse.status, 200, `${path} platform`);
            assert.match(platformSse.contentType, /text\/event-stream/);
            assert.match(platformSse.text, /event: /);
        }
    } finally {
        try { await platform?.close(); } catch {}
        try { await oracle?.close(); } catch {}
        try {
            for (const consumer of [id, other]) {
                await store.dropSchema(consumer).catch(() => undefined);
                await runner.query('DELETE FROM platform.consumer WHERE id = $1', [consumer]).catch(() => undefined);
            }
            await pool.onModuleDestroy();
            rmSync(root, { recursive: true, force: true });
        } catch {}
    }
});

qcTest('Wave 1 all registered routes return the same status as the oracle', async () => {
    // This is the anti-drift half of the Wave 1 parity: every route in the five
    // module prefixes is exercised with the same consumer and a minimal body.
    const pool = new PgPoolService();
    const runner = new PgSqlRunner(pool.getPool());
    const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema();
    const registry = new RegistryService(store);
    await registry.initialize();
    const id = testConsumerId('wave1r');
    const root = mkdtempSync(join(tmpdir(), 'eso-wave1r-'));
    await store.dropSchema(id).catch(() => undefined);
    await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]);
    await registry.createConsumer({ id, name: id, root, actor: { kind: 'operator', label: 'wave1r@test' } });
    await store.ensureKnowledgeSchema(id);
    await ensureMemorySchema(new PgScopedDb(runner), id);
    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
    let oracle: any;
    let platform: any;
    try {
        oracle = await createPlatformServer({ store, auth: new AuthService({ user: 'operator', password: 'secret', token: 'operator-token' }), scoped: new PgScopedDb(runner) });
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 'operator-token' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const oracleBase = `http://127.0.0.1:${oracle.server.address().port}`;
        const platformBase = `http://127.0.0.1:${platform.getHttpServer().address().port}`;
        const prefixes = [
            '/api/v1/telemetry',
            '/api/v1/boundaries',
            '/api/v1/consumers/:id/boundaries',
            '/api/v1/consumers/:id/mailbox',
            '/api/v1/consumers/:id/app-threads',
            '/api/v1/consumers/:id/observations',
            '/api/v1/consumers/:id/events',
            '/api/v1/consumers/:id/memory',
            '/api/v1/consumers/:id/transfers',
        ];
        const routes = discoverRouteInventory(oracle).filter((route) =>
            prefixes.some((prefix) => route.path === prefix || route.path.startsWith(prefix + '/'))
            && !route.path.endsWith('/stream'),
        );
        assert.ok(routes.length >= 28, `expected Wave 1 route inventory, got ${routes.length}`);
        for (const route of routes) {
            const path = fillPath(route.path, id);
            const init: RequestInit = { method: route.method, headers: { authorization: basic } };
            if (['POST', 'PUT', 'PATCH'].includes(route.method)) {
                init.headers = { ...init.headers, 'content-type': 'application/json' };
                init.body = '{}';
            }
            const left = await readJson(await fetch(oracleBase + path, init));
            const right = await readJson(await fetch(platformBase + path, init));
            assert.equal(right.status, left.status, `${route.method} ${path}: ${left.status} vs ${right.status}; oracle=${left.text.slice(0, 100)} platform=${right.text.slice(0, 100)}`);
        }
    } finally {
        try { await platform?.close(); } catch {}
        try { await oracle?.close(); } catch {}
        try {
            await store.dropSchema(id).catch(() => undefined);
            await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined);
            await pool.onModuleDestroy();
            rmSync(root, { recursive: true, force: true });
        } catch {}
    }
});
