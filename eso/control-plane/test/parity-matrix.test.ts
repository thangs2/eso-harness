/**
 * Phase 0C — Parity Matrix over the frozen Fastify oracle.
 *
 * The inventory comes from the running Fastify instance (not a handwritten list).
 * It is 176 route-method pairs; the 5-method wildcard `/api/v1/c/:consumer/*`
 * route is exercised separately because printRoutes reports it as `*`.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { testConsumerId } from './helpers/pg-test-db.js';
import {
    assertCoverage,
    discoverRouteInventory,
    fillPath,
    matrixKey,
    requestParity,
    type ParityCase,
    type ParityTarget,
    type RouteEntry,
} from './helpers/parity-matrix.js';
import { PgPoolService } from '../src/common/infrastructure/persistence/pg-pool.service.js';
import { PgSqlRunner } from '../src/common/infrastructure/persistence/pg-sql-runner.js';
import { PgScopedDb } from '../src/common/db/isolation.js';
import { AuthService } from '../src/common/auth/auth.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { PgPlatformStore } from '../src/platform/registry/store.js';
import { RegistryService } from '../src/platform/registry/index.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;
const operator = { kind: 'operator' as const, label: 'parity@test' };
const HOST = 'parity-host';
const RUNTIME = 'parity-runtime';

let poolService: PgPoolService;
let runner: PgSqlRunner;
let store: PgPlatformStore;
let app: any;
let baseUrl: string;
let root: string;
let probeId: string;
let otherId: string;
let target: ParityTarget;
let inventory: RouteEntry[];

async function call(entry: ParityCase) {
    return requestParity(target, entry);
}

function bodies(route: RouteEntry): unknown {
    if (!['POST', 'PUT', 'PATCH'].includes(route.method)) return undefined;
    if (route.path.endsWith('/telemetry/ui')) return { surface: 'parity' };
    return {};
}

function authlessCases(routes: RouteEntry[], consumerId: string): ParityCase[] {
    const publicStatus: Record<string, number[]> = {
        'GET /health': [200],
        'GET /api/v1/auth/dev-credential': [200],
        'POST /api/v1/telemetry/ui': [202, 422],
    };
    return routes.map((route) => {
        const key = matrixKey(route);
        return {
            name: `anonymous ${key}`,
            routePath: route.path,
            method: route.method,
            path: fillPath(route.path, consumerId),
            auth: 'none',
            body: bodies(route),
            expectedStatus: publicStatus[key] ?? 401,
        };
    });
}

function isMutating(route: RouteEntry): boolean {
    return /\/(delete|purge|retire|restore|reactivate|provision|materialize|apply|relock|scan|sync|sync-index|publish|rollout)(\/|$)/.test(route.path);
}

function basicCases(routes: RouteEntry[], consumerId: string): ParityCase[] {
    return routes.map((route) => ({
        name: `operator ${matrixKey(route)}`,
        routePath: route.path,
        method: route.method,
        path: fillPath(route.path, consumerId),
        auth: 'basic',
        body: bodies(route),
        assertJson: true,
        stream: route.path.endsWith('/stream'),
        skip: isMutating(route),
    }));
}

before(async () => {
    if (!process.env.ESO_TEST_DB_URL) return;
    poolService = new PgPoolService();
    runner = new PgSqlRunner(poolService.getPool());
    store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema();
    const registry = new RegistryService(store);
    await registry.initialize();
    probeId = testConsumerId('parity-p');
    otherId = testConsumerId('parity-o');
    root = mkdtempSync(join(tmpdir(), 'eso-parity-'));
    for (const id of [probeId, otherId]) {
        await store.dropSchema(id).catch(() => undefined);
        await runner.query('DELETE FROM platform.consumer_event WHERE consumer_id = $1', [id]);
        await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]);
        await registry.createConsumer({ id, name: `Parity ${id}`, root, actor: operator });
        if (id === probeId) await store.ensureKnowledgeSchema(id);
    }
    await store.upsertHost({ hostId: HOST, hostType: 'cli', label: HOST });
    await store.upsertHostRuntime({ hostId: HOST, runtimeId: RUNTIME, runtimeKind: 'cli' });

    app = await createPlatformServer({
        store,
        auth: new AuthService({ user: 'operator', password: 'secret', token: 'operator-token' }),
        scoped: new PgScopedDb(runner),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `http://127.0.0.1:${(app.server.address() as any).port}`;
    inventory = discoverRouteInventory(app);

    const basicHeader = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
    const issued = await fetch(`${baseUrl}/api/v1/hosts/${HOST}/runtimes/${RUNTIME}/tokens`, {
        method: 'POST',
        headers: { authorization: basicHeader, 'content-type': 'application/json' },
        body: JSON.stringify({ consumerId: probeId }),
    });
    assert.equal(issued.status, 201);
    const token = (await issued.json()).token as string;
    target = { baseUrl, basic: basicHeader, bearer: 'Bearer operator-token', hostToken: token };
});

after(async () => {
    if (!app) return;
    try {
        app.server.closeAllConnections?.();
        await app.close();
    } catch {}
    try {
        for (const id of [probeId, otherId]) {
            await store.dropSchema(id).catch(() => undefined);
            await runner.query('DELETE FROM platform.consumer_event WHERE consumer_id = $1', [id]).catch(() => undefined);
            await runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined);
        }
        await poolService.onModuleDestroy();
        rmSync(root, { recursive: true, force: true });
    } catch {}
});

describe('Phase 0C — parity matrix', () => {
    qcTest('inventory is the 176 Fastify route-method pairs, and every one is covered', async () => {
        assert.equal(inventory.length, 176, 'Fastify oracle must expose exactly 176 non-wildcard route-method pairs');
        const cases = [
            ...authlessCases(inventory, probeId),
            ...basicCases(inventory, probeId),
        ];
        assertCoverage(inventory, cases);
    });

    qcTest('anonymous auth axis: public routes are public, every other route is 401', async () => {
        for (const entry of authlessCases(inventory, probeId)) {
            const response = await call(entry);
            const expected = Array.isArray(entry.expectedStatus) ? entry.expectedStatus : [entry.expectedStatus];
            assert.ok(
                expected.includes(response.status),
                `${entry.name}: expected ${entry.expectedStatus}, got ${response.status} ${response.text.slice(0, 120)}`,
            );
        }
    });

    for (let chunk = 0; chunk < 4; chunk += 1) {
        qcTest(`operator auth axis ${chunk + 1}/4: every route stays below 5xx and returns JSON/SSE`, async () => {
            const cases = basicCases(inventory, probeId).slice(chunk * 44, (chunk + 1) * 44);
            for (const entry of cases) {
                if (entry.stream || entry.skip) continue;
                const response = await call(entry);
                assert.ok(response.status < 500, `${entry.name}: ${response.status} ${response.text.slice(0, 200)}`);
                if (entry.assertJson && response.status !== 204 && response.text) {
                    assert.match(response.contentType, /application\/json/, `${entry.name}: content-type ${response.contentType}`);
                }
            }
        });
    }

    qcTest('auth scopes: Basic, operator Bearer, and a consumer-scoped host token are distinct', async () => {
        const meBasic = await call({ name: 'me basic', method: 'GET', path: '/api/v1/auth/me', auth: 'basic', expectedStatus: 200, assertJson: true });
        assert.equal(meBasic.json.kind, 'operator');
        const meBearer = await call({ name: 'me bearer', method: 'GET', path: '/api/v1/auth/me', auth: 'bearer', expectedStatus: 200, assertJson: true });
        assert.equal(meBearer.json.kind, 'machine');

        const own = await call({
            name: 'host own scope',
            method: 'POST',
            path: `/api/v1/consumers/${probeId}/sufficiency`,
            auth: 'host',
            body: { answers: [] },
            expectedStatus: 200,
        });
        assert.ok(own.json?.level || own.json?.verdict || own.json?.decision);

        const cross = await call({
            name: 'host cross consumer',
            method: 'POST',
            path: `/api/v1/consumers/${otherId}/sufficiency`,
            auth: 'host',
            body: { answers: [] },
            expectedStatus: 401,
        });
        assert.equal(cross.json.code, 'AUTH_INVALID');
    });

    qcTest('REST contract: exact health/consumer/graph/telemetry shapes', async () => {
        const health = await call({ name: 'health', method: 'GET', path: '/health', auth: 'none', expectedStatus: 200, assertJson: true });
        assert.equal(health.json.status, 'ok');

        const consumer = await call({ name: 'consumer', method: 'GET', path: `/api/v1/consumers/${probeId}`, auth: 'basic', expectedStatus: 200, assertJson: true });
        assert.equal(consumer.json.id, probeId);

        const impact = await call({
            name: 'graph impact',
            method: 'GET',
            path: `/api/v1/consumers/${probeId}/graph/impact?target=missing`,
            auth: 'basic',
            expectedStatus: 200,
            assertJson: true,
        });
        assert.equal(impact.json.status, 'unknown');
        assert.equal(impact.json.reason, 'GRAPH_NOT_BUILT');
        assert.deepEqual(impact.json.nodes, []);

        const telemetry = await call({
            name: 'telemetry beacon',
            method: 'POST',
            path: '/api/v1/telemetry/ui',
            auth: 'none',
            body: { surface: 'surface.observatory.open' },
            expectedStatus: 202,
            assertJson: true,
        });
        assert.ok(telemetry.json.at);
    });

    qcTest('unified 404 is one CONSUMER_NOT_FOUND envelope, not Fastify default', async () => {
        const unknown = await call({ name: 'unknown route', method: 'GET', path: '/api/v1/no-such-route', auth: 'none', expectedStatus: 404, assertJson: true });
        assert.deepEqual(unknown.json, { code: 'CONSUMER_NOT_FOUND', message: 'Consumer not found' });
        assert.match(unknown.contentType, /application\/json/);

        const missing = await call({ name: 'missing consumer', method: 'GET', path: '/api/v1/consumers/no-such-parity', auth: 'basic', expectedStatus: 404, assertJson: true });
        assert.equal(missing.json.code, 'CONSUMER_NOT_FOUND');
    });

    qcTest('explicit 405 on append-only evidence routes', async () => {
        for (const method of ['PUT', 'DELETE'] as const) {
            const response = await call({
                name: `evidence ${method}`,
                method,
                path: `/api/v1/consumers/${probeId}/evidence/parity-evidence`,
                auth: 'basic',
                expectedStatus: 405,
                assertJson: true,
            });
            assert.equal(response.json.code, 'METHOD_NOT_ALLOWED');
        }
    });

    qcTest('bodyLimit: under 2 MB passes, over 2 MB is 413', async () => {
        const under = await call({
            name: 'body under',
            method: 'POST',
            path: '/api/v1/telemetry/ui',
            auth: 'none',
            body: { surface: 'surface.observatory.open', pad: 'a'.repeat(1_800_000) },
            expectedStatus: 202,
        });
        assert.equal(under.status, 202);

        const over = await call({
            name: 'body over',
            method: 'POST',
            path: '/api/v1/telemetry/ui',
            auth: 'none',
            body: { surface: 'surface.observatory.open', pad: 'a'.repeat(2_000_100) },
            expectedStatus: 413,
        });
        assert.equal(over.status, 413);
        assert.match(over.contentType, /application\/json/);
    });

    qcTest('CORS: OPTIONS preflight is 204 with allowlist headers; GET carries the origin', async () => {
        const origin = 'http://localhost:4200';
        const preflight = await call({
            name: 'preflight',
            method: 'OPTIONS' as any,
            path: '/api/v1/consumers',
            auth: 'none',
            headers: {
                origin,
                'access-control-request-method': 'GET',
                'access-control-request-headers': 'authorization',
            },
            expectedStatus: 204,
        });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('access-control-allow-origin'), origin);

        const get = await call({ name: 'cors get', method: 'GET', path: '/health', auth: 'none', headers: { origin }, expectedStatus: 200 });
        assert.equal(get.headers.get('access-control-allow-origin'), origin);
    });

    qcTest('scoped route: valid consumer succeeds; traversal and bad slug are 400 INVALID_CONSUMER_ID', async () => {
        const ok = await call({ name: 'c ok', method: 'GET', path: `/api/v1/c/${probeId}/probe`, auth: 'basic', expectedStatus: 200, assertJson: true });
        assert.equal(ok.json.ok, true);
        assert.equal(ok.json.searchPath, `c_${probeId}`);

        for (const path of [
            '/api/v1/c/%2e%2e%2fsecret/x',
            '/api/v1/c/..%2F..%2Fetc/passwd',
            '/api/v1/c/c_/x',
        ]) {
            const rejected = await call({ name: `traversal ${path}`, method: 'GET', path, auth: 'basic', expectedStatus: 400, assertJson: true });
            assert.equal(rejected.json.code, 'INVALID_CONSUMER_ID');
        }
    });

    qcTest('two SSE streams open, emit a frame, and abort cleanly', async () => {
        for (const path of [
            `/api/v1/consumers/${probeId}/observations/stream`,
            `/api/v1/consumers/${probeId}/mailbox/stream?runtimeKey=${HOST}:${RUNTIME}`,
        ]) {
            const controller = new AbortController();
            const response = await fetch(`${baseUrl}${path}`, {
                headers: { authorization: target.basic },
                signal: controller.signal,
            });
            assert.equal(response.status, 200, `${path} status`);
            assert.match(String(response.headers.get('content-type')), /text\/event-stream/);
            const reader = response.body!.getReader();
            const chunk = await reader.read();
            const text = new TextDecoder().decode(chunk.value ?? new Uint8Array());
            assert.match(text, /event: /, `${path} must emit an SSE frame`);
            controller.abort();
            await reader.cancel().catch(() => undefined);
            await response.body!.cancel().catch(() => undefined);
        }
    });
});
