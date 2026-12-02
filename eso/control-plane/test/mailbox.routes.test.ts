import { afterEach, describe, expect, it } from 'bun:test';

import { AuthService } from '../src/common/auth/auth.js';
import { HostTokenService } from '../src/common/auth/host-token.service.js';
import { createPlatformServer } from '../src/common/http/server.js';
import { MemoryPlatformStore } from '../src/platform/registry/store.js';

/**
 * `P2.1` — mailbox routes over real HTTP.
 *
 * `app.inject` (light-my-request) stalls under Bun, so the server binds an ephemeral port and the
 * client uses `fetch`, the same way `ac-legacy-batch4a` drives routes.
 *
 * Remaining debt after this file: `P2.1-sql-verify` — nothing here touches `BunSqlPlatformStore`.
 */

const CONSUMER = 'mailbox-route';
const HOST_A = 'host-a:runtime-a';
const HOST_B = 'host-b:runtime-b';
const HOST_C = 'host-c:runtime-c';

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const close of closers.splice(0)) await close();
});

async function fixture() {
    const store = new MemoryPlatformStore();
    await store.insertConsumer({
        id: CONSUMER, name: 'Mailbox route', root: '/tmp/eso-mailbox-route', sdlcRoot: 'sdlc',
        schemaName: 'c_mailbox_route', status: 'ready', version: 1, storageMode: 'schema',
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
    const issue = async (runtimeKey: string) => {
        const [hostId, runtimeId] = runtimeKey.split(':');
        // `upsertHostRuntime` is the store's registration primitive; there is no `createHostRuntime`.
        // No `catch {}` here: swallowing it previously hid a `TypeError` and turned every route test
        // into an unrelated `HOST_RUNTIME_NOT_FOUND`.
        await store.upsertHostRuntime({
            hostId,
            runtimeId,
            kind: 'agent-runtime',
            label: runtimeKey,
            registeredAt: new Date().toISOString(),
        } as any);
        const issued = await tokens.issue(hostId, runtimeId, CONSUMER);
        return String(issued.token);
    };

    return { app, store, base, issue };
}

const envelope = (dispatchId: number) => ({ envelope: { dispatchId }, signature: 'b'.repeat(64) });

const body = (overrides: Record<string, unknown> = {}) => ({
    fromRuntimeKey: HOST_A,
    toRuntimeKey: HOST_B,
    traceId: 'trace-route',
    dispatchId: 1,
    kind: 'job',
    signedEnvelope: envelope(1),
    ...overrides,
});

const json = (token: string | null, payload: unknown) => ({
    method: 'POST',
    headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
});

describe('mailbox routes (P2.1)', () => {
    it('POST /mailbox answers 202 with the stored message', async () => {
        const fx = await fixture();
        const token = await fx.issue(HOST_A);
        const response = await fetch(`${fx.base}/mailbox`, json(token, body()));
        expect(response.status).toBe(202);
        const payload = await response.json() as any;
        expect(payload.created).toBe(true);
        expect(payload.message.toRuntimeKey).toBe(HOST_B);
        expect(payload.message.status).toBe('pending');
    });

    it('POST /mailbox rejects an impersonated fromRuntimeKey with 401', async () => {
        const fx = await fixture();
        const token = await fx.issue(HOST_A);
        const response = await fetch(`${fx.base}/mailbox`, json(token, body({ fromRuntimeKey: HOST_C })));
        expect([401, 403]).toContain(response.status);
    });

    it("POST /mailbox rejects kind 'JOB' (whitelist runs before insert)", async () => {
        const fx = await fixture();
        const token = await fx.issue(HOST_A);
        const response = await fetch(`${fx.base}/mailbox`, json(token, body({ kind: 'JOB' })));
        expect([400, 422]).toContain(response.status);
        // Nothing was stored: the whitelist runs before the store call, not after.
        const listed = await fetch(`${fx.base}/mailbox?runtimeKey=${encodeURIComponent(HOST_B)}`, {
            headers: { authorization: `Bearer ${await fx.issue(HOST_B)}` },
        });
        expect(((await listed.json()) as any).items).toHaveLength(0);
    });

    it('GET /mailbox refuses another runtime inbox', async () => {
        const fx = await fixture();
        const tokenA = await fx.issue(HOST_A);
        await fetch(`${fx.base}/mailbox`, json(tokenA, body()));
        const tokenC = await fx.issue(HOST_C);
        const response = await fetch(`${fx.base}/mailbox?runtimeKey=${encodeURIComponent(HOST_B)}`, {
            headers: { authorization: `Bearer ${tokenC}` },
        });
        expect([401, 403]).toContain(response.status);
    });

    it('GET /mailbox returns the receiver own pending messages', async () => {
        const fx = await fixture();
        const tokenA = await fx.issue(HOST_A);
        await fetch(`${fx.base}/mailbox`, json(tokenA, body()));
        const tokenB = await fx.issue(HOST_B);
        const response = await fetch(`${fx.base}/mailbox?runtimeKey=${encodeURIComponent(HOST_B)}`, {
            headers: { authorization: `Bearer ${tokenB}` },
        });
        expect(response.status).toBe(200);
        expect(((await response.json()) as any).items).toHaveLength(1);
    });

    it('POST /mailbox/:msgId/ack by the wrong owner answers 404', async () => {
        const fx = await fixture();
        const tokenA = await fx.issue(HOST_A);
        const posted = await (await fetch(`${fx.base}/mailbox`, json(tokenA, body()))).json() as any;
        const tokenC = await fx.issue(HOST_C);
        const wrong = await fetch(`${fx.base}/mailbox/${posted.msgId}/ack`, json(tokenC, {}));
        expect(wrong.status).toBe(404);
        const tokenB = await fx.issue(HOST_B);
        const right = await fetch(`${fx.base}/mailbox/${posted.msgId}/ack`, json(tokenB, {}));
        expect(right.status).toBe(200);
        expect(((await right.json()) as any).status).toBe('acked');
    });
});
