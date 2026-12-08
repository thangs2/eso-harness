/**
 * BUG-46 — one durable evidence path.
 *
 * Both host evidence write paths (`POST /consumers/:id/ingest/events` and
 * `POST /consumers/:id/evidence`) must persist through `PlatformStore`, so a restart loses nothing
 * and there is a single source of truth. These tests pin the BUG-46 fix and keep AC-36 / AC-19
 * intact: 202 + idempotent by `event_id`, UNKNOWN_SCHEMA 400, PAYLOAD_TOO_LARGE 413, and the
 * append-only evidence surface (201, duplicate 409, PUT/DELETE 405, unknown 404).
 */
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasTestDb, openPgHttpApp } from './helpers/pg-http-test.js';
import { readFileSync } from 'node:fs';

import { EvidenceIngestService } from '../src/modules/ingest/ingest.service.js';
import { StoreEvidenceLedger } from '../src/modules/ingest/store-evidence-ledger.js';
import { EvidenceLedgerService } from '../src/modules/evidence-ledger/evidence-ledger.service.js';

const servers: any[] = [];
const roots: string[] = [];
const qcTest = hasTestDb() ? test : test.skip;

afterEach(async () => {
    for (const app of servers.splice(0)) await app.close();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function pgFixture() {
    const root = mkdtempSync(join(tmpdir(), 'eso-bug46-'));
    roots.push(root);
    const fx = await openPgHttpApp();
    servers.push({ close: () => fx.close() });
    const consumer = await fx.ensureConsumer({ prefix: 'bug46', root });
    const call = (path: string, init: RequestInit = {}) => fx.call(`/api/v1/consumers/${consumer.id}${path}`, init);
    const postIngestFn = (event: Record<string, unknown>) => call('/ingest/events', { method: 'POST', body: JSON.stringify({ events: [event] }) });
    const postEvidenceFn = (body: Record<string, unknown>) => call('/evidence', { method: 'POST', body: JSON.stringify(body) });
    return { fx, store: fx.store, consumerId: consumer.id, call, postIngest: postIngestFn, postEvidence: postEvidenceFn };
}

function envelope(eventId: string, overrides: Record<string, unknown> = {}) {
    return {
        schema: 'eso.event.v1',
        event_id: eventId,
        occurred_at: new Date(Date.now() - 60_000).toISOString(),
        kind: 'turn',
        payload: { text: 'hello' },
        provenance: { source: 'hook' },
        redaction: { applied: true },
        ...overrides,
    };
}

describe('BUG-46 — durable, single-source host evidence', () => {
    qcTest('ingest is idempotent by event_id and survives a new service instance on the same store', async () => {
        const { store, consumerId, postIngest: postIng } = await pgFixture();
        const event = envelope(randomUUID());
        const first = await postIng(event);
        assert.equal(first.status, 202);
        const accepted = await first.json() as any;
        assert.equal(accepted.accepted, 1);
        assert.equal(accepted.duplicate, 0);
        const again = await postIng(event);
        assert.equal(again.status, 202);
        const duplicate = await again.json() as any;
        assert.equal(duplicate.accepted, 0);
        assert.equal(duplicate.duplicate, 1);
        assert.equal(duplicate.events[0].received_at, accepted.events[0].received_at, 'original received_at is kept');
        const restarted = new EvidenceIngestService(new StoreEvidenceLedger(store));
        const records = await restarted.records(consumerId);
        assert.equal(records.length, 1);
        assert.equal(records[0].eventId, event.event_id);
        assert.equal(records[0].receivedAt, accepted.events[0].received_at);
        const rows = await store.listEvidence(consumerId, { origin: 'ingest' });
        assert.equal(rows.length, 1, 'a duplicate appends nothing');
        assert.equal(rows[0].origin, 'ingest');
    });

    qcTest('/evidence persists the append-only record and reads it back from a fresh instance', async () => {
        const { fx, consumerId, call, postEvidence: postEv } = await pgFixture();
        const hash = 'a'.repeat(64);
        const created = await postEv({ id: 'ev-1', kind: 'turn', contentHash: hash, sourceHash: hash });
        assert.equal(created.status, 201);
        assert.equal((await created.json()).id, 'ev-1');
        const fetched = await call('/evidence/ev-1');
        assert.equal(fetched.status, 200);
        assert.equal((await fetched.json()).contentHash, hash);
        assert.equal((await postEv({ id: 'ev-1', kind: 'turn', contentHash: hash, sourceHash: hash })).status, 409);
        await fx.closeApp();
        const fx2 = await openPgHttpApp();
        servers.push({ close: () => fx2.close() });
        const afterRestart = await fx2.call(`/api/v1/consumers/${consumerId}/evidence/ev-1`);
        assert.equal(afterRestart.status, 200);
        assert.equal((await afterRestart.json()).id, 'ev-1');
        const ledger = new EvidenceLedgerService(fx2.store);
        const rows = await ledger.list(consumerId);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].id, 'ev-1');
    });

    qcTest('both routes write the one evidence table and each keeps its own projection', async () => {
        const { store, consumerId, postIngest: postIng, postEvidence: postEv } = await pgFixture();
        const event = envelope(randomUUID());
        const hash = 'b'.repeat(64);
        assert.equal((await postIng(event)).status, 202);
        assert.equal((await postEv({ id: 'claim-1', kind: 'turn', contentHash: hash, sourceHash: hash })).status, 201);
        const all = await store.listEvidence(consumerId);
        assert.equal(all.length, 2, 'both write paths land in one durable table');
        assert.deepEqual(all.map((row) => row.origin).sort(), ['evidence', 'ingest']);
        const ingest = new EvidenceIngestService(new StoreEvidenceLedger(store));
        assert.deepEqual((await ingest.records(consumerId)).map((row) => row.eventId), [event.event_id]);
        const ledger = new EvidenceLedgerService(store);
        assert.deepEqual((await ledger.list(consumerId)).map((row) => row.id), ['claim-1']);
    });

    qcTest('AC-19 append-only surface still answers 405/404 and DOC_CONTRACT_VIOLATION', async () => {
        const { store, consumerId, call, postEvidence: postEv } = await pgFixture();
        const hash = 'c'.repeat(64);
        assert.equal((await postEv({ id: 'keep', kind: 'turn', contentHash: hash, sourceHash: hash })).status, 201);

        const put = await call('/evidence/keep', { method: 'PUT', body: '{}' });
        assert.equal(put.status, 405);
        const del = await call('/evidence/keep', { method: 'DELETE', body: '{}' });
        assert.equal(del.status, 405);
        const missing = await call('/evidence/nope');
        assert.equal(missing.status, 404);

        const mismatch = await postEv({ id: 'bad', kind: 'turn', contentHash: hash, sourceHash: 'd'.repeat(64) });
        assert.equal(mismatch.status, 409);
        assert.equal((await mismatch.json()).code, 'DOC_CONTRACT_VIOLATION');
        assert.equal((await store.listEvidence(consumerId, { origin: 'evidence' })).length, 1, 'a rejected claim writes nothing');
    });

    qcTest('AC-36 UNKNOWN_SCHEMA 400 and PAYLOAD_TOO_LARGE 413 still reject before writing', async () => {
        const { store, consumerId, call } = await pgFixture();
        const event = envelope(randomUUID());

        const badSchema = await call('/ingest/events', { method: 'POST', body: JSON.stringify({ schema: 'nope', events: [event] }) });
        assert.equal(badSchema.status, 400);
        assert.equal((await badSchema.json()).code, 'UNKNOWN_SCHEMA');

        const oversized = await call('/ingest/events', { method: 'POST', body: JSON.stringify({ events: Array.from({ length: 501 }, () => event) }) });
        assert.equal(oversized.status, 413);
        assert.equal((await oversized.json()).code, 'PAYLOAD_TOO_LARGE');
        assert.equal((await store.listEvidence(consumerId)).length, 0, 'rejected batches write nothing');
    });


    test('DDL bootstrap declares the durable evidence table idempotently', () => {
        const bootstrap = readFileSync(new URL('../sql/knowledge.bootstrap.sql', import.meta.url), 'utf8');
        assert.match(bootstrap, /CREATE TABLE IF NOT EXISTS knowledge_evidence\s*\(/);
        assert.match(bootstrap, /UNIQUE \(origin, evidence_id\)/);
        assert.match(bootstrap, /CREATE INDEX IF NOT EXISTS knowledge_evidence_origin/);
    });
});
