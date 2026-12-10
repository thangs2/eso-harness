#!/usr/bin/env node
/**
 * Phase 0A-0.1 Postgres test wrapper.
 *
 * Primary (Option C): a disposable pgvector/pgvector:pg16 container, fresh per run.
 * Fallback (Option A): a disposable eso_test_<pid>_<ts> database on the admin URL.
 *
 * It never touches eso_test on the shared server; it never creates extensions
 * inside the guard helper. The child command receives ESO_TEST_DB_URL for the
 * fresh database. The wrapper always removes the container/database on exit.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CP = join(ROOT, 'eso', 'control-plane');
const requireFromCp = createRequire(join(CP, 'package.json'));
const IMAGE = 'pgvector/pgvector:pg16';
const REQUIRED = ['vector', 'pg_trgm', 'unaccent', 'pgcrypto'];
const REQUIRED_SQL = "'vector','pg_trgm','unaccent','pgcrypto'";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quoteIdent = (value) => `"${String(value).replace(/"/g, '""')}"`;

let state = { kind: 'none' };
let child = null;
let cleaning = null;

async function cleanup() {
    if (cleaning) return cleaning;
    cleaning = (async () => {
        if (child && !child.killed) {
            try { child.kill('SIGTERM'); } catch {}
        }
        if (state.kind === 'docker') {
            spawnSync('docker', ['rm', '-f', state.name], { stdio: 'ignore', timeout: 10_000 });
        } else if (state.kind === 'pg') {
            const admin = state.admin;
            try {
                if (admin) {
                    await admin.query(`DROP DATABASE IF EXISTS ${quoteIdent(state.dbName)} WITH (FORCE)`);
                } else {
                    const { Client } = requireFromCp('pg');
                    const fallbackAdmin = new Client({ connectionString: state.adminUrl });
                    await fallbackAdmin.connect();
                    try {
                        await fallbackAdmin.query(`DROP DATABASE IF EXISTS ${quoteIdent(state.dbName)} WITH (FORCE)`);
                    } finally {
                        await fallbackAdmin.end().catch(() => undefined);
                    }
                }
            } catch (error) {
                console.error(`[test-pg] fallback cleanup failed: ${error.message}`);
            } finally {
                if (admin) await admin.end().catch(() => undefined);
            }
        }
        state = { kind: 'none' };
    })();
    return cleaning;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
        await cleanup();
        process.exit(signal === 'SIGINT' ? 130 : 143);
    });
}

function dockerAvailable() {
    const result = spawnSync('docker', ['info'], { stdio: 'ignore', timeout: 5000 });
    return result.status === 0 && !result.error;
}

function dockerLogs(name) {
    const result = spawnSync('docker', ['logs', name], { encoding: 'utf8', timeout: 5000 });
    if (result.stdout) console.error(result.stdout.trim());
    if (result.stderr) console.error(result.stderr.trim());
}

/**
 * The wrapper's default cwd is the control plane (where `bun test test/` belongs). A caller that
 * targets a repo-root path (`node scripts/verify.mjs --qc`) needs the repo root instead, so the cwd
 * is derived from the command: an existing ROOT-relative target means "run from the repo root".
 */
function childCwd(args) {
    const override = process.env.ESO_TEST_PG_CWD;
    if (override) return isAbsolute(override) ? override : join(ROOT, override);
    const first = args[0];
    return first && existsSync(join(ROOT, first)) ? ROOT : CP;
}

function runChild(command, args, env) {
    return new Promise((resolve) => {
        child = spawn(command, args, {
            cwd: childCwd(args),
            env: { ...process.env, ...env },
            stdio: 'inherit',
        });
        child.on('error', (error) => {
            console.error(`[test-pg] child failed to start: ${error.message}`);
            resolve(1);
        });
        child.on('close', (code, signal) => {
            child = null;
            resolve(signal ? 1 : (code ?? 1));
        });
    });
}

