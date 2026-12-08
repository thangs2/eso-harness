#!/usr/bin/env node
/**
 * Remove an E2E consumer's rows and schema through pg.
 * Usage: node scripts/pg-cleanup-consumer.mjs <consumer-id>
 */
import { createRequire } from 'node:module';

const requireFromCp = createRequire(new URL('../eso/control-plane/package.json', import.meta.url));
const { Pool } = requireFromCp('pg');

const id = process.argv[2];
if (!id || !/^[a-z0-9][a-z0-9-]{1,31}$/.test(id)) {
    console.error(`invalid consumer id: ${id ?? '(missing)'}`);
    process.exit(2);
}
const url = process.env.ESO_TEST_DB_URL;
if (!url) {
    console.error('ESO_TEST_DB_URL is required');
    process.exit(2);
}

const pool = new Pool({ connectionString: url });
try {
    await pool.query('DELETE FROM platform.consumer_event WHERE consumer_id = $1', [id]);
    await pool.query('DELETE FROM platform.consumer WHERE id = $1', [id]);
    await pool.query(`DROP SCHEMA IF EXISTS "c_${id}" CASCADE`);
} finally {
    await pool.end();
}
