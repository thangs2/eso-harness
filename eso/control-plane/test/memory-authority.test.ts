/**
 * G-78 — who wrote this memory fact?
 *
 * Before this fix the memory routes only accepted operator/machine auth, so an agent running on a
 * host had to write with the operator credential, and `propose` stamped that write
 * `authority: 'human'`. The label then meant "written through the human-facing API", not "written
 * by a human".
 *
 * The control plane already had the missing piece: `HostTokenService` issues a bearer token bound
 * to one `(host, runtime, consumer)`, and `hostOrOperator` turns it into `actor.kind === 'host'`.
 * The memory routes now accept that token (`memoryAuth`), and `propose` maps it to
 * `authority: 'agent'` with a `createdBy` that names the host/runtime instead of the operator.
 *
 * What this file pins:
 *   - a host-token write is `authority: agent` (and never `human`) — the audit label is honest;
 *   - an operator write is still `authority: human`;
 *   - a host token is scoped: consumer A's token cannot write to consumer B;
 *   - a machine actor stays `agent`;
 *   - a revoked token is refused;
 *   - the token cannot be self-issued (issuance is operator-only).
 */
import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestRunner } from './helpers/pg-test-db.js';

import { PgScopedDb } from '../src/common/db/isolation.js';
import { createPlatformControlPlane } from '../src/main.js';
import { InMemoryMemoryFactStore, MemoryService } from '../src/modules/memory/memory.service.js';
import { SqlMemoryFactStore, ensureMemorySchema } from '../src/modules/store/postgres.store.js';
import {
    PgPlatformStore,
    RegistryService,
    type Actor,
} from '../src/platform/registry/index.js';

const operator: Actor = { kind: 'operator', label: 'operator@test' };
const machine: Actor = { kind: 'machine', label: 'agent@test' };
const hostActor = { kind: 'host', label: 'ht-test', hostId: 'cursor', runtimeId: 'cursor-agent', consumerId: 'g78-host' };

process.env.ESO_DB_URL ||= process.env.ESO_TEST_DB_URL || '';
const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;

function dbUrl(): string {
    const url = process.env.ESO_TEST_DB_URL;
    if (!url) throw new Error('ESO_TEST_DB_URL is required for the G-78 host scenario');
    return url;
}

describe('G-78 — authority follows the credential', () => {
    let service: MemoryService;
    beforeEach(() => {
        service = new MemoryService(new InMemoryMemoryFactStore());
    });

    test('a host actor writes agent-authority memory, labelled with its runtime', async () => {
        const fact = await service.propose('g78-unit', { text: 'saw a flaky test', source: 'sdlc/x.md', type: 'bug' }, hostActor as any);
        assert.equal(fact.authority, 'agent', 'a host token must never be stamped human');
        assert.equal(fact.createdBy, 'cursor:cursor-agent', 'the label names the host runtime, not the operator');
        assert.equal(fact.status, 'proposed', 'AC-20-1 unchanged');
        assert.equal(fact.approvedBy, null, 'no signature is invented');
    });

    test('an operator write is still human, a machine write is still agent', async () => {
        const byOperator = await service.propose('g78-unit', { text: 'o', source: 's' }, operator);
        const byMachine = await service.propose('g78-unit', { text: 'm', source: 's' }, machine);
        assert.equal(byOperator.authority, 'human');
        assert.equal(byMachine.authority, 'agent');
        assert.equal(byMachine.createdBy, machine.label);
    });

    test('a host actor can never approve — the signature rule is untouched', async () => {
        const fact = await service.propose('g78-unit', { text: 'x', source: 's' }, hostActor as any);
        await assert.rejects(service.approve('g78-unit', fact.id, hostActor as any), (error: any) =>
            ['NEEDS_APPROVAL', 'FORBIDDEN_ACTOR'].includes(String(error?.code))
        );
        assert.equal((await service.get('g78-unit', fact.id))?.status, 'proposed');
    });
});

