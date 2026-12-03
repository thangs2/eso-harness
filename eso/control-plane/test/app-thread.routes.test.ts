import { afterEach, describe, expect, it } from 'bun:test';

import { AuthService } from '../src/common/auth/auth.js';
import { HostTokenService } from '../src/common/auth/host-token.service.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { MemoryPlatformStore } from '../src/platform/registry/store.js';

/**
 * `P2.3` — AppThread routes over real HTTP.
 *
 * `app.inject` stalls under Bun, so the server binds an ephemeral port and the client uses `fetch`.
 * Debt after this file: `P2-sql-verify` (no Postgres in this environment).
 */

const CONSUMER = 'thread-route';
const THREAD = 'thread-route-1';
const HOST_A = 'host-a:runtime-a';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const close of closers.splice(0)) await close();
});

async function fixture() {
    const store = new MemoryPlatformStore();
    await store.insertConsumer({
        id: CONSUMER, name: 'Thread route', root: '/tmp/eso-thread-route', sdlcRoot: 'sdlc',
        schemaName: 'c_thread_route', status: 'ready', version: 1, storageMode: 'schema',
        materializedHash: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const app = await createPlatformServer({
        store,
        auth: new AuthService({ user: 'operator', password: 'secret', token: 'token' }),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    closers.push(() => app.close());
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const base = `http://127.0.0.1:${port}/api/v1/consumers/${CONSUMER}`;

    const tokens = new HostTokenService(store);
    const [hostId, runtimeId] = HOST_A.split(':');
    await store.upsertHostRuntime({ hostId, runtimeId, kind: 'agent-runtime', label: HOST_A, registeredAt: new Date().toISOString() } as any);
    const token = String((await tokens.issue(hostId, runtimeId, CONSUMER)).token);

    return { base, token, operator: `Basic ${Buffer.from('operator:secret').toString('base64')}` };
}

const send = (method: string, url: string, auth: string, payload?: unknown) =>
    fetch(url, {
        method,
        headers: { 'content-type': 'application/json', authorization: method === 'GET' ? `Basic ${Buffer.from('operator:secret').toString('base64')}` : `Bearer ${auth}` },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });

describe('app thread routes (P2.3)', () => {
    it('creates a thread, appends turns, and reads them back with afterSeq', async () => {
        const fx = await fixture();
        const created = await fetch(`${fx.base}/app-threads/${THREAD}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${fx.token}` },
            body: JSON.stringify({ traceId: 'trace-1', title: 'conversation' }),
        });
        expect(created.status).toBe(200);

        const first = await send('POST', `${fx.base}/app-threads/${THREAD}/turns`, fx.token, {
            seq: 1, runtimeKey: HOST_A, resultSummary: 'one',
        });
        expect(first.status).toBe(201);
        const second = await send('POST', `${fx.base}/app-threads/${THREAD}/turns`, fx.token, {
            seq: 2, runtimeKey: HOST_A, resultSummary: 'two',
        });
        expect(second.status).toBe(201);

        const listed = await send('GET', `${fx.base}/app-threads/${THREAD}/turns?afterSeq=1`, fx.token);
        expect(listed.status).toBe(200);
        const payload = await listed.json() as any;
        expect(payload.turns.map((item: any) => item.seq)).toEqual([2]);
    });

    it('a retried turn answers 200 (not 201) and does not duplicate', async () => {
        const fx = await fixture();
        await send('PUT', `${fx.base}/app-threads/${THREAD}`, fx.token, { traceId: 'trace-1' });
        const first = await send('POST', `${fx.base}/app-threads/${THREAD}/turns`, fx.token, { seq: 1, runtimeKey: HOST_A });
        expect(first.status).toBe(201);
        const again = await send('POST', `${fx.base}/app-threads/${THREAD}/turns`, fx.token, { seq: 1, runtimeKey: HOST_A });
        expect(again.status).toBe(200);
        expect(((await again.json()) as any).created).toBe(false);
        const listed = await send('GET', `${fx.base}/app-threads/${THREAD}/turns`, fx.token);
        expect(((await listed.json()) as any).turns).toHaveLength(1);
    });

    it('a missing thread answers 404 and an invalid seq answers 422', async () => {
        const fx = await fixture();
        const missing = await send('GET', `${fx.base}/app-threads/nope/turns`, fx.token);
        expect(missing.status).toBe(404);
        await send('PUT', `${fx.base}/app-threads/${THREAD}`, fx.token, { traceId: 'trace-1' });
        const bad = await send('POST', `${fx.base}/app-threads/${THREAD}/turns`, fx.token, { seq: '1', runtimeKey: HOST_A });
        expect(bad.status).toBe(422);
    });

    it('a host token can read its own conversation (P4 delta pull), not another consumer', async () => {
        const fx = await fixture();
        await send('PUT', `${fx.base}/app-threads/${THREAD}`, fx.token, { traceId: 'trace-1' });
        await send('POST', `${fx.base}/app-threads/${THREAD}/turns`, fx.token, { seq: 1, runtimeKey: HOST_A });

        // The next hop only has a host token; operator-only reads would answer 401 here.
        const own = await fetch(`${fx.base}/app-threads/${THREAD}/turns?afterSeq=0`, {
            headers: { authorization: `Bearer ${fx.token}` },
        });
        expect(own.status).toBe(200);
        expect(((await own.json()) as any).turns).toHaveLength(1);

        const ownThread = await fetch(`${fx.base}/app-threads/${THREAD}`, {
            headers: { authorization: `Bearer ${fx.token}` },
        });
        expect(ownThread.status).toBe(200);

        // A host token scoped to another consumer must not read this consumer.
        const otherConsumer = await fetch(
            `http://127.0.0.1:${new URL(fx.base).port}/api/v1/consumers/elsewhere/app-threads/${THREAD}/turns`,
            { headers: { authorization: `Bearer ${fx.token}` } },
        );
        expect([401, 403]).toContain(otherConsumer.status);
    });

    it('writing a turn requires a token', async () => {
        const fx = await fixture();
        const response = await fetch(`${fx.base}/app-threads/${THREAD}/turns`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ seq: 1, runtimeKey: HOST_A }),
        });
        expect(response.status).toBe(401);
    });
});