async function runOptionC(command, args) {
    const password = randomBytes(16).toString('hex');
    const name = `eso-test-${process.pid}-${Date.now()}`;
    const run = spawnSync('docker', [
        'run', '--rm', '-d', '--name', name,
        '-e', 'POSTGRES_USER', '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_DB',
        '-p', '127.0.0.1::5432', IMAGE,
    ], {
        env: {
            ...process.env,
            POSTGRES_USER: 'eso',
            POSTGRES_PASSWORD: password,
            POSTGRES_DB: 'eso_test',
        },
        encoding: 'utf8',
        timeout: 60_000,
    });
    if (run.status !== 0 || run.error) {
        console.error('[test-pg] docker run failed; not falling back silently');
        if (run.stdout) console.error(run.stdout.trim());
        if (run.stderr) console.error(run.stderr.trim());
        await cleanup();
        process.exit(1);
    }
    state = { kind: 'docker', name };

    const portResult = spawnSync('docker', ['port', name, '5432/tcp'], { encoding: 'utf8', timeout: 5000 });
    const portMatch = /:(\d+)\s*$/m.exec(portResult.stdout || '');
    if (portResult.status !== 0 || !portMatch) {
        console.error('[test-pg] could not resolve published port');
        dockerLogs(name);
        await cleanup();
        process.exit(1);
    }
    const port = Number(portMatch[1]);

    const psql = (sql) => spawnSync('docker', [
        'exec', '-e', 'PGPASSWORD', '-e', 'PGCONNECT_TIMEOUT=2', name,
        'psql', '-w', '-h', '127.0.0.1', '-p', '5432', '-U', 'eso', '-d', 'eso_test',
        '-v', 'ON_ERROR_STOP=1', '-tAc', sql,
    ], {
        env: { ...process.env, PGPASSWORD: password },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 3000,
    });

    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline) {
        const probe = psql('SELECT 1');
        if (probe.status === 0) { ready = true; break; }
        await sleep(250);
    }
    if (!ready) {
        console.error('[test-pg] timeout waiting for PostgreSQL TCP readiness');
        dockerLogs(name);
        await cleanup();
        process.exit(1);
    }

    const create = psql(REQUIRED.map((name) => `CREATE EXTENSION IF NOT EXISTS ${name};`).join(' '));
    if (create.status !== 0) {
        console.error('[test-pg] extension bootstrap failed');
        if (create.stderr) console.error(create.stderr.trim());
        dockerLogs(name);
        await cleanup();
        process.exit(1);
    }
    const verify = psql(`SELECT extname FROM pg_extension WHERE extname IN (${REQUIRED_SQL}) ORDER BY 1`);
    const present = new Set((verify.stdout || '').split(/\s+/).filter(Boolean));
    const missing = REQUIRED.filter((name) => !present.has(name));
    if (verify.status !== 0 || missing.length > 0) {
        console.error(`[test-pg] missing extensions: ${missing.join(', ') || 'query failed'}`);
        if (verify.stderr) console.error(verify.stderr.trim());
        dockerLogs(name);
        await cleanup();
        process.exit(1);
    }

    console.log(`[test-pg] option=C container=${name} port=${port} db=eso_test extensions=${REQUIRED.join(',')}`);
    const url = `postgres://eso:${encodeURIComponent(password)}@127.0.0.1:${port}/eso_test`;
    try {
        return await runChild(command, args, { ESO_TEST_DB_URL: url });
    } finally {
        await cleanup();
    }
}

async function runOptionA(command, args) {
    const adminUrl = process.env.ESO_TEST_ADMIN_DB_URL;
    if (!adminUrl) {
        throw new Error('Docker unavailable and ESO_TEST_ADMIN_DB_URL is not set; cannot run Option A');
    }
    const { Client } = requireFromCp('pg');
    const dbName = `eso_test_${process.pid}_${Date.now()}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    state = { kind: 'pg', adminUrl, dbName, admin };

    await admin.query(`CREATE DATABASE ${quoteIdent(dbName)}`);
    const target = new URL(adminUrl);
    target.pathname = `/${dbName}`;
    target.search = '';
    const url = target.toString();
    const client = new Client({ connectionString: url });
    await client.connect();
    try {
        for (const name of REQUIRED) {
            await client.query(`CREATE EXTENSION IF NOT EXISTS ${name}`);
        }
        const result = await client.query(`SELECT extname FROM pg_extension WHERE extname IN (${REQUIRED_SQL})`);
        const present = new Set(result.rows.map((row) => row.extname));
        const missing = REQUIRED.filter((name) => !present.has(name));
        if (missing.length > 0) throw new Error(`missing extensions: ${missing.join(', ')}`);
    } finally {
        await client.end().catch(() => undefined);
    }

    console.log(`[test-pg] option=A db=${dbName} extensions=${REQUIRED.join(',')}`);
    try {
        return await runChild(command, args, { ESO_TEST_DB_URL: url });
    } finally {
        await cleanup();
    }
}

async function main() {
    const argv = process.argv.slice(2);
    const command = argv.length > 0 ? argv[0] : 'bun';
    const args = argv.length > 0 ? argv.slice(1) : ['test', 'test/'];

    if (dockerAvailable()) {
        const code = await runOptionC(command, args);
        process.exitCode = code;
        return;
    }

    console.error('[test-pg] docker unavailable; using Option A (disposable database)');
    try {
        const code = await runOptionA(command, args);
        process.exitCode = code;
    } catch (error) {
        console.error(`[test-pg] option A failed: ${error.message}`);
        await cleanup();
        process.exitCode = 1;
    }
}

await main();
