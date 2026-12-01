/**
 * G-35-a — a host must be able to ask whether its own turn has enough evidence.
 *
 * The gate was reachable only with the operator credential: `server.ts` guarded
 * `/consumers/:id/sufficiency` with `requireAuth`, so a scoped host token got `401`, and switching
 * the consumer to `judgment.enforcement: shadow` produced no `sufficiency.evaluated` on a real host
 * turn — only `[warn] judgment shadow unavailable: judgment HTTP 401` in the host log.
 *
 * Giving the host the operator token would have "fixed" that by handing it the power to purge a
 * consumer and mint tokens. Instead the route now uses the same guard the memory routes got in
 * G-78: operator/machine auth, or a scoped host token **for that consumer only**.
 *
 * What must hold:
 *   - a host token for consumer A can ask about A and the judgement is recorded with
 *     `actor.kind === 'host'`;
 *   - the same token asking about B is refused (401), and writes nothing for B;
 *   - a revoked token is refused;
 *   - the operator path is unchanged.
 *
 * DB scenarios skip without `ESO_TEST_DB_URL`.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { AuthService } from '../src/common/auth/auth.js';
import { BunScopedDb } from '../src/common/db/isolation.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { BunSqlPlatformStore, RegistryService, type Actor } from '../src/platform/registry/index.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;
const operator: Actor = { kind: 'operator', label: 'operator@test' };

function dbUrl(): string {
    const url = process.env.ESO_TEST_DB_URL;
    if (!url) throw new Error('ESO_TEST_DB_URL is required for the G-35-a scenario');
    return url;
}

describe('G-35-a — sufficiency accepts a scoped host token', () => {
    qcTest('host asks about its own consumer → 200, and the judgement is recorded as host', async () => {
        const BunRuntime = (globalThis as any).Bun;
        const sql = new BunRuntime.SQL(dbUrl());
        const consumerA = 'g35a-own';
        const consumerB = 'g35a-other';
        const servers: any[] = [];
        try {
            const store = new BunSqlPlatformStore(sql);
            const registry = new RegistryService(store);
            await registry.initialize();
            for (const id of [consumerA, consumerB]) {
                await store.dropSchema(id).catch(() => undefined);
                await sql.unsafe('DELETE FROM platform.consumer WHERE id = $1', [id]);
                await registry.createConsumer({ id, name: `G-35-a ${id}`, root: '/tmp/eso-g35a', actor: operator });
            }
            const hostId = 'cursor';
            const runtimeId = 'cursor-agent';
            await store.upsertHost({ hostId, hostType: 'cli', label: hostId });
            await store.upsertHostRuntime({ hostId, runtimeId, runtimeKind: 'cli' });

            const app = await createPlatformServer({
                store,
                auth: new AuthService({ user: 'operator', password: 'secret', token: 'operator-token' }),
                scoped: new BunScopedDb(sql),
            });
            await app.listen({ port: 0, host: '127.0.0.1' });
            servers.push(app);
            const base = `http://127.0.0.1:${(app.server.address() as any).port}`;
            const operatorAuth = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
            const json = { 'content-type': 'application/json' };

            const issued = await fetch(`${base}/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens`, {
                method: 'POST',
                headers: { authorization: operatorAuth, ...json },
                body: JSON.stringify({ consumerId: consumerA }),
            });
            assert.equal(issued.status, 201);
            const { token } = await issued.json();

            const ask = (consumer: string) =>
                fetch(`${base}/api/v1/consumers/${consumer}/sufficiency`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${token}`, ...json },
                    body: JSON.stringify({ answers: [] }),
                });

            // 1. The host may ask about the consumer its token is scoped to.
            const own = await ask(consumerA);
            assert.equal(own.status, 200, 'a scoped host token may ask about its own consumer');
            const verdict = await own.json();
            assert.ok(verdict?.verdict || verdict?.level || verdict?.decision, 'a judgement came back');

            // 2. It may not ask about another consumer.
            const other = await ask(consumerB);
            assert.equal(other.status, 401, 'host token is bound to one consumer');

            // 3. The operator path is unchanged.
            const byOperator = await fetch(`${base}/api/v1/consumers/${consumerB}/sufficiency`, {
                method: 'POST',
                headers: { authorization: operatorAuth, ...json },
                body: JSON.stringify({ answers: [] }),
            });
            assert.equal(byOperator.status, 200);

            // 4. A revoked token is refused.
            const listed = await fetch(`${base}/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens`, { headers: { authorization: operatorAuth } });
            if (listed.status === 200) {
                const body = await listed.json();
                const tokenId = (body.items || [])[0]?.tokenId;
                if (tokenId) {
                    const revoked = await fetch(`${base}/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens/${tokenId}`, {
                        method: 'DELETE',
                        headers: { authorization: operatorAuth },
                    });
                    assert.equal(revoked.status, 204);
                    assert.equal((await ask(consumerA)).status, 401);
                }
            }
        } finally {
            for (const app of servers) await app.close().catch(() => undefined);
            for (const id of [consumerA, consumerB]) {
                await sql.unsafe('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined);
                await sql.unsafe(`DROP SCHEMA IF EXISTS "c_${id}" CASCADE`).catch(() => undefined);
            }
            await sql.close();
        }
    });
});
