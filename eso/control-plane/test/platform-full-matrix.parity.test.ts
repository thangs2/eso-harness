import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PgPoolService } from '../src/common/infrastructure/persistence/pg-pool.service.js';
import { PgSqlRunner } from '../src/common/infrastructure/persistence/pg-sql-runner.js';
import { PgPlatformStore } from '../src/platform/registry/store.js';
import { createPlatformControlPlane } from '../src/main.js';
import { discoverRouteInventory, matrixKey } from './helpers/parity-matrix.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;

qcTest('PlatformAppModule route inventory is 178 routes (176 + 2 health)', async () => {
    const pool = new PgPoolService(); const runner = new PgSqlRunner(pool.getPool()); const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema();
    let platform: any;
    try {
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 't' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const routes = discoverRouteInventory(platform.getHttpAdapter().getInstance());
        const keys = new Set(routes.map(matrixKey));
        assert.equal(routes.length, 178);
        for (const key of ['GET /health', 'GET /health/live', 'GET /health/ready', 'GET /api/v1/auth/me', 'GET /api/v1/consumers', 'POST /api/v1/telemetry/ui']) assert.ok(keys.has(key), `missing ${key}`);
        assert.ok([...keys].filter((key) => key.includes('/stream')).length >= 1);
        for (const legacy of ['GET /config', 'POST /config/preview', 'GET /work-overview']) assert.equal(keys.has(legacy), false, `legacy route ${legacy} must be gone`);
    } finally {
        try { await platform?.close(); } catch {}
        await pool.onModuleDestroy();
    }
});
