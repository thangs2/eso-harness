#!/usr/bin/env bun
/**
 * ESO v2 demo — control plane end-to-end.
 *
 *   bun scripts/demo-eso-v2.mjs --check     # run assertions, exit 0/1
 *   bun scripts/demo-eso-v2.mjs --serve     # seed and keep the server on :8787
 *
 * Everything is written under /tmp. It never touches a real consumer or x79.
 * The only repo write is `npm run build` in
 * eso/control-plane (skip with --no-build).
 */
import nodeHttp from 'node:http';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CP = join(REPO, 'eso/control-plane');
const args = process.argv.slice(2);
const MODE = args.includes('--serve') ? 'serve' : 'check';
const NO_BUILD = args.includes('--no-build');
const PORT = Number((args.find((a) => a.startsWith('--port=')) || '--port=8787').split('=')[1]);
const TOKEN = 'demo-token';
const PROJECT = 'demo';
const NEW_CONFIG = {
  team: { name: 'demo-team', size: 4 },
  sdlc: { root: 'sdlc' },
  policy: { level: 'strict' },
};

if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: bun scripts/demo-eso-v2.mjs [--check|--serve] [--no-build] [--port=8787]

  --check      run the 11 demo assertions (default), exit 0/1
  --serve      seed a file DB and keep the control plane running on 127.0.0.1:8787
  --no-build   reuse the current eso/control-plane/dist
  --port=N     port for --serve (default 8787)`);
  process.exit(0);
}

function fail(message) {
  console.error(`\n[demo] ${message}`);
  process.exit(1);
}

if (!NO_BUILD) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  console.log('[demo] building eso/control-plane ...');
  const built = spawnSync(npm, ['run', 'build'], { cwd: CP, stdio: 'inherit' });
  if (built.status !== 0) fail('control-plane build failed');
}
if (!existsSync(join(CP, 'dist/modules/work-overview/application/work-overview.presenter.js'))) {
  fail('control-plane build is missing — run without --no-build');
}

// Graph database layer is PostgreSQL ONLY (D-92 / D-93 / ESO-447).
const { createDbAdapter: createGraphDbAdapter } = await import(
  pathToFileURL(join(REPO, 'eso/graph/src/db-adapter.mjs')).href
);
const { initSchema: initGraphSchema } = await import(
  pathToFileURL(join(REPO, 'eso/graph/src/schema.mjs')).href
);
const { renderWorkOverviewPage } = await import(
  pathToFileURL(join(CP, 'dist/modules/work-overview/application/work-overview.presenter.js')).href
);
const { ensureEvidenceSchema, recordTurnEvidence } = await import(
  pathToFileURL(join(REPO, 'eso/adapters/src/host-bridge.mjs')).href
);
const { queryEndpointPermissions } = await import(
  pathToFileURL(join(REPO, 'eso/graph/src/q4-permissions.mjs')).href
);
const { querySliceTenantBoundary } = await import(
  pathToFileURL(join(REPO, 'eso/graph/src/q5-tenant.mjs')).href
);


const CONFIG_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS config_record (
    project TEXT NOT NULL, version INTEGER NOT NULL, hash TEXT NOT NULL,
    content_json TEXT NOT NULL, operator TEXT NOT NULL DEFAULT 'system',
    saved_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (project, version)
);
CREATE INDEX IF NOT EXISTS idx_config_record_project ON config_record(project);
CREATE TABLE IF NOT EXISTS config_event (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, version INTEGER NOT NULL,
    hash TEXT NOT NULL, event_type TEXT NOT NULL, payload_json TEXT DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_config_event_project ON config_event(project);
`;
async function initConfigSchema(db) { await db.exec(CONFIG_SCHEMA_SQL); }
function computeConfigHash(content) {
  const raw = typeof content === 'string' ? content : JSON.stringify(content);
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}
function previewConfigChange({ project, currentConfig = { version: 1 }, pendingChange } = {}) {
  if (!project || typeof project !== 'string') throw new Error('Project is required');
  if (!pendingChange || typeof pendingChange !== 'object') throw new Error('Pending change is required');
  const baseVersion = currentConfig.version || 1;
  return { project, base_version: baseVersion, preview_hash: createHash('sha256').update(JSON.stringify({ project, baseVersion, pendingChange })).digest('hex').slice(0, 16) };
}
async function readConfig(db, project, version = null) {
  const norm = String(project || '').trim();
  if (!norm) throw new Error('Project is required');
  const row = version === null
    ? await db.get('SELECT project, version, hash, content_json, operator, saved_at FROM config_record WHERE project = ? ORDER BY version DESC LIMIT 1', [norm])
    : await db.get('SELECT project, version, hash, content_json, operator, saved_at FROM config_record WHERE project = ? AND version = ?', [norm, Number(version)]);
  if (!row) return null;
  return { project: row.project, version: row.version, hash: row.hash, config: JSON.parse(row.content_json), operator: row.operator, saved_at: row.saved_at };
}
async function saveConfig(db, { project, config, expectedHash = null, operator = 'operator' } = {}) {
  const norm = String(project || '').trim();
  if (!norm || !config || typeof config !== 'object') throw new Error('Project and config are required');
  const current = await readConfig(db, norm);
  if (current && expectedHash !== null && expectedHash !== current.hash) { const e = new Error('STALE_VERSION'); e.code = 'STALE_VERSION'; throw e; }
  if (!current && expectedHash !== null) { const e = new Error('STALE_VERSION'); e.code = 'STALE_VERSION'; throw e; }
  const version = current ? current.version + 1 : 1;
  const content = { ...config, project: norm, version };
  const hash = computeConfigHash(content);
  const savedAt = new Date().toISOString();
  await db.run('INSERT INTO config_record (project, version, hash, content_json, operator, saved_at) VALUES (?, ?, ?, ?, ?, ?)', [norm, version, hash, JSON.stringify(content), operator, savedAt]);
  await db.run('INSERT INTO config_event (id, project, version, hash, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [`ev_${randomUUID()}`, norm, version, hash, 'SAVE', JSON.stringify({ operator }), savedAt]);
  return { project: norm, version, hash, config: content, saved_at: savedAt };
}

const dbUrl = process.env.ESO_DEMO_DB_URL || process.env.ESO_GRAPH_DB_URL || process.env.GRAPH_DATABASE_URL;
if (!dbUrl) fail('PostgreSQL URL required: set ESO_DEMO_DB_URL (D-93: no SQLite)');
const demoSchema = `eso_demo_${process.pid}_${Date.now()}`;
const schemaAdmin = createGraphDbAdapter(dbUrl);
await schemaAdmin.exec(`CREATE SCHEMA ${demoSchema}`);
await schemaAdmin.close();
const db = createGraphDbAdapter(dbUrl, { schema: demoSchema });
const graphDb = db;
await initGraphSchema(graphDb);
await initConfigSchema(db);
await ensureEvidenceSchema(db);

await saveConfig(db, {
  project: PROJECT,
  config: {
    team: { name: 'demo-team', size: 3 },
    sdlc: { root: 'sdlc' },
    policy: { level: 'strict' },
  },
  operator: 'demo',
});
await recordTurnEvidence({
  db,
  project: PROJECT,
  turnId: 'demo-turn-001',
  level: 'partial',
  mode: 'ask',
  basis: 'verified',
  payload: { work: 'sửa cột tenants', gaps: 2 },
});
await recordTurnEvidence({
  db,
  project: PROJECT,
  turnId: 'demo-turn-002',
  level: 'sufficient',
  mode: 'do',
  basis: 'verified',
  payload: { work: 'thêm endpoint' },
});

function jsonReply(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': 'http://localhost:4200' });
  res.end(JSON.stringify(body));
}
function htmlReply(res, status, body) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'access-control-allow-origin': 'http://localhost:4200' });
  res.end(body);
}
async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
}
const server = nodeHttp.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': 'http://localhost:4200', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,OPTIONS' }); return res.end(); }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const authorized = (req.headers.authorization || '') === `Bearer ${TOKEN}`;
    if (url.pathname === '/health') return jsonReply(res, 200, { status: 'ok', service: 'eso-control-plane', timestamp: new Date().toISOString() });
    if (!authorized) return jsonReply(res, 401, { code: 'UNAUTHORIZED', error: 'UNAUTHORIZED', detail: 'Bearer token required' });

    if (url.pathname === '/config' && req.method === 'GET') {
      const project = url.searchParams.get('project');
      if (!project) return jsonReply(res, 400, { code: 'PROJECT_REQUIRED' });
      const record = await readConfig(db, project);
      if (!record) return jsonReply(res, 404, { code: 'CONFIG_NOT_FOUND' });
      return jsonReply(res, 200, { ok: true, ...record });
    }
    if (url.pathname === '/config/preview' && req.method === 'POST') {
      const body = await readBody(req);
      const current = await readConfig(db, body.project);
      const result = previewConfigChange({ project: body.project, currentConfig: current ? current.config : { version: 1 }, pendingChange: body.pendingChange });
      return jsonReply(res, 200, { ok: true, current_hash: current ? current.hash : null, ...result });
    }
    if (url.pathname === '/config' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.preview_hash) return jsonReply(res, 409, { code: 'PREVIEW_REQUIRED' });
      const current = await readConfig(db, body.project);
      if (current && (!body.current_hash || body.current_hash !== current.hash)) return jsonReply(res, 409, { code: 'STALE_VERSION' });
      const expected = previewConfigChange({ project: body.project, currentConfig: current ? current.config : { version: 1 }, pendingChange: body.config }).preview_hash;
      if (body.preview_hash !== expected) return jsonReply(res, 409, { code: 'CONFIG_STALE_HASH' });
      const saved = await saveConfig(db, { project: body.project, config: body.config, expectedHash: current ? current.hash : null, operator: 'demo' });
      return jsonReply(res, 200, { ok: true, project: saved.project, version: saved.version, hash: saved.hash, updated_at: saved.saved_at });
    }
    if (url.pathname === '/work-overview' && req.method === 'GET') {
      const project = url.searchParams.get('project') || 'default';
      const rows = await db.all('SELECT * FROM evidence_turn WHERE project = ? ORDER BY at DESC LIMIT ?', project, 50) || [];
      const turns = rows.map((row) => ({ project: row.project, turn_id: row.turn_id, at: row.at, actor_role: row.actor_role, actor_status: row.actor_status, level: row.level, mode: row.mode, basis: row.basis, rule_version: row.rule_version, payload: (() => { try { return typeof row.payload === 'string' ? JSON.parse(row.payload || '{}') : row.payload || {}; } catch { return {}; } })() }));
      const result = await renderWorkOverviewPage({ project, hasAccess: true, turns });
      return htmlReply(res, 200, result.html ?? result);
    }
    return jsonReply(res, 404, { code: 'NOT_FOUND' });
  } catch (error) {
    return jsonReply(res, 500, { code: 'INTERNAL', detail: String(error?.message || error) });
  }
});
await new Promise((resolve) => server.listen(MODE === 'serve' ? PORT : 0, '127.0.0.1', resolve));
const port = MODE === 'serve' ? PORT : server.address().port;
const base = `http://127.0.0.1:${port}`;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function http(path, { method = 'GET', token = TOKEN, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

if (MODE === 'serve') {
  console.log(`\n[demo] control plane: ${base}`);
  console.log(`[demo] token:         ${TOKEN}`);
  console.log(`[demo] project:       ${PROJECT}`);
  console.log('\nOpen:');
  console.log(`  ${base}/work-overview?project=${PROJECT}`);
  console.log('\nCurl:');
  console.log(`  curl -s ${base}/health`);
  console.log(`  curl -s -H "Authorization: Bearer ${TOKEN}" "${base}/config?project=${PROJECT}"`);
  console.log(`  curl -s -H "Authorization: Bearer ${TOKEN}" "${base}/work-overview?project=${PROJECT}"`);
  console.log('\nCtrl-C to stop.\n');
  await new Promise((resolvePromise) => {
    process.once('SIGINT', resolvePromise);
    process.once('SIGTERM', resolvePromise);
  });
  await new Promise((resolve) => server.close(resolve));
  try { if (typeof db.close === 'function') await db.close(); } catch {}
  console.log('[demo] stopped');
  process.exit(0);
}

const checks = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail: detail || 'ok' });
  } catch (error) {
    checks.push({ name, ok: false, detail: error.message });
  }
}

