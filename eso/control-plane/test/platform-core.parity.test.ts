/**
 * Phase 1 — core routes on PlatformAppModule (server.ts oracle removed in MP-7.5).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlatformControlPlane } from '../src/main.js';

const qcTest = process.env.ESO_TEST_DB_URL ? test : test.skip;

async function request(base: string, path: string, init: RequestInit = {}) {
    const response = await fetch(base + path, init);
    const text = await response.text();
    let body: any = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = null; }
    return { status: response.status, headers: response.headers, text, body };
}

qcTest('Phase 1 core routes on PlatformAppModule', async () => {
    const app = await createPlatformControlPlane({ auth: { user: 'operator', password: 'secret', token: 'operator-token' } });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(app.getHttpServer().address() as any).port}`;
    const basic = `Basic ${Buffer.from('operator:secret').toString('base64')}`;
    try {
        for (const [label, path, headers, status] of [
            ['health', '/health', {}, 200],
            ['live', '/health/live', {}, 200],
            ['ready', '/health/ready', {}, 200],
            ['me basic', '/api/v1/auth/me', { authorization: basic }, 200],
            ['me bearer', '/api/v1/auth/me', { authorization: 'Bearer operator-token' }, 200],
            ['me missing', '/api/v1/auth/me', {}, 401],
            ['dev credential', '/api/v1/auth/dev-credential', {}, 200],
            ['unknown', '/api/v1/no-such-core-route', {}, 404],
        ] as const) {
            const response = await request(base, path, { method: 'GET', headers });
            assert.equal(response.status, status, `${label}: status`);
        }
        const health = await request(base, '/health');
        assert.equal(health.body.status, 'ok');
        assert.equal(health.body.service, 'eso-control-plane');

        const me = await request(base, '/api/v1/auth/me', { headers: { authorization: basic } });
        assert.deepEqual(me.body, { kind: 'operator', configured: true });
        const dev = await request(base, '/api/v1/auth/dev-credential');
        assert.deepEqual(dev.body, { user: 'operator', password: 'secret' });

        const notFound = await request(base, '/api/v1/no-such-core-route');
        assert.deepEqual(notFound.body, { code: 'CONSUMER_NOT_FOUND', message: 'Consumer not found' });

        const preflight = { method: 'OPTIONS', headers: { origin: 'http://localhost:4200', 'access-control-request-method': 'GET' } } as const;
        const options = await request(base, '/api/v1/fs/list', preflight);
        assert.equal(options.status, 204);
        assert.equal(options.headers.get('access-control-allow-origin'), 'http://localhost:4200');

        const origin = 'http://localhost:4200';
        const traversal = await request(base, '/api/v1/c/%2e%2e%2fsecret/x', { headers: { authorization: basic, origin } });
        assert.equal(traversal.status, 400);
        assert.equal(traversal.body.code, 'INVALID_CONSUMER_ID');
        assert.equal(traversal.headers.get('access-control-allow-origin'), origin);

        const body = JSON.stringify({ pad: 'a'.repeat(2_000_100) });
        const large = await request(base, '/api/v1/telemetry/ui', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: basic },
            body,
        });
        assert.equal(large.status, 413);
    } finally {
        await app.close().catch(() => undefined);
    }
});
