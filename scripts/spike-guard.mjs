#!/usr/bin/env node
/**
 * Phase 0A-0.1 guard evidence:
 * 1. pass on the Option C database;
 * 2. fail-fast on a forbidden database name without opening a socket;
 * 3. fail-fast on a temporary database inside the Option C container that
 *    deliberately has no application extensions.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    assertTestDbUrl,
    openTestDb,
    testConsumerId,
} from '../eso/control-plane/test/helpers/pg-test-db.ts';

const CP = join(dirname(fileURLToPath(import.meta.url)), '..', 'eso', 'control-plane');
const requireFromCp = createRequire(join(CP, 'package.json'));
const { Client } = requireFromCp('pg');
const base = process.env.ESO_TEST_DB_URL;
if (!base) throw new Error('ESO_TEST_DB_URL is required');

const pass = await openTestDb();
console.log(`[guard] PASS database=${pass.info.database}`);
await pass.client.end();

const wrong = new URL(base);
wrong.pathname = '/eso';
try {
    assertTestDbUrl(wrong.toString());
    throw new Error('guard accepted forbidden database eso');
} catch (error) {
    if (!/unsafe database "eso"/.test(error.message)) throw error;
    console.log(`[guard] REJECT name: ${error.message}`);
}

const tempName = `eso_test_guard_${process.pid}_${Date.now()}`;
const quoted = (value) => `"${String(value).replace(/"/g, '""')}"`;
const admin = new Client({ connectionString: base });
await admin.connect();
try {
    await admin.query(`CREATE DATABASE ${quoted(tempName)}`);
    const target = new URL(base);
    target.pathname = `/${tempName}`;
    try {
        await openTestDb(target.toString());
        throw new Error('guard accepted database without extensions');
    } catch (error) {
        if (!/missing required extensions/.test(error.message)) throw error;
        console.log(`[guard] REJECT extensions: ${error.message}`);
    }
} finally {
    await admin.query(`DROP DATABASE IF EXISTS ${quoted(tempName)} WITH (FORCE)`).catch(() => undefined);
    await admin.end();
}

const id = testConsumerId('guard');
if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(id) || id.length > 32) {
    throw new Error(`invalid generated slug: ${id}`);
}
console.log(JSON.stringify({ check: 'guard', passed: true, consumerId: id }));