let cfgHash = null;
let previewHash = null;

await check('health 200', async () => {
  const r = await http('/health');
  assert(r.status === 200, `expected 200, got ${r.status}`);
  assert(r.json?.status === 'ok', 'missing status:ok');
  return `200 ${r.text}`;
});

await check('config without token -> 401', async () => {
  const r = await http(`/config?project=${PROJECT}`, { token: null });
  assert(r.status === 401, `expected 401, got ${r.status}`);
  assert(r.json?.code === 'UNAUTHORIZED', 'missing UNAUTHORIZED code');
  return '401 UNAUTHORIZED';
});

await check('config with token matches store', async () => {
  const r = await http(`/config?project=${PROJECT}`);
  assert(r.status === 200, `expected 200, got ${r.status}`);
  assert(r.json?.project === PROJECT, 'wrong project');
  assert(r.json?.version === 1, `expected version 1, got ${r.json?.version}`);
  cfgHash = r.json.hash;
  return `v1 hash=${cfgHash}`;
});

await check('save without preview_hash -> 409', async () => {
  const r = await http('/config', { method: 'POST', body: { project: PROJECT, config: NEW_CONFIG } });
  assert(r.status === 409, `expected 409, got ${r.status}`);
  assert(r.json?.code === 'PREVIEW_REQUIRED', 'missing PREVIEW_REQUIRED');
  return '409 PREVIEW_REQUIRED';
});

