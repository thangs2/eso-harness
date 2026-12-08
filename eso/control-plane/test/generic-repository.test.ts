import { test } from 'node:test';
import assert from 'node:assert/strict';

import { GenericPgRepository } from '../src/common/infrastructure/persistence/repositories/generic-pg.repository.js';
import { GenericScopedRepository } from '../src/common/infrastructure/persistence/repositories/generic-scoped.repository.js';

interface Row { id: string; payload: any; }
interface Entity { id: string; payload: any; }

test('GenericPgRepository parameterizes and explicitly serializes a jsonb column', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const db = {
        query: async (sql: string, params: unknown[] = []) => { calls.push({ sql, params }); return []; },
        queryOne: async (sql: string, params: unknown[] = []) => {
            calls.push({ sql, params });
            return { id: params[0], payload: '{"a":1}' } as Row;
        },
        execute: async () => ({ rowCount: 1 }),
    } as any;
    class Repo extends GenericPgRepository<Row, Entity> {
        constructor() { super(db, 'platform.probe', (row) => ({ id: row.id, payload: row.payload }), [
            { column: 'id', property: 'id' },
            { column: 'payload', property: 'payload', json: true },
        ]); }
    }
    const repo = new Repo();
    const result = await repo.insert({ id: 'one', payload: { a: 1 } });
    assert.equal(result.id, 'one');
    const insert = calls.find((call) => call.sql.startsWith('INSERT'))!;
    assert.deepEqual(insert.params, ['one', '{"a":1}']);
    assert.match(insert.sql, /VALUES \(\$1,\$2\)/);
});

test('GenericScopedRepository requires a ScopedDbExecutor and quotes the tenant schema', async () => {
    const calls: string[] = [];
    const tx = {
        schema: 'c_demo',
        consumerId: 'demo',
        query: async (sql: string) => { calls.push(sql); return []; },
        queryOne: async (sql: string) => { calls.push(sql); return null; },
        execute: async () => ({ rowCount: 0 }),
    } as any;
    class Repo extends GenericScopedRepository<Row, Entity> {
        constructor() { super('items', (row) => ({ id: row.id, payload: row.payload }), [
            { column: 'id', property: 'id' },
        ]); }
    }
    const repo = new Repo();
    await repo.findById(tx, 'id', 'one');
    assert.match(calls[0], /"c_demo"\.items/);
    assert.match(calls[0], /WHERE id = \$1/);
});
