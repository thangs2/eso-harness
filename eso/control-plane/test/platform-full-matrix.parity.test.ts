import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PgPoolService } from '../src/common/infrastructure/persistence/pg-pool.service.js';
import { PgSqlRunner } from '../src/common/infrastructure/persistence/pg-sql-runner.js';
import { PgPlatformStore } from '../src/platform/registry/store.js';
import { PgScopedDb } from '../src/common/db/isolation.js';
import { AuthService } from '../src/common/auth/auth.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { createPlatformControlPlane } from '../src/main.js';
import { discoverRouteInventory, matrixKey } from './helpers/parity-matrix.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;

qcTest('PlatformAppModule route inventory matches server.ts 100%', async () => {
    const pool = new PgPoolService(); const runner = new PgSqlRunner(pool.getPool()); const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema();
    let oracle: any; let platform: any;
    try {
        oracle = await createPlatformServer({ store, auth: new AuthService({ user: 'operator', password: 'secret', token: 't' }), scoped: new PgScopedDb(runner) });
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 't' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const oracleRoutes = discoverRouteInventory(oracle);
        const platformRoutes = discoverRouteInventory(platform.getHttpAdapter().getInstance());
        const oracleSet = new Set(oracleRoutes.map(matrixKey));
        const platformSet = new Set(platformRoutes.map(matrixKey));
        assert.deepEqual([...oracleSet].filter((key) => !platformSet.has(key)), [], 'routes missing on platform');
        const additive = new Set(['GET /health/live', 'GET /health/ready']);
        assert.deepEqual([...platformSet].filter((key) => !oracleSet.has(key) && !additive.has(key)), [], 'unexpected routes extra on platform');
        assert.equal(oracleRoutes.length, 176);
        assert.equal(platformRoutes.length, oracleRoutes.length + 2);
    } finally {
        try { await platform?.close(); } catch {} try { await oracle?.close(); } catch {}
        await pool.onModuleDestroy();
    }
});