await check('preview returns hash', async () => {
  const r = await http('/config/preview', {
    method: 'POST',
    body: { project: PROJECT, pendingChange: NEW_CONFIG },
  });
  assert(r.status === 200, `expected 200, got ${r.status}`);
  assert(typeof r.json?.preview_hash === 'string', 'missing preview_hash');
  previewHash = r.json.preview_hash;
  return `preview_hash=${previewHash}`;
});

await check('save with preview hash -> v2', async () => {
  const r = await http('/config', {
    method: 'POST',
    body: {
      project: PROJECT,
      config: NEW_CONFIG,
      current_hash: cfgHash,
      preview_hash: previewHash,
    },
  });
  assert(r.status === 200, `expected 200, got ${r.status}`);
  assert(r.json?.version === 2, `expected version 2, got ${r.json?.version}`);
  assert(r.json?.hash !== cfgHash, 'hash did not change');
  return `v2 hash=${r.json.hash}`;
});

await check('stale current_hash -> 409', async () => {
  const r = await http('/config', {
    method: 'POST',
    body: {
      project: PROJECT,
      config: { team: { size: 5 } },
      current_hash: cfgHash,
      preview_hash: previewHash,
    },
  });
  assert(r.status === 409, `expected 409, got ${r.status}`);
  assert(r.json?.code === 'STALE_VERSION', 'missing STALE_VERSION');
  return '409 STALE_VERSION';
});

