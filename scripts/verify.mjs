#!/usr/bin/env node
/**
 * Provider-neutral verification entrypoint.
 *
 * Any CI (GitHub, GitLab, Jenkins, Buildkite, local) can call this. ESO has no runtime
 * dependency on a CI provider; pipeline files are optional adapters.
 *
 *   node scripts/verify.mjs --fast
 *   node scripts/verify.mjs --full
 *   node scripts/verify.mjs --full --coverage
 *   node scripts/verify.mjs --load
 *   node scripts/verify.mjs --stress
 *   node scripts/verify.mjs --e2e-consumers
 *   node scripts/verify.mjs --qc
 *
 * `--qc` runs the `qc/` suite with node:test; Postgres files use pg and skip when ESO_TEST_DB_URL is absent.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = new Set(process.argv.slice(2));
const full = args.has('--full');
const coverage = args.has('--coverage');
const load = args.has('--load');
const e2e = args.has('--e2e-consumers');
const stress = args.has('--stress');
const qc = args.has('--qc');
const skipTests = args.has('--fast');
const runTests = !skipTests && !qc && (full || (!load && !e2e && !stress));

function run(label, command, commandArgs, cwd = root, env = process.env) {
    process.stdout.write(`\n== ${label}\n$ ${command} ${commandArgs.join(' ')}\n`);
    const result = spawnSync(command, commandArgs, { cwd, env, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) {
        process.stderr.write(`\nFAIL ${label} (exit ${result.status})\n`);
        process.exit(result.status ?? 1);
    }
    process.stdout.write(`PASS ${label}\n`);
}


const ARCH_SCAN_ROOTS = ['eso', 'qc', 'host-runtime'];
const CODE_EXT = new Set(['.ts', '.tsx', '.mts', '.js', '.mjs']);
function stripComments(source) {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}
function walkCode(dir, out = []) {
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry === 'dist' || entry === '.git') continue;
        const full = join(dir, entry);
        const stat = statSync(full);
        if (stat.isDirectory()) walkCode(full, out);
        else if (CODE_EXT.has(full.slice(full.lastIndexOf('.')))) out.push(full);
    }
    return out;
}
function runArchitectureGates() {
    const violations = [];
    const rel = (file) => file.slice(root.length + 1);
    const check = (label, pattern, files, exempt = () => false) => {
        for (const file of files) {
            if (file === join(root, 'scripts/verify.mjs') || exempt(file)) continue;
            const src = stripComments(readFileSync(file, 'utf8'));
            const lines = src.split('\n');
            lines.forEach((line, index) => { if (pattern.test(line)) violations.push(`${label}: ${rel(file)}:${index + 1}: ${line.trim()}`); });
        }
    };
    const gone = [
        'eso/control-plane/src/common/http/server.ts',
        'eso/control-plane/src/modules/config',
        'eso/control-plane/src/modules/work-overview/work-overview.module.ts',
        'eso/control-plane/src/modules/consumers/consumer.module.ts',
        'eso/control-plane/src/modules/graph/graph.module.ts',
        'eso/control-plane/src/common/infrastructure/database.module.ts',
    ];
    for (const path of gone) if (existsSync(join(root, path))) violations.push(`decommissioned path still exists: ${path}`);
    const all = ARCH_SCAN_ROOTS.flatMap((dir) => walkCode(join(root, dir))).concat(walkCode(join(root, 'scripts')));
    check('sqlite', /\b(bun:sqlite|better-sqlite3|sqlite3|SqlitePlatformStore|sqlite)\b/i, all.filter((f) => !f.startsWith(join(root, 'scripts'))));
    for (let i = violations.length - 1; i >= 0; i--) if (violations[i].startsWith('sqlite:') && /(Error|fail|console|prohibited|no SQLite)/i.test(violations[i])) violations.splice(i, 1);
    check('Bun.SQL', /\bBun\.SQL\b/, all);
    const cpSrc = walkCode(join(root, 'eso/control-plane/src'));
    check('express', /(from\s+['"]express['"]|require\(\s*['"]express['"]\s*\))/, cpSrc);
    check('fastify import', /(from\s+['"]fastify['"]|require\(\s*['"]fastify['"]\s*\))/, cpSrc, (f) => f === join(root, 'eso/control-plane/src/main.ts') || f.startsWith(join(root, 'eso/control-plane/src/common/sse')));
    check('Fastify()', /\bFastify\s*\(/, cpSrc);
    check('addHook outside main', /\.addHook\s*\(/, cpSrc, (f) => f === join(root, 'eso/control-plane/src/main.ts'));
    check('raw HTTP route', /\b(app|server|fastify|instance)\.(get|post|put|patch|delete|route)\s*\(\s*['"]\//, cpSrc);
    const appModule = join(root, 'eso/control-plane/src/app.module.ts');
    if (existsSync(appModule)) {
        const src = stripComments(readFileSync(appModule, 'utf8'));
        for (const forbidden of ['ConfigModule', 'WorkOverviewModule', 'ConsumerModule', 'GraphModule', 'DatabaseModule', 'AppModule']) {
            if (new RegExp(`\\b${forbidden}\\b`).test(src)) violations.push(`PlatformAppModule imports demo module: ${forbidden}`);
        }
    }
    check('revived legacy symbol', /\b(MemoryPlatformStore|createPlatformServer)\b/, all);
    if (violations.length) {
        process.stderr.write('\nFAIL architecture gates\n');
        for (const v of violations) process.stderr.write(`- ${v}\n`);
        process.exit(1);
    }
    process.stdout.write('\nPASS architecture gates\n');
}
runArchitectureGates();

run('host trees', 'node', ['scripts/build-host-trees.mjs', '--check']);
run('dual harness', 'node', ['scripts/check-dual-harness.mjs'], root);
// D-12: the SDLC + artifact-contract gates belong to the SAME command. They used to be invoked only by a
// provider pipeline file (.github/workflows/ci.yml); with no CI provider configured, leaving them out would
// mean a green `verify` says nothing about P8 or the chain matrix. Both are cheap and read-only.
run('sdlc gates', 'node', ['scripts/check-sdlc-gate.mjs'], root);

if (load) run('load smoke', 'node', ['scripts/ci/load-test.mjs']);
if (stress) run('stress smoke', 'node', ['scripts/ci/load-test.mjs'], root, { ...process.env, ESO_LOAD_CONCURRENCY: '100', ESO_LOAD_REQUESTS: '1000', ESO_LOAD_P95_MS: '1000' });
if (e2e) run('consumer e2e', 'node', ['scripts/ci/e2e-consumers.mjs']);

if (runTests) {
    const cp = join(root, 'eso/control-plane');
    const ui = join(root, 'eso/ui');
    const host = join(root, 'host-runtime');
    if (!process.env.ESO_TEST_DB_URL) {
        process.stderr.write('\nESO_TEST_DB_URL is required for --full (Postgres test database)\n');
        process.exit(2);
    }
    // The wrapper owns the disposable database (and its extensions). Calling `bun test` directly
    // would use whatever ESO_TEST_DB_URL points at, which may be a shared DB without `pgcrypto`.
    run('control-plane tests', 'node', ['scripts/test-pg-ephemeral.mjs', 'bun', 'test', ...(coverage ? ['--coverage'] : []), 'test/']);
    run('control-plane build', 'bun', ['run', 'build'], cp);
    run('host-runtime tests', 'bun', ['test'], host);
    run('host-runtime typecheck', 'bun', ['run', 'typecheck'], host);
    run('ui typecheck', 'bun', ['run', 'typecheck'], ui);
    run('ui tests', 'bun', ['run', 'test'], ui);
    run('ui build', 'bun', ['run', 'build:ng'], ui);
}

if (qc) {
    const qcDir = join(root, 'qc');
    const files = readdirSync(qcDir)
        .filter((file) => file.endsWith('.test.mjs'))
        .sort();
    // Postgres-backed files import `helpers/test-pg-db.mjs`, which THROWS when no URL is set
    // (it must not silently skip for someone who meant to run against a DB). The runner is the
    // layer that knows this is a no-DB invocation, so it excludes them and says why.
    const isPg = (file) => /test-pg-db/.test(readFileSync(join(qcDir, file), 'utf8'));
    const pgFiles = files.filter(isPg);
    const nodeFiles = files.filter((file) => !isPg(file));

    if (process.env.ESO_TEST_DB_URL) {
        run('qc (node)', 'node', ['--test', ...files.map((file) => join('qc', file))]);
    } else {
        run('qc (node)', 'node', ['--test', ...nodeFiles.map((file) => join('qc', file))]);
        if (pgFiles.length) {
            process.stdout.write(
                `\nSKIP qc (postgres): ${pgFiles.length} files need ESO_TEST_DB_URL\n` +
                `     ${pgFiles.join(', ')}\n` +
                '     They would throw TEST_DB_URL_REQUIRED; run them with a database, e.g.\n' +
                '     node scripts/test-pg-ephemeral.mjs node scripts/verify.mjs --qc\n',
            );
        }
    }
}

process.stdout.write('\nverify PASS\n');
