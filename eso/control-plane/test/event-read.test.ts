/**
 * L1.3 — event read API.
 * RED names are pinned by sdlc/10.test/78..81.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestRunner } from './helpers/pg-test-db.js';

import {
    PgPlatformStore,
    RegistryService,
    type Actor,
} from '../src/platform/registry/index.js';
import {
    EVENT_LIST_PATH,
    EVENT_READ_API,
    EventReader,
    resolveEventRoute,
} from '../src/platform/events/read/event-reader.js';

// DB-backed tdd-qc scenarios are explicitly skipped when ESO_TEST_DB_URL is absent.
const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;

const actor: Actor = { kind: 'operator', label: 'operator@test' };
const root = '/tmp/eso-l13';

function dbUrl(): string {
    const url = process.env.ESO_TEST_DB_URL;
    if (!url) throw new Error('ESO_TEST_DB_URL is required for the L1.3 qc scenario');
    return url;
}

async function cleanup(sql: any, id: string): Promise<void> {
    await sql.unsafe('DELETE FROM platform.consumer_event WHERE consumer_id = $1', [id]);
    await sql.unsafe('DELETE FROM platform.consumer WHERE id = $1', [id]);
    await sql.unsafe(`DROP SCHEMA IF EXISTS "c_${id}" CASCADE`);
}

function makeFake(id: string) {
    let nextId = 0;
    const consumers = new Map<string, any>([[id, { id, status: 'ready' }]]);
    const events: any[] = [];
    const seedEvent = (event: any) => { events.push({ ...event, id: ++nextId }); };
    seedEvent({ consumerId: id, eventType: 'created', actorKind: 'operator', actorLabel: 'operator@test', at: new Date().toISOString(), detail: {} });
    return {
        seedEvent,
        setStatus: (consumerId: string, status: string) => { consumers.set(consumerId, { id: consumerId, status }); },
        getConsumer: async (consumerId: string) => consumers.get(consumerId) ?? null,
        listEvents: async (consumerId: string, limit = 100) => events.filter((event) => event.consumerId === consumerId).sort((a, b) => String(b.at).localeCompare(String(a.at)) || b.id - a.id).slice(0, limit).map((event) => structuredClone(event)),
    };
}

describe('L1.3 — event read API', () => {
    test('SCN-14-1 · AC-14-1 — Event read API (append-only) · tdd-unit', async () => {
        const store = makeFake('read-unit');

        const reader = new EventReader(store);
        const events = await reader.list('read-unit');

        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, 'created');
        assert.equal(events[0].actorKind, 'operator');
        assert.equal(events[0].actorLabel, 'operator@test');
        assert.ok(events[0].at);
        assert.equal(events[0].consumerId, 'read-unit');

        // No credential is exposed by the read model.
        assert.doesNotMatch(JSON.stringify(events), /password|token|authorization/i);
    });

    test('SCN-14-1 · AC-14-1 — Event read API (append-only) · tdd-impl', async () => {
        const store = makeFake('read-impl');
        store.seedEvent({ consumerId: 'read-impl', eventType: 'updated', actorKind: 'machine', actorLabel: 'cli', at: new Date(Date.now() + 1_000).toISOString(), detail: { version: 2 } });

        const reader = new EventReader(store);
        const first = await reader.timeline('read-impl');
        const second = await reader.list('read-impl', 1);

        assert.equal(first.events.length, 2);
        assert.equal(second.length, 1);
        assert.equal(second[0].eventType, 'updated');

        // Reading twice must not modify the stored events.
        assert.deepEqual(await reader.list('read-impl'), first.events);
    });

    test('SCN-14-1 · AC-14-1 — Event read API (append-only) · tdd-coverage', async () => {
        const readerApi = [...EVENT_READ_API];
        assert.deepEqual(readerApi, ['list', 'timeline']);
        for (const forbidden of ['append', 'update', 'delete', 'remove', 'purge']) {
            assert.equal(readerApi.includes(forbidden as any), false, `read API must not expose ${forbidden}`);
        }

        // AC-14-3: DELETE /events/... is not a registered route; GET is.
        const get = resolveEventRoute('GET', '/api/v1/consumers/acme/events');
        assert.equal(get.kind, 'list');
        assert.equal(get.consumerId, 'acme');
        assert.equal(EVENT_LIST_PATH, '/api/v1/consumers/:id/events');

        for (const method of ['DELETE', 'PUT', 'PATCH', 'POST']) {
            const match = resolveEventRoute(method, '/api/v1/consumers/acme/events');
            assert.equal(match.kind, 'not_found');
            assert.equal(match.status, 404);
        }

        const store = makeFake('read-guard');
        const reader = new EventReader(store);
        assert.equal((await reader.list('read-guard')).length, 1);

        // Unknown and purged consumers are one 404, never a data leak.
        await assert.rejects(reader.list('missing-consumer'), (e: any) => e.code === 'CONSUMER_NOT_FOUND');
        store.setStatus('read-guard', 'purged');
        await assert.rejects(reader.list('read-guard'), (e: any) => e.code === 'CONSUMER_NOT_FOUND');
    });

    qcTest('SCN-14-1 · AC-14-1 — Event read API (append-only) · tdd-qc', async () => {
        const sql = createTestRunner(dbUrl());
        const store = new PgPlatformStore(sql);
        const registry = new RegistryService(store);
        const reader = new EventReader(store);
        const id = `l13-${Date.now().toString(36)}`;

        try {
            await registry.initialize();
            await registry.createConsumer({ id, name: 'L1.3 QC', root, actor });

            const events = await reader.list(id);
            assert.equal(events.length, 1);
            assert.equal(events[0].eventType, 'created');
            assert.ok(events[0].id && events[0].id > 0);

            const before = JSON.stringify(events);
            const again = await reader.list(id);
            assert.equal(JSON.stringify(again), before, 'read must not mutate the event');

            // No write route is exposed for the timeline.
            assert.equal(resolveEventRoute('DELETE', `/api/v1/consumers/${id}/events`).kind, 'not_found');

            const rows = await sql.unsafe(
                `SELECT count(*)::int AS n FROM platform.consumer_event WHERE consumer_id = $1`,
                [id]
            );
            assert.equal(rows[0].n, 1);
        } finally {
            await cleanup(sql, id);
            await sql.close();
        }
    });
});