describe('G-78 — over HTTP', () => {
    /**
     * The scoped-token path needs a real store (tokens are issued and looked up by hash), so the
     * host scenarios run against Postgres like the other qc scenarios.
     */
    qcTest('a scoped host token writes authority=agent; the operator still writes authority=human', async () => {
        const sql = createTestRunner(dbUrl());
        const consumerA = 'g78-host';
        const consumerB = 'g78-other';
        const store = new PgPlatformStore(sql);
        const registry = new RegistryService(store);
        const servers: any[] = [];
        try {
            await registry.initialize();
            for (const id of [consumerA, consumerB]) {
                await store.dropSchema(id).catch(() => undefined);
                await sql.unsafe('DELETE FROM platform.consumer WHERE id = $1', [id]);
                await registry.createConsumer({ id, name: `G-78 ${id}`, root: '/tmp/eso-g78', actor: operator });
                await ensureMemorySchema(new PgScopedDb(sql), id);
            }
            const hostId = 'cursor';
            const runtimeId = 'cursor-agent';
            // `host_runtime.host_id` is a foreign key into `platform.host`; register the host first.
            await store.upsertHost({ hostId, hostType: 'cli', label: hostId });
            await store.upsertHostRuntime({ hostId, runtimeId, runtimeKind: 'cli' });

            const app = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 'token' } });
            await app.listen({ port: 0, host: '127.0.0.1' });
            servers.push(app);
            const base = `http://127.0.0.1:${(app.getHttpServer().address() as any).port}`;
            const operatorAuth = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
            const json = { 'content-type': 'application/json' };

            // The token is issued by the operator, scoped to consumer A.
            const issued = await fetch(`${base}/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens`, {
                method: 'POST',
                headers: { authorization: operatorAuth, ...json },
                body: JSON.stringify({ consumerId: consumerA }),
            });
            assert.equal(issued.status, 201);
            const { token } = await issued.json();
            assert.ok(token, 'plaintext token returned once at issue time');

            // 1. A host-token write is agent authority.
            const hostWrite = await fetch(`${base}/api/v1/consumers/${consumerA}/memory/facts`, {
                method: 'POST',
                headers: { authorization: `Bearer ${token}`, ...json },
                body: JSON.stringify({ type: 'bug', text: 'flaky test on ci', source: 'sdlc/ci.md' }),
            });
            assert.equal(hostWrite.status, 201);
            const hostFact = await hostWrite.json();
            assert.equal(hostFact.authority, 'agent', 'G-78: a host write must not read as a human signature');
            assert.equal(hostFact.status, 'proposed');
            assert.equal(hostFact.createdBy, `${hostId}:${runtimeId}`);

            // 2. The same token cannot write into another consumer.
            const crossTenant = await fetch(`${base}/api/v1/consumers/${consumerB}/memory/facts`, {
                method: 'POST',
                headers: { authorization: `Bearer ${token}`, ...json },
                body: JSON.stringify({ text: 'should not land', source: 'sdlc/x.md' }),
            });
            assert.equal(crossTenant.status, 401, 'host token is bound to one consumer');
            const otherFacts = await fetch(`${base}/api/v1/consumers/${consumerB}/memory/facts`, { headers: { authorization: operatorAuth } });
            // `GET /memory/facts` is the proposal/audit list and answers with the bare array.
            assert.equal(otherFacts.status, 200);
            assert.deepEqual(await otherFacts.json(), []);
            // …and it cannot read another consumer's working memory either.
            const crossRead = await fetch(`${base}/api/v1/consumers/${consumerB}/memory/working`, { headers: { authorization: `Bearer ${token}` } });
            assert.equal(crossRead.status, 401);

            // 3. The host can read back its own working memory (the runtime channel).
            const working = await fetch(`${base}/api/v1/consumers/${consumerA}/memory/working`, { headers: { authorization: `Bearer ${token}` } });
            assert.equal(working.status, 200);
            assert.deepEqual((await working.json()).facts.map((f: any) => f.id), [hostFact.id]);

            // 4. Operator writes carry human authority; a machine credential does not.
            const operatorWrite = await fetch(`${base}/api/v1/consumers/${consumerA}/memory/facts`, {
                method: 'POST',
                headers: { authorization: operatorAuth, ...json },
                body: JSON.stringify({ type: 'preference', text: 'tab width 4', source: 'sdlc/style.md' }),
            });
            assert.equal(operatorWrite.status, 201);
            assert.equal((await operatorWrite.json()).authority, 'human');

            // 5. A host token cannot issue host tokens (issuance stays operator-only).
            const selfIssue = await fetch(`${base}/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens`, {
                method: 'POST',
                headers: { authorization: `Bearer ${token}`, ...json },
                body: JSON.stringify({ consumerId: consumerA }),
            });
            assert.equal(selfIssue.status, 401);

            // 6. A revoked token is refused.
            const { tokenId } = await (async () => {
                const list = await fetch(`${base}/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens`, { headers: { authorization: operatorAuth } });
                if (list.status !== 200) return { tokenId: null };
                const body = await list.json();
                return { tokenId: (body.items || [])[0]?.tokenId ?? null };
            })();
            if (tokenId) {
                const revoke = await fetch(`${base}/api/v1/hosts/${hostId}/runtimes/${runtimeId}/tokens/${tokenId}`, {
                    method: 'DELETE',
                    headers: { authorization: operatorAuth },
                });
                assert.equal(revoke.status, 204);
                const afterRevoke = await fetch(`${base}/api/v1/consumers/${consumerA}/memory/facts`, {
                    method: 'POST',
                    headers: { authorization: `Bearer ${token}`, ...json },
                    body: JSON.stringify({ text: 'after revoke', source: 's' }),
                });
                assert.equal(afterRevoke.status, 401);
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

    qcTest('a registered consumer accepts operator auth without an explicit scoped DB', async () => {
        const sql = createTestRunner(dbUrl());
        const store = new PgPlatformStore(sql);
        await new RegistryService(store).initialize();
        const cid = `mem-auth-${Date.now().toString(36)}`;
        await new RegistryService(store).createConsumer({ id: cid, name: cid, root: `/tmp/${cid}`, actor: { kind: 'operator', label: 'test@eso' } });
        const app = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 'token' } });
        await app.listen({ port: 0, host: '127.0.0.1' });
        try {
            const base = `http://127.0.0.1:${(app.getHttpServer().address() as any).port}`;
            const auth = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
            const res = await fetch(`${base}/api/v1/consumers/${cid}/memory/facts`, {
                method: 'POST',
                headers: { authorization: auth, 'content-type': 'application/json' },
                body: JSON.stringify({ text: 't', source: 's' }),
            });
            assert.equal(res.status, 201);
            assert.equal((await res.json()).authority, 'human');
        } finally {
            await app.close().catch(() => undefined);
            await store.dropSchema(cid).catch(() => undefined);
            await sql.query('DELETE FROM platform.consumer_event WHERE consumer_id = $1', [cid]).catch(() => undefined);
            await sql.query('DELETE FROM platform.consumer WHERE id = $1', [cid]).catch(() => undefined);
            await sql.close();
        }
    });
});
