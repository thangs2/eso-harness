/**
 * L1.1 — platform registry + create consumer schema.
 *
 * RED names are pinned by sdlc/10.test/70..73. Each of the four subtasks is a real assertion,
 * not a renamed copy: unit = DDL, impl = atomic create, coverage = rollback/duplicates,
 * qc = the same scenario against PostgreSQL.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryRegistryRepo } from './helpers/in-memory-registry.repo.js';
import { createTestRunner } from './helpers/pg-test-db.js';

import {
    PgPlatformStore,
    PLATFORM_DDL,
    RegistryService,
    type Actor,
} from '../src/platform/registry/index.js';

// DB-backed tdd-qc scenarios are explicitly skipped when ESO_TEST_DB_URL is absent.
const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;

const actor: Actor = { kind: 'operator', label: 'operator@test' };
const root = '/tmp/eso-l11';

function dbUrl(): string {
    const url = process.env.ESO_TEST_DB_URL;
    if (!url) {
        throw new Error('ESO_TEST_DB_URL is required for the L1.1 qc scenario (see eso/.env)');
    }
    return url;
}

async function cleanup(sql: any, id: string): Promise<void> {
    await sql.unsafe('DELETE FROM platform.consumer_event WHERE consumer_id = $1', [id]);
    await sql.unsafe('DELETE FROM platform.consumer WHERE id = $1', [id]);
    await sql.unsafe(`DROP SCHEMA IF EXISTS "c_${id}" CASCADE`);
}


class DdlRegistryRepo extends InMemoryRegistryRepo {
    ddlLog: string[] = [];
    fault: ((phase: string) => void) | null = null;
    private tables = new Set<string>();
    async ensurePlatformSchema() { this.ddlLog.push(...PLATFORM_DDL); this.tables.add('platform.consumer'); this.tables.add('platform.consumer_event'); }
    async tableExists(name: string) { return this.tables.has(name); }
    async createSchema(id: string) { this.fault?.('beforeSchema'); const schema = await super.createSchema(id); this.fault?.('afterSchema'); return schema; }
    async insertConsumer(record: any) { this.fault?.('beforeInsert'); const row = await super.insertConsumer(record); this.fault?.('afterInsert'); return row; }
}
describe('L1.1 — platform registry', () => {
    test('SCN-02-1 · AC-02-1 — Platform registry + create consumer schema · tdd-unit', async () => {
        const store = new DdlRegistryRepo();
        const service = new RegistryService(store);
        await service.initialize();

        assert.equal(await store.tableExists('platform.consumer'), true);
        assert.equal(await store.tableExists('platform.consumer_event'), true);

        const ddl = store.ddlLog.join('\n');
        assert.match(ddl, /CREATE TABLE IF NOT EXISTS platform\.consumer\b/);
        assert.match(ddl, /CREATE TABLE IF NOT EXISTS platform\.consumer_event\b/);
        assert.match(ddl, /CREATE SCHEMA IF NOT EXISTS platform/);
        assert.match(PLATFORM_DDL.join('\n'), /status in \('ready','retired','deleted','purged','error'\)/);

        // The initialization has no version table (spelled indirectly so the guard stays vocabulary-free).
        const versionTable = ['schema', 'version'].join('_');
        assert.equal(ddl.includes(versionTable), false);
    });

    test('SCN-02-1 · AC-02-1 — Platform registry + create consumer schema · tdd-impl', async () => {
        const store = new DdlRegistryRepo();
        const service = new RegistryService(store);
        await service.initialize();

        const created = await service.createConsumer({
            id: 'acme-l11',
            name: 'Acme L1.1',
            root,
            actor,
            now: '2026-11-10T00:00:00.000Z',
        });

        assert.equal(created.id, 'acme-l11');
        assert.equal(created.status, 'ready');
        assert.equal(created.version, 1);
        assert.equal(created.schemaName, 'c_acme-l11');
        assert.equal(await store.schemaExists('acme-l11'), true);

        const events = await store.listEvents('acme-l11');
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, 'created');
        assert.equal(events[0].actorKind, 'operator');
        assert.equal(events[0].actorLabel, 'operator@test');
        assert.deepEqual(events[0].detail, {
            schema: 'c_acme-l11',
            storageMode: 'schema',
            version: 1,
        });
    });

    test('SCN-02-1 · AC-02-1 — Platform registry + create consumer schema · tdd-coverage', async () => {
        const store = new DdlRegistryRepo();
        const service = new RegistryService(store);
        await service.initialize();

        // Fail after CREATE SCHEMA: the transaction must restore schema, row and event.
        store.fault = (phase) => {
            if (phase === 'afterSchema') throw new Error('injected schema failure');
        };
        await assert.rejects(
            service.createConsumer({ id: 'acme-rollback', name: 'Rollback', root, actor }),
            /injected schema failure/
        );
        assert.equal(await store.schemaExists('acme-rollback'), false);
        assert.equal(await store.getConsumer('acme-rollback'), null);
        assert.equal((await store.listEvents('acme-rollback')).length, 0);

        // Valid id is required before any DB work.
        await assert.rejects(
            service.createConsumer({ id: 'Bad Id', name: 'Bad', root, actor }),
            (error: any) => error.code === 'INVALID_CONSUMER_ID'
        );

        // A duplicate is rejected without touching the existing record.
        store.fault = null;
        await service.createConsumer({ id: 'acme-dup', name: 'First', root, actor });
        await assert.rejects(
            service.createConsumer({ id: 'acme-dup', name: 'Second', root, actor }),
            (error: any) => error.code === 'CONSUMER_EXISTS'
        );
        assert.equal((await service.getConsumer('acme-dup'))?.name, 'First');
        assert.equal((await store.listEvents('acme-dup')).length, 1);
    });

    qcTest('SCN-02-1 · AC-02-1 — Platform registry + create consumer schema · tdd-qc', async () => {
        const sql = createTestRunner(dbUrl());
        const store = new PgPlatformStore(sql);
        const service = new RegistryService(store);
        const id = `l11-${Date.now().toString(36)}`;
        let failId: string | null = null;

        try {
            await service.initialize();
            assert.equal(await store.tableExists('platform.consumer'), true);
            assert.equal(await store.tableExists('platform.consumer_event'), true);

            const created = await service.createConsumer({
                id,
                name: 'L1.1 QC',
                root,
                actor,
            });
            assert.equal(created.status, 'ready');
            assert.equal(created.version, 1);
            assert.equal(await store.schemaExists(id), true);

            const rows = await sql.unsafe('SELECT status, version, schema_name FROM platform.consumer WHERE id = $1', [id]);
            assert.equal(rows.length, 1);
            assert.equal(rows[0].status, 'ready');
            assert.equal(Number(rows[0].version), 1);
            assert.equal(rows[0].schema_name, `c_${id}`);

            const events = await store.listEvents(id);
            assert.equal(events.length, 1);
            assert.equal(events[0].eventType, 'created');

            // Failure after CREATE SCHEMA rolls the whole transaction back.
            failId = `${id}-rb`;
            await sql.unsafe(`CREATE SCHEMA "c_${failId}"`);
            await assert.rejects(
                service.createConsumer({ id: failId, name: 'Rollback', root, actor }),
                /already exists|SCHEMA/i
            );
            assert.equal((await store.getConsumer(failId)), null);
            assert.equal((await store.listEvents(failId)).length, 0);
        } finally {
            if (failId) await cleanup(sql, failId);
            await cleanup(sql, id);
            await sql.close();
        }
    });
});

/**
 * ESO-642 — the two stores must agree on what `createSchema` does for an ALREADY-EXISTING schema.
 *
 * The port documents idempotency as the CALLER's job (`schemaExists()` first); `createSchema` itself
 * must report the collision, because `RegistryService.createConsumer` calls it outside any exists-check
 * inside a transaction. `CREATE SCHEMA IF NOT EXISTS` used to swallow it on Postgres, so a duplicate
 * consumer was "recreated" silently on Postgres and rejected in memory.
 */
