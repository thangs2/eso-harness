#!/usr/bin/env node
/**
 * Phase 0A-0.1 Check 1: pg.Pool + AsyncLocalStorage + SET LOCAL search_path.
 *
 * 40 concurrent reads across two schemas must never leak search_path. A nested
 * withConsumer() in the same async context must throw NESTED_CONSUMER_TRANSACTION.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';

const CP = join(dirname(fileURLToPath(import.meta.url)), '..', 'eso', 'control-plane');
const requireFromCp = createRequire(join(CP, 'package.json'));
const { Pool } = requireFromCp('pg');
const url = process.env.ESO_TEST_DB_URL;
if (!url) throw new Error('ESO_TEST_DB_URL is required');

const pool = new Pool({ connectionString: url, max: 8 });
const als = new AsyncLocalStorage();
const schemas = ['c_spike-a', 'c_spike-b'];
const quoted = (name) => `"${name}"`;

async function setup() {
    const client = await pool.connect();
    try {
        for (const schema of schemas) {
            await client.query(`DROP SCHEMA IF EXISTS ${quoted(schema)} CASCADE`);
            await client.query(`CREATE SCHEMA ${quoted(schema)}`);
            await client.query(`CREATE TABLE ${quoted(schema)}.t (v text NOT NULL)`);
        }
        await client.query(`INSERT INTO ${quoted(schemas[0])}.t VALUES ('A')`);
        await client.query(`INSERT INTO ${quoted(schemas[1])}.t VALUES ('B')`);
    } finally {
        client.release();
    }
}

async function withConsumer(schema, fn) {
    if (als.getStore()) throw new Error('NESTED_CONSUMER_TRANSACTION');
    const client = await pool.connect();
    let committed = false;
    try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL search_path = ${quoted(schema)}, public`);
        const result = await als.run({ schema, client }, () => fn(client));
        await client.query('COMMIT');
        committed = true;
        return result;
    } finally {
        if (!committed) await client.query('ROLLBACK').catch(() => undefined);
        client.release();
    }
}

try {
    await setup();
    const jobs = [];
    for (let index = 0; index < 40; index += 1) {
        const schema = schemas[index % 2];
        jobs.push(withConsumer(schema, async (client) => {
            await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
            const result = await client.query('SELECT v FROM t');
            const expected = schema === schemas[0] ? 'A' : 'B';
            if (result.rows.length !== 1 || result.rows[0].v !== expected) {
                throw new Error(`SEARCH_PATH_LEAK ${schema}: ${JSON.stringify(result.rows)}`);
            }
            return result.rows[0].v;
        }));
    }
    await Promise.all(jobs);

    let nested = false;
    try {
        await withConsumer(schemas[0], async () => {
            await withConsumer(schemas[1], async () => undefined);
        });
    } catch (error) {
        nested = error.message === 'NESTED_CONSUMER_TRANSACTION';
    }
    if (!nested) throw new Error('nested withConsumer did not throw NESTED_CONSUMER_TRANSACTION');
    console.log(JSON.stringify({ check: 1, concurrent: 40, schemas: schemas.length, leaks: 0, nested: true }));
} finally {
    const client = await pool.connect();
    try {
        for (const schema of schemas) await client.query(`DROP SCHEMA IF EXISTS ${quoted(schema)} CASCADE`);
    } finally {
        client.release();
        await pool.end();
    }
}
