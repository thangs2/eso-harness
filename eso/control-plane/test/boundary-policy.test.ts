import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { BoundaryPolicyService, DEFAULT_POLICIES } from '../src/modules/boundaries/boundary-policy.service.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'eso-boundary-'));
    roots.push(root);
    mkdirSync(join(root, '.harness'), { recursive: true });
    writeFileSync(join(root, '.harness', 'config.json'), JSON.stringify({ profile: { canonical: { agents: 'agents', harness: '.harness' }, observation: { consent: true } } }));
    const record: any = { id: 'boundary-consumer', name: 'Boundary', root, sdlcRoot: 'sdlc', schemaName: 'c_boundary', status: 'ready', version: 1, storageMode: 'schema', materializedHash: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    const store: any = {
        getConsumer: async (id: string) => id === record.id ? record : null,
        listConsumers: async () => [record],
        appendEvent: async (event: any) => event,
        setMaterializedHash: async (_id: string, hash: string) => { record.materializedHash = hash; return record; },
        setStatus: async (_id: string, status: string) => { record.status = status; return record; },
        transaction: async (fn: any) => fn({ updateConsumer: async (_id: string, patch: any) => { Object.assign(record, patch); return record; }, appendEvent: async (event: any) => event }),
    };
    return { store, root, service: new BoundaryPolicyService(store) };
}

describe('boundary policy + grants', () => {
    it('returns defaults, saves CRUD policy and projects folder-policy.json', async () => {
        const { service, root } = await fixture();
        const initial = await service.get('boundary-consumer');
        assert.equal(initial.defaults, true);
        assert.equal(initial.policies.length, DEFAULT_POLICIES.length);
        const policies = initial.policies.map((policy) => policy.id === 'default-sdlc'
            ? { ...policy, write: 'gated' as const }
            : policy);
        const saved = await service.save('boundary-consumer', policies, { kind: 'operator', label: 'operator@test' });
        assert.equal(saved.defaults, false);
        assert.equal(saved.policies.find((policy) => policy.id === 'default-sdlc')?.write, 'gated');
        const projected = JSON.parse(readFileSync(join(root, '.harness', 'policy', 'folder-policy.json'), 'utf8'));
        assert.equal(projected.policies.find((policy: any) => policy.id === 'default-sdlc').write, 'gated');
    });

    it('creates single-use write grant with 15m TTL and revokes it', async () => {
        const { service, root } = await fixture();
        const grant = await service.createGrant('boundary-consumer', {
            kind: 'write', targetPrefix: 'data-lake/**', purpose: 'test', ttlMs: 15 * 60_000,
        }, { kind: 'operator', label: 'operator@test' });
        assert.equal(grant.kind, 'write');
        assert.equal(grant.mode, 'once');
        assert.ok(grant.expiresAt);
        assert.ok(existsSync(join(root, '.harness', 'policy', 'grants.json')));
        const listed = await service.get('boundary-consumer');
        assert.equal(listed.grants.length, 1);
        await service.revokeGrant('boundary-consumer', grant.grantId, { kind: 'operator', label: 'operator@test' });
        const after = await service.get('boundary-consumer');
        assert.equal(after.grants.length, 0);
    });

    it('rejects reusable write grant and invalid TTL', async () => {
        const { service } = await fixture();
        await assert.rejects(service.createGrant('boundary-consumer', { kind: 'write', targetPrefix: 'x', mode: 'always' }, { kind: 'operator' }), (error: any) => /always/.test(String(error.detail)));
        await assert.rejects(service.createGrant('boundary-consumer', { kind: 'write', targetPrefix: 'x', ttlMs: 99_999_999 }, { kind: 'operator' }), (error: any) => /TTL/.test(String(error.detail)));
    });

    it('seeds missing policy for fleet rollout and is idempotent', async () => {
        const { service, root } = await fixture();
        const first = await service.ensureSeed('boundary-consumer');
        assert.equal(first.seeded, true);
        assert.equal(existsSync(join(root, '.harness', 'policy', 'folder-policy.json')), true);
        const second = await service.ensureSeed('boundary-consumer');
        assert.equal(second.seeded, false);
        const rollout = await service.rollout({ kind: 'operator', label: 'operator@test' });
        assert.equal(rollout.consumers >= 1, true);
        assert.equal(rollout.results.some((item) => item.consumerId === 'boundary-consumer'), true);
    });

    it('allows always read grant without expiry and rejects bad policy', async () => {
        const { service } = await fixture();
        const grant = await service.createGrant('boundary-consumer', { kind: 'read', targetPrefix: '/tmp/shared', mode: 'always' }, { kind: 'operator' });
        assert.equal(grant.expiresAt, null);
        await assert.rejects(service.save('boundary-consumer', [{ path: '', pathType: 'glob', read: 'allow', write: 'deny', index: false, priority: 1 }], { kind: 'operator' }), (error: any) => /path/.test(String(error.detail)));
    });
});
