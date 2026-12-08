/**
 * Phase 0A-1 — pg transaction boundary.
 *
 * These are DB-backed node:test cases; they skip when ESO_TEST_DB_URL is absent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { testConsumerId } from './helpers/pg-test-db.js';
import { PgPoolService } from '../src/common/infrastructure/persistence/pg-pool.service.js';
import { PgSqlRunner } from '../src/common/infrastructure/persistence/pg-sql-runner.js';
import { PgUnitOfWorkService } from '../src/common/infrastructure/persistence/pg-unit-of-work.service.js';
import { PgPlatformStore } from '../src/platform/registry/store.js';
import { RegistryService } from '../src/platform/registry/index.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;
const actor = { kind: 'operator' as const, label: 'uow@test' };

async function setup() {
    const poolService = new PgPoolService();
    const runner = new PgSqlRunner(poolService.getPool());
    const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema();
    const registry = new RegistryService(store);
    await registry.initialize();
    const root = mkdtempSync(join(tmpdir(), 'eso-uow-'));
    const ids = [testConsumerId('uow-a'), testConsumerId('uow-b')];
    for (const id of ids) {
        await registry.createConsumer({ id, name: `UOW ${id}`, root, actor });
    }
    return { poolService, runner, store, ids, root };
}

async function cleanup(fixture: Awaited<ReturnType<typeof setup>>) {
    try {
        for (const id of fixture.ids) {
            await fixture.store.dropSchema(id).catch(() => undefined);
            await fixture.runner.query('DELETE FROM platform.consumer_event WHERE consumer_id = $1', [id]).catch(() => undefined);
            await fixture.runner.query('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined);
        }
    } finally {
        rmSync(fixture.root, { recursive: true, force: true });
        await fixture.poolService.onModuleDestroy();
    }
}

qcTest('PgUnitOfWorkService — concurrent consumers never leak search_path', async () => {
    const fixture = await setup();
    try {
        const uow = new PgUnitOfWorkService(fixture.poolService);
        const [left, right] = await Promise.all(fixture.ids.map((id) =>
            uow.withConsumer(id, async (tx) => {
                const rows = await tx.query<{ schema: string }>('SELECT current_schema() AS schema');
                return rows[0].schema;
            }),
        ));
        assert.equal(left, `c_${fixture.ids[0]}`);
        assert.equal(right, `c_${fixture.ids[1]}`);
    } finally {
        await cleanup(fixture);
    }
});

qcTest('PgUnitOfWorkService — nested withConsumer throws NESTED_CONSUMER_TRANSACTION', async () => {
    const fixture = await setup();
    try {
        const uow = new PgUnitOfWorkService(fixture.poolService);
        await assert.rejects(
            () => uow.withConsumer(fixture.ids[0], async () =>
                uow.withConsumer(fixture.ids[1], async () => undefined),
            ),
            /NESTED_CONSUMER_TRANSACTION/,
        );
    } finally {
        await cleanup(fixture);
    }
});

qcTest('PgUnitOfWorkService — multi-write rollback leaves no probe table', async () => {
    const fixture = await setup();
    try {
        const uow = new PgUnitOfWorkService(fixture.poolService);
        await assert.rejects(
            () => uow.withConsumer(fixture.ids[0], async (tx) => {
                await tx.query('CREATE TABLE IF NOT EXISTS tx_probe (v integer)');
                await tx.query('INSERT INTO tx_probe (v) VALUES (1)');
                throw new Error('rollback-probe');
            }),
            /rollback-probe/,
        );
        const rows = await uow.withConsumer(fixture.ids[0], async (tx) =>
            tx.query<{ present: string | null }>("SELECT to_regclass('tx_probe') AS present"),
        );
        assert.equal(rows[0].present, null);
    } finally {
        await cleanup(fixture);
    }
});

qcTest('PgSqlRunner — nested begin uses SAVEPOINT and rolls back only the inner scope', async () => {
    const fixture = await setup();
    try {
        const runner = new PgSqlRunner(fixture.poolService.getPool());
        await runner.begin(async (tx) => {
            await tx.query('CREATE TEMP TABLE sp_probe (v integer)');
            await tx.begin(async (inner) => {
                await inner.query('INSERT INTO sp_probe (v) VALUES (1)');
            });
            await tx.begin(async (inner) => {
                await inner.query('INSERT INTO sp_probe (v) VALUES (2)');
                throw new Error('inner-rollback');
            }).catch(() => undefined);
            const rows = await tx.query<{ v: number }>('SELECT v FROM sp_probe ORDER BY v');
            assert.deepEqual(rows.map((row) => Number(row.v)), [1]);
        });
    } finally {
        await cleanup(fixture);
    }
});