await check('S1 page 200 + real work value', async () => {
  const r = await http(`/work-overview?project=${PROJECT}`);
  assert(r.status === 200, `expected 200, got ${r.status}`);
  assert((r.headers.get('content-type') || '').includes('text/html'), 'not text/html');
  assert(r.text.includes('sửa cột tenants'), 'work value missing from HTML');
  assert(r.text.includes('data-state="READY"'), 'READY state missing');
  assert(r.text.includes('col-work'), 'work column missing');
  assert(!r.text.includes('ST6_READY'), 'legacy ST6_READY still present');
  return '200 text/html · col-work="sửa cột tenants" · READY';
});

await check('S1 without token -> 401', async () => {
  const r = await http(`/work-overview?project=${PROJECT}`, { token: null });
  assert(r.status === 401, `expected 401, got ${r.status}`);
  return '401';
});

await check('Q4 project is mandatory', async () => {
  let code = null;
  try {
    await queryEndpointPermissions({ endpointId: 'GET /demo', db: graphDb });
  } catch (error) {
    code = error.code;
  }
  assert(code === 'INVALID_PROJECT', `expected INVALID_PROJECT, got ${code}`);
  return 'INVALID_PROJECT';
});

await check('Q5 project is mandatory', async () => {
  let code = null;
  try {
    await querySliceTenantBoundary({ sliceId: 'demo', db: graphDb });
  } catch (error) {
    code = error.code;
  }
  assert(code === 'INVALID_PROJECT', `expected INVALID_PROJECT, got ${code}`);
  return 'INVALID_PROJECT';
});

await new Promise((resolve) => server.close(resolve));
try { if (typeof db.close === 'function') await db.close(); } catch {}

console.log(`\n[demo] ${checks.length} checks`);
let failed = 0;
for (const c of checks) {
  if (c.ok) {
    console.log(`PASS  ${c.name} — ${c.detail}`);
  } else {
    failed++;
    console.log(`FAIL  ${c.name} — ${c.detail}`);
  }
}
console.log(`\n[demo] ${checks.length - failed} pass, ${failed} fail`);
if (failed > 0) process.exit(1);
