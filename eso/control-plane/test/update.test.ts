import { InMemoryRegistryRepo } from './helpers/in-memory-registry.repo.js';
/**
 * L4.1 — update profile + version.
 * RED names are pinned by sdlc/10.test/98..101.
 */
import { describe, test } from 'node:test';
import { createTestRunner } from './helpers/pg-test-db.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    PgPlatformStore,
    RegistryService,
    type Actor,
} from '../src/platform/registry/index.js';
import { RegistrationService } from '../src/modules/consumers/registration/registration.service.js';
import { UpdateConsumerService } from '../src/modules/consumers/update/update.service.js';

// DB-backed tdd-qc scenarios are explicitly skipped when ESO_TEST_DB_URL is absent.
const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;

const actor: Actor = { kind: 'operator', label: 'operator@test' };

function tempRoot(): string {
    return mkdtempSync(join(tmpdir(), 'eso-l41-'));
}

function dbUrl(): string {
    const url = process.env.ESO_TEST_DB_URL;
    if (!url) throw new Error('ESO_TEST_DB_URL is required for the L4.1 qc scenario');
    return url;
}

async function cleanup(sql: any, id: string): Promise<void> {
    await sql.unsafe('DELETE FROM platform.consumer_event WHERE consumer_id = $1', [id]);
    await sql.unsafe('DELETE FROM platform.consumer WHERE id = $1', [id]);
    await sql.unsafe(`DROP SCHEMA IF EXISTS "c_${id}" CASCADE`);
}

async function fixture(): Promise<{
    store: InMemoryRegistryRepo;
    update: UpdateConsumerService;
    dir: string;
}> {
    const store = new InMemoryRegistryRepo();
    const registry = new RegistryService(store);
    await registry.initialize();
    const dir = tempRoot();
    await new RegistrationService(registry, store).register({
        id: 'update-acme',
        name: 'Update Acme',
        root: dir,
        profile: { recipe: 'pro', hostProfile: 'cursor' },
        actor,
    });
    return { store, update: new UpdateConsumerService(store), dir };
}