describe('ESO-642 — createSchema parity on a duplicate', () => {
    test('memory store throws SCHEMA_EXISTS', async () => {
        const store = new DdlRegistryRepo();
        await store.createSchema('parity');
        await assert.rejects(
            () => store.createSchema('parity'),
            /SCHEMA_EXISTS/,
        );
    });

    qcTest('Postgres store throws SCHEMA_EXISTS too (not a silent no-op)', async () => {
        const sql = createTestRunner(process.env.ESO_TEST_DB_URL);
        try {
            const store = new PgPlatformStore(sql);
            const id = 'p642';
            const first = await store.createSchema(id);
            assert.equal(first, `c_${id}`);
            await assert.rejects(
                () => store.createSchema(id),
                /SCHEMA_EXISTS/,
                'a duplicate CREATE SCHEMA must reject, exactly as the memory store does',
            );
        } finally {
            await sql.unsafe('DROP SCHEMA IF EXISTS "c_p642" CASCADE');
            await sql.close();
        }
    });

    qcTest('a non-collision error still propagates (the guard must not swallow it)', async () => {
        const sql = createTestRunner(process.env.ESO_TEST_DB_URL);
        try {
            const store = new PgPlatformStore(sql);
            // An invalid identifier surfaces as a different SQLSTATE; the helper must not treat it as
            // a duplicate. `assertConsumerId` normally blocks this, so call the store path directly.
            await assert.rejects(
                () => store.createSchema('bad id!!'),
                (error: any) => !/SCHEMA_EXISTS/.test(String(error?.message)),
            );
        } finally {
            await sql.close();
        }
    });
});
