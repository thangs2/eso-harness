import { Client, Pool } from 'pg';
import { PgSqlRunner } from '../../src/common/infrastructure/persistence/pg-sql-runner.js';

/**
 * Guard-only helper for the Postgres-backed control-plane tests.
 *
 * The wrapper (`scripts/test-pg-ephemeral.mjs`) owns container/DB bootstrap and
 * `CREATE EXTENSION`. This module deliberately never creates an extension: it
 * only refuses unsafe databases and verifies the four extensions exist before a
 * test suite is allowed to use the connection.
 */
const REQUIRED_EXTENSIONS = ['vector', 'pg_trgm', 'unaccent', 'pgcrypto'] as const;
const FORBIDDEN_DATABASES = new Set(['eso', 'postgres', 'template0', 'template1']);
const TEST_DB_PATTERN = /^eso_test(_[a-z0-9_]+)?$/;

export interface TestDbInfo {
    readonly url: string;
    readonly database: string;
}

export function assertTestDbUrl(raw = process.env.ESO_TEST_DB_URL): TestDbInfo {
    if (!raw) throw new Error('ESO_TEST_DB_URL is required');
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error('ESO_TEST_DB_URL is not a valid URL');
    }
    const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
    if (!database) throw new Error('ESO_TEST_DB_URL must name a database');
    if (FORBIDDEN_DATABASES.has(database)) {
        throw new Error(`Refusing to run tests against unsafe database "${database}"`);
    }
    if (!TEST_DB_PATTERN.test(database)) {
        throw new Error(`ESO_TEST_DB_URL must point to eso_test or eso_test_<run>, got "${database}"`);
    }
    return { url: raw, database };
}


/** Sync runner for DB tests; the wrapper already verified extensions for the suite. */
export function createTestRunner(raw = process.env.ESO_TEST_DB_URL): PgSqlRunner {
    const info = assertTestDbUrl(raw);
    return new PgSqlRunner(new Pool({ connectionString: info.url }));
}

export async function openTestDb(raw = process.env.ESO_TEST_DB_URL): Promise<{ client: Client; info: TestDbInfo }> {
    const info = assertTestDbUrl(raw);
    const client = new Client({ connectionString: raw });
    try {
        await client.connect();
        const result = await client.query<{ extname: string }>('SELECT extname FROM pg_extension');
        const present = new Set(result.rows.map((row) => row.extname));
        const missing = REQUIRED_EXTENSIONS.filter((name) => !present.has(name));
        if (missing.length > 0) {
            throw new Error(`Test database "${info.database}" is missing required extensions: ${missing.join(', ')}`);
        }
        return { client, info };
    } catch (error) {
        await client.end().catch(() => undefined);
        throw error;
    }
}

/**
 * A consumer id that satisfies `CONSUMER_ID_PATTERN` in ddl.ts:
 * lowercase alphanumeric/hyphen, 2..32 chars, and never the reserved `c_` form.
 * The timestamp + random suffix keeps concurrent files apart.
 */
export function testConsumerId(suite = 'test'): string {
    const clean = String(suite)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 8) || 't';
    const pid = process.pid.toString(36);
    const stamp = Date.now().toString(36);
    const random = Math.random().toString(36).slice(2, 6);
    let id = `t-${clean}-${pid}-${stamp}-${random}`;
    if (id.length > 32) id = id.slice(0, 32).replace(/-+$/g, '');
    if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(id)) {
        throw new Error(`generated consumer id is not valid: ${id}`);
    }
    return id;
}

export { REQUIRED_EXTENSIONS };