describe('L4.1 — update profile + version', () => {
    test('SCN-06-1 · AC-06-1 — Update profile + version · tdd-unit', async () => {
        const { store, update, dir } = await fixture();
        try {
            const before = await store.getConsumer('update-acme');
            const result = await update.update('update-acme', {
                expected_version: 1,
                profile: { recipe: 'lite', hostProfile: 'agents' },
                zones: [{ name: 'agent', path: 'src' }],
                actor,
            });

            assert.equal(result.consumer.version, 2);
            assert.equal(result.consumer.status, 'ready');
            assert.notEqual(result.consumer.materializedHash, before?.materializedHash);
            assert.equal(result.consumer.materializedHash?.length, 64);

            const file = JSON.parse(readFileSync(join(dir, '.harness', 'config.json'), 'utf8'));
            assert.equal(file.profile.recipe, 'lite');
            assert.equal(file.zones[0].name, 'agent');
            assert.equal(file.hash, result.consumer.materializedHash);

            const events = await store.listEvents('update-acme');
            assert.deepEqual(events.map((e) => e.eventType).sort(), ['created', 'updated']);
            assert.equal(events.find((e) => e.eventType === 'updated')?.detail.version, 2);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('SCN-06-1 · AC-06-1 — Update profile + version · tdd-impl', async () => {
        const { store, update, dir } = await fixture();
        try {
            await update.update('update-acme', { expected_version: 1, profile: { recipe: 'lite' }, actor });
            const atV2 = await store.getConsumer('update-acme');

            await assert.rejects(
                update.update('update-acme', { expected_version: 1, profile: { recipe: 'pro' }, actor }),
                (error: any) => error.code === 'STALE_VERSION'
            );
            const afterStale = await store.getConsumer('update-acme');
            assert.equal(afterStale?.version, 2);
            assert.equal(afterStale?.materializedHash, atV2?.materializedHash);

            await assert.rejects(
                update.update('update-acme', {
                    id: 'another-id',
                    expected_version: 2,
                    profile: { recipe: 'pro' },
                    actor,
                }),
                (error: any) => error.code === 'INVALID_CONSUMER_ID'
            );
            assert.equal((await store.getConsumer('update-acme'))?.version, 2);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('SCN-06-1 · AC-06-1 — Update profile + version · tdd-coverage', async () => {
        const { store, update, dir } = await fixture();
        try {
            // Missing expected_version is stale, never a silent write.
            await assert.rejects(
                update.update('update-acme', { expected_version: undefined as any, actor }),
                (error: any) => error.code === 'STALE_VERSION'
            );
            assert.equal((await store.getConsumer('update-acme'))?.version, 1);

            // Two sequential updates produce 2 and 3, and keep the file in sync each time.
            for (const version of [1, 2]) {
                const result = await update.update('update-acme', {
                    expected_version: version,
                    profile: { recipe: version === 1 ? 'lite' : 'pro' },
                    actor,
                });
                assert.equal(result.consumer.version, version + 1);
                const file = JSON.parse(readFileSync(join(dir, '.harness', 'config.json'), 'utf8'));
                assert.equal(file.hash, result.consumer.materializedHash);
                assert.equal(file._schema, 1);
            }

            await assert.rejects(
                update.update('missing-consumer', { expected_version: 1, actor }),
                (error: any) => error.code === 'CONSUMER_NOT_FOUND'
            );
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    // W-JEV-9a — a rejected save must not mutate the record it refuses.
    // Before the fix the JEV check ran inside the post-transaction try: `version + 1` and an
    // `updated` event were committed first, then the consumer dropped to `error`.
    test('W-JEV-9a — rejected JEV profile leaves version, status and events untouched', async () => {
        const { store, update, dir } = await fixture();
        try {
            const before = await store.getConsumer('update-acme');
            const eventsBefore = (await store.listEvents('update-acme')).length;

            await assert.rejects(
                update.update('update-acme', {
                    expected_version: 1,
                    // `shadow` without `observation.consent` ⇒ `normalizeJevProfile` rejects it.
                    profile: { recipe: 'lite', integration: { jev: { mode: 'shadow' } } },
                    actor,
                }),
                // W-JEV-9b — the code is the JEV-specific one, shared with the client.
                (error: any) => error.code === 'PROFILE_JEV_NEEDS_CONSENT' && /observation consent/.test(String(error.detail))
            );

            const after = await store.getConsumer('update-acme');
            assert.equal(after?.version, before?.version, 'version must not be bumped by a rejected save');
            assert.equal(after?.status, 'ready', 'a rejected save must not drop the consumer to error');
            assert.equal(after?.materializedHash, before?.materializedHash);
            assert.equal((await store.listEvents('update-acme')).length, eventsBefore, 'no updated event');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('W-JEV-9a — response echoes the normalized profile, not the request body', async () => {
        const { store, update, dir } = await fixture();
        try {
            const result = await update.update('update-acme', {
                expected_version: 1,
                // `consent` is omitted in the body; `normalizeJevProfile` fills it from observation.
                profile: { recipe: 'lite', observation: { consent: true }, integration: { jev: { mode: 'shadow' } } },
                actor,
            });

            const jev = (result.profile.integration as any)?.jev;
            assert.equal(jev?.mode, 'shadow');
            assert.equal(jev?.consent, true, 'echo must be the normalized profile (consent derived), not the body');
            const file = JSON.parse(readFileSync(join(dir, '.harness', 'config.json'), 'utf8'));
            assert.deepEqual(file.profile.integration.jev, jev, 'echo must match what was written');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    qcTest('SCN-06-1 · AC-06-1 — Update profile + version · tdd-qc', async () => {
        const sql = createTestRunner(dbUrl());
        const store = new PgPlatformStore(sql);
        const registry = new RegistryService(store);
        const registration = new RegistrationService(registry, store);
        const update = new UpdateConsumerService(store);
        const id = `l41-${Date.now().toString(36)}`;
        const dir = tempRoot();

        try {
            await registry.initialize();
            await registration.register({ id, name: 'L4.1 QC', root: dir, profile: { recipe: 'pro' }, actor });
            const first = await update.update(id, { expected_version: 1, profile: { recipe: 'lite' }, actor });
            assert.equal(first.consumer.version, 2);

            const rows = await sql.unsafe(
                'SELECT version, materialized_hash FROM platform.consumer WHERE id = $1',
                [id]
            );
            assert.equal(Number(rows[0].version), 2);
            assert.equal(rows[0].materialized_hash, first.consumer.materializedHash);

            const events = await store.listEvents(id);
            assert.deepEqual(events.map((e) => e.eventType).sort(), ['created', 'updated']);
            await assert.rejects(
                update.update(id, { expected_version: 1, actor }),
                (error: any) => error.code === 'STALE_VERSION'
            );
        } finally {
            await cleanup(sql, id);
            await sql.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

// W-CFG-1 — GET returns the whole config.json as `profile`; a client that PUTs it back wrapped
// it one deeper every save (`profile.profile…`), silently burying `observation`/`integration`
// below the depth `config-snapshot` reads.
describe('W-CFG-1 — a PUT must never nest `profile.profile`', () => {
    test('rejects a payload whose profile is a generated envelope', async () => {
        const { store, update, dir } = await fixture();
        try {
            const before = await store.getConsumer('update-acme');
            // Exactly what GET hands back: envelope with id/root/hash/profile.
            await assert.rejects(
                update.update('update-acme', {
                    expected_version: 1,
                    profile: {
                        id: 'update-acme', name: 'Update Acme', root: dir, sdlcRoot: 'sdlc',
                        profile: { recipe: 'lite' }, zones: [], _generated: true, hash: 'x',
                    },
                    actor,
                }),
                (error: any) => error.code === 'PROFILE_INVALID' && /envelope|nested/i.test(String(error.detail)),
            );
            const after = await store.getConsumer('update-acme');
            assert.equal(after?.version, before?.version, 'rejected payload must not bump the version');
            const file = JSON.parse(readFileSync(join(dir, '.harness', 'config.json'), 'utf8'));
            assert.equal(file.profile.profile, undefined, 'config stays one level deep');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('repeated saves keep exactly one `profile` level', async () => {
        const { update, dir } = await fixture();
        try {
            for (const version of [1, 2, 3]) {
                await update.update('update-acme', {
                    expected_version: version,
                    profile: { recipe: 'lite', observation: { consent: true } },
                    actor,
                });
            }
            const file = JSON.parse(readFileSync(join(dir, '.harness', 'config.json'), 'utf8'));
            assert.equal(file.profile.observation.consent, true);
            assert.equal(file.profile.profile, undefined);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
