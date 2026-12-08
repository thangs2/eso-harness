/**
 * Phase 3 Wave 2 parity: hosts, plugins/config, provisioning/setup, consumers, and the
 * scoped `/api/v1/c/:consumer/*` wildcard (all five methods).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { testConsumerId } from './helpers/pg-test-db.js';
import { PgPoolService } from '../src/common/infrastructure/persistence/pg-pool.service.js';
import { PgSqlRunner } from '../src/common/infrastructure/persistence/pg-sql-runner.js';
import { PgPlatformStore } from '../src/platform/registry/store.js';
import { PgScopedDb } from '../src/common/db/isolation.js';
import { RegistryService } from '../src/platform/registry/index.js';
import { HostTokenService } from '../src/common/auth/host-token.service.js';
import { PgHostTokenRepository } from '../src/common/infrastructure/persistence/repositories/pg-host-token.repository.js';
import { AuthService } from '../src/common/auth/auth.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { createPlatformControlPlane } from '../src/main.js';
import { ensureMemorySchema } from '../src/modules/store/postgres.store.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;
const HOST = 'wave2-host';
const RUNTIME = 'wave2-runtime';

async function read(response: Response) {
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    return { status: response.status, body, text, headers: response.headers };
}

qcTest('Wave 2 hosts/plugins/config/consumers parity and wildcard scope', async () => {
    const pool = new PgPoolService();
    const runner = new PgSqlRunner(pool.getPool());
    const store = new PgPlatformStore(runner);
    await store.ensurePlatformSchema();
    const registry = new RegistryService(store);
    await registry.initialize();
    const id = testConsumerId('wave2');
    const other = testConsumerId('wave2b');
    const root = mkdtempSync(join(tmpdir(), 'eso-wave2-'));
    for (const consumer of [id, other]) {
        await store.dropSchema(consumer).catch(() => undefined);
        await runner.query('DELETE FROM platform.consumer WHERE id = $1', [consumer]);
        await registry.createConsumer({ id: consumer, name: consumer, root, actor: { kind: 'operator', label: 'wave2@test' } });
        await store.ensureKnowledgeSchema(consumer);
        await ensureMemorySchema(new PgScopedDb(runner), consumer);
    }
    await store.upsertHost({ hostId: HOST, hostType: 'cli', label: HOST });
    await store.upsertHostRuntime({ hostId: HOST, runtimeId: RUNTIME, runtimeKind: 'cli' });
    const hostTokens = new HostTokenService(new PgHostTokenRepository(pool));
    const issued = await hostTokens.issue(HOST, RUNTIME, id);

    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
    let oracle: any;
    let platform: any;
    try {
        oracle = await createPlatformServer({
            store,
            auth: new AuthService({ user: 'operator', password: 'secret', token: 'operator-token' }),
            scoped: new PgScopedDb(runner),
        });
        await oracle.listen({ port: 0, host: '127.0.0.1' });
        platform = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 'operator-token' } });
        await platform.listen({ port: 0, host: '127.0.0.1' });
        const oracleBase = `http://127.0.0.1:${oracle.server.address().port}`;
        const platformBase = `http://127.0.0.1:${platform.getHttpServer().address().port}`;

        for (const path of [
            '/api/v1/hosts',
            '/api/v1/host-runtimes',
            '/api/v1/plugins',
            '/api/v1/packaging/report',
            '/api/v1/self-upgrade/proposals',
            '/api/v1/consumers',
            `/api/v1/consumers/${id}`,
            `/api/v1/consumers/${id}/profile`,
            `/api/v1/consumers/${id}/stack-versions`,
            `/api/v1/consumers/${id}/mcp`,
            `/api/v1/consumers/${id}/plugins`,
            `/api/v1/consumers/${id}/provider-records`,
            `/api/v1/consumers/${id}/config/preview`,
            `/api/v1/consumers/${id}/hosts`,
            `/api/v1/consumers/${id}/worker-placement`,
            `/api/v1/consumers/${id}/setup`,
        ]) {
            const left = await read(await fetch(oracleBase + path, { headers: { authorization: basic } }));
            const right = await read(await fetch(platformBase + path, { headers: { authorization: basic } }));
            assert.equal(right.status, left.status, `${path}: ${left.status} vs ${right.status}; ${right.text.slice(0, 120)}`);
        }

        const runtimesO = await read(await fetch(oracleBase + '/api/v1/host-runtimes', { headers: { authorization: basic } }));
        const runtimesP = await read(await fetch(platformBase + '/api/v1/host-runtimes', { headers: { authorization: basic } }));
        assert.deepEqual(runtimesP.body, runtimesO.body, 'host-runtimes payload parity');

        // BUG-38 — failed canonical provisioning must roll back the registry row and schema.
        const bad = `bad-${Date.now().toString(36)}`;
        const badBody = JSON.stringify({ id: bad, name: bad, root: '/tmp/eso-no-such-root', profile: { canonical: {} } });
        for (const base of [oracleBase, platformBase]) {
            const response = await read(await fetch(base + '/api/v1/consumers', {
                method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: badBody,
            }));
            assert.notEqual(response.status, 201, `canonical failure must not be 201 (${base})`);
        }
        const badRow = await runner.query('SELECT id FROM platform.consumer WHERE id = $1', [bad]);
        assert.deepEqual(badRow, [], 'failed canonical create must leave no consumer row');
        const retry = await read(await fetch(platformBase + '/api/v1/consumers', {
            method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' },
            body: JSON.stringify({ id: bad, name: bad, root, profile: { canonical: {} } }),
        }));
        assert.equal(retry.status, 201, 'retry after rollback must create, not 409');
        await store.dropSchema(bad).catch(() => undefined);
        await runner.query('DELETE FROM platform.consumer WHERE id = $1', [bad]).catch(() => undefined);

        const snapshotPath = `/api/v1/consumers/${id}/config-snapshot?runtimeKey=${HOST}:${RUNTIME}`;
        const snapshotO = await read(await fetch(oracleBase + snapshotPath, { headers: { authorization: `Bearer ${issued.token}` } }));
        const snapshotP = await read(await fetch(platformBase + snapshotPath, { headers: { authorization: `Bearer ${issued.token}` } }));
        assert.equal(snapshotP.status, snapshotO.status);
        assert.equal(snapshotP.status, 200);
        assert.equal(snapshotP.headers.get('cache-control'), 'no-cache');
        assert.equal(snapshotP.headers.get('etag'), snapshotO.headers.get('etag'));
        const cached = await read(await fetch(platformBase + snapshotPath, {
            headers: { authorization: `Bearer ${issued.token}`, 'if-none-match': snapshotP.headers.get('etag')! },
        }));
        assert.equal(cached.status, 304);
        const cross = await read(await fetch(platformBase + `/api/v1/consumers/${other}/config-snapshot?runtimeKey=${HOST}:${RUNTIME}`, {
            headers: { authorization: `Bearer ${issued.token}` },
        }));
        assert.equal(cross.status, 401);
        assert.equal(cross.body.code, 'AUTH_INVALID');

        // Mutating Wave 2: token issue/revoke, host sync, capability, lifecycle, config, stack versions.
        const tokenIssue = { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ consumerId: id }) } as RequestInit;
        const tokenO = await read(await fetch(`${oracleBase}/api/v1/hosts/${HOST}/runtimes/${RUNTIME}/tokens`, tokenIssue));
        const tokenP = await read(await fetch(`${platformBase}/api/v1/hosts/${HOST}/runtimes/${RUNTIME}/tokens`, tokenIssue));
        assert.equal(tokenP.status, tokenO.status);
        assert.equal(tokenP.status, 201);
        const revokeO = await fetch(`${oracleBase}/api/v1/hosts/${HOST}/runtimes/${RUNTIME}/tokens/${tokenO.body.tokenId}`, { method: 'DELETE', headers: { authorization: basic } });
        const revokeP = await fetch(`${platformBase}/api/v1/hosts/${HOST}/runtimes/${RUNTIME}/tokens/${tokenP.body.tokenId}`, { method: 'DELETE', headers: { authorization: basic } });
        assert.equal(revokeO.status, 204);
        assert.equal(revokeP.status, 204);

        const stack = await read(await fetch(`${platformBase}/api/v1/consumers/${other}/stack-versions`, { headers: { authorization: basic } }));
        const stackBody = JSON.stringify({ baseVersion: stack.body.version, versions: [{ version: 1, status: 'published', layers: [] }] });
        const stackO = await read(await fetch(`${oracleBase}/api/v1/consumers/${id}/stack-versions`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: stackBody }));
        const stackP = await read(await fetch(`${platformBase}/api/v1/consumers/${other}/stack-versions`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: stackBody }));
        assert.equal(stackP.status, stackO.status);
        const published = stackP.body.versions.find((version: any) => version.status === 'published');
        assert.ok(published?.publishedAt, 'platform must set publishedAt for published stack versions');
        const stale = await read(await fetch(`${platformBase}/api/v1/consumers/${other}/stack-versions`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ baseVersion: '999', versions: [] }) }));
        assert.equal(stale.status, 409);

        // Provision / setup / update / lifecycle / purge on the spare consumer.
        const provision = await read(await fetch(`${platformBase}/api/v1/consumers/${other}/provision`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: '{}' }));
        assert.equal(provision.status, 200, `provision status ${provision.status}`);
        const setup = await read(await fetch(`${platformBase}/api/v1/consumers/${other}/setup`, { headers: { authorization: basic } }));
        assert.equal(setup.status, 200, `setup status ${setup.status}`);
        const current = await read(await fetch(`${platformBase}/api/v1/consumers/${other}`, { headers: { authorization: basic } }));
        const update = await read(await fetch(`${platformBase}/api/v1/consumers/${other}`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ expected_version: current.body.version }) }));
        assert.ok([200, 409].includes(update.status), `update status ${update.status}`);

        for (const action of ['retire', 'reactivate', 'delete', 'restore', 'delete']) {
            const response = await fetch(`${platformBase}/api/v1/consumers/${other}/${action}`, { method: 'POST', headers: { authorization: basic } });
            assert.equal(response.status, 200, `${action} status ${response.status}`);
        }
        const purge = await fetch(`${platformBase}/api/v1/consumers/${other}/purge`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ confirm_id: other }) });
        assert.equal(purge.status, 200, `purge status ${purge.status}`);

        // Hosts: put host/runtime, heartbeat, sync, capability.
        const hostBody = JSON.stringify({ hostType: 'cli', label: HOST });
        const runtimeBody = JSON.stringify({ runtimeKind: 'cli', models: [], defaultModel: '', leadEligible: false });
        for (const [method, path, body] of [
            ['PUT', `/api/v1/hosts/${HOST}`, hostBody],
            ['PUT', `/api/v1/hosts/${HOST}/runtimes/${RUNTIME}`, runtimeBody],
            ['POST', `/api/v1/hosts/${HOST}/runtimes/${RUNTIME}/heartbeat`, '{}'],
            ['POST', `/api/v1/consumers/${id}/hosts/sync`, JSON.stringify({ root })],
            ['POST', `/api/v1/consumers/${id}/hosts/${HOST}/capability`, JSON.stringify({ schemaVersion: 1, host: { id: HOST, runtime: RUNTIME }, probes: [] })],
        ] as const) {
            const left = await read(await fetch(oracleBase + path, { method, headers: { authorization: basic, 'content-type': 'application/json' }, body }));
            const right = await read(await fetch(platformBase + path, { method, headers: { authorization: basic, 'content-type': 'application/json' }, body }));
            assert.equal(right.status, left.status, `${method} ${path}: ${left.status} vs ${right.status}`);
        }

        const capGetO = await read(await fetch(`${oracleBase}/api/v1/consumers/${id}/hosts/${HOST}/capability`, { headers: { authorization: basic } }));
        const capGetP = await read(await fetch(`${platformBase}/api/v1/consumers/${id}/hosts/${HOST}/capability`, { headers: { authorization: basic } }));
        assert.equal(capGetP.status, capGetO.status);
        assert.deepEqual(capGetP.body, capGetO.body);

        // Config preview/save.
        const preview = await read(await fetch(`${platformBase}/api/v1/consumers/${id}/config/preview`, { headers: { authorization: basic } }));
        const saved = await read(await fetch(`${platformBase}/api/v1/consumers/${id}/config`, {
            method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' },
            body: JSON.stringify({ hash: preview.body.hash, config: { version: 2 } }),
        }));
        assert.equal(saved.status, 200, `config save status ${saved.status}`);

        // Plugin create/delete parity (unique id; best-effort cleanup).
        const pluginId = `parity-plugin-${Date.now().toString(36)}`;
        const pluginBody = JSON.stringify({ id: pluginId, label: pluginId, type: 'cli', version: '0.0.1' });
        const pluginO = await read(await fetch(`${oracleBase}/api/v1/plugins`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: pluginBody }));
        const pluginP = await read(await fetch(`${platformBase}/api/v1/plugins`, { method: 'POST', headers: { authorization: basic, 'content-type': 'application/json' }, body: pluginBody }));
        assert.equal(pluginP.status, pluginO.status);
        const pluginPutO = await fetch(`${oracleBase}/api/v1/consumers/${id}/plugins/${pluginId}`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
        const pluginPutP = await fetch(`${platformBase}/api/v1/consumers/${id}/plugins/${pluginId}`, { method: 'PUT', headers: { authorization: basic, 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
        assert.equal(pluginPutP.status, pluginPutO.status);
        await fetch(`${oracleBase}/api/v1/plugins/${pluginId}`, { method: 'DELETE', headers: { authorization: basic } });
        await fetch(`${platformBase}/api/v1/plugins/${pluginId}`, { method: 'DELETE', headers: { authorization: basic } });

        for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
            const init: RequestInit = { method, headers: { authorization: basic } };
            if (method !== 'GET' && method !== 'DELETE') {
                init.headers = { ...init.headers, 'content-type': 'application/json' };
                init.body = '{}';
            }
            const left = await read(await fetch(`${oracleBase}/api/v1/c/${id}/probe`, init));
            const right = await read(await fetch(`${platformBase}/api/v1/c/${id}/probe`, init));
            assert.equal(right.status, left.status, `wildcard ${method}: ${left.status} vs ${right.status}`);
            assert.deepEqual(right.body, { consumer: id, searchPath: `c_${id}`, ok: true });
        }
    } finally {
        try { await platform?.close(); } catch {}
        try { await oracle?.close(); } catch {}
        try {
            for (const consumer of [id, other]) {
                await store.dropSchema(consumer).catch(() => undefined);
                await runner.query('DELETE FROM platform.consumer WHERE id = $1', [consumer]).catch(() => undefined);
            }
            await pool.onModuleDestroy();
            rmSync(root, { recursive: true, force: true });
        } catch {}
    }
});
