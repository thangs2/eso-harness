import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { UnifiedAuthGuard } from '../src/common/auth/unified-auth.guard.js';
import { AUTH_MODE, IS_PUBLIC } from '../src/common/auth/unified-auth.decorators.js';
import { PlatformError } from '../src/platform/registry/errors.js';

function context(request: any) {
    return {
        getHandler: () => ({}),
        getClass: () => ({}),
        switchToHttp: () => ({ getRequest: () => request }),
    } as any;
}

function reflect(mode: string | null, isPublic = false) {
    return {
        getAllAndOverride: (key: string) => key === IS_PUBLIC ? isPublic : key === AUTH_MODE ? mode : undefined,
    } as any;
}

test('UnifiedAuthGuard: public, Basic, machine Bearer, and host scope', async () => {
    const auth = {
        authenticate: (header: string | undefined) => {
            if (header === 'Basic ok') return { kind: 'operator', label: 'operator' };
            if (header === 'Bearer machine') return { kind: 'machine', label: 'machine' };
            throw new PlatformError('AUTH_INVALID');
        },
    } as any;
    const hostTokens = {
        authenticate: async (token: string) => {
            if (token !== 'host-token') throw new PlatformError('AUTH_INVALID');
            return { kind: 'host', label: 'ht', hostId: 'h', runtimeId: 'r', consumerId: 'c_own' };
        },
    } as any;

    const pub = new UnifiedAuthGuard(reflect(null, true), auth, hostTokens);
    assert.equal(await pub.canActivate(context({ headers: {}, params: {} })), true);

    const basic = new UnifiedAuthGuard(reflect('basic'), auth, hostTokens);
    const basicRequest: any = { headers: { authorization: 'Basic ok' }, params: {} };
    assert.equal(await basic.canActivate(context(basicRequest)), true);
    assert.equal(basicRequest.actor.kind, 'operator');
    await assert.rejects(
        () => basic.canActivate(context({ headers: { authorization: 'Bearer machine' }, params: {} })),
        (error: any) => error instanceof PlatformError && error.code === 'AUTH_INVALID',
    );

    const any = new UnifiedAuthGuard(reflect('any'), auth, hostTokens);
    const machineRequest: any = { headers: { authorization: 'Bearer machine' }, params: {} };
    assert.equal(await any.canActivate(context(machineRequest)), true);
    assert.equal(machineRequest.actor.kind, 'machine');

    const host = new UnifiedAuthGuard(reflect('host'), auth, hostTokens);
    const own: any = { headers: { authorization: 'Bearer host-token' }, params: { id: 'c_own' } };
    assert.equal(await host.canActivate(context(own)), true);
    assert.equal(own.actor.kind, 'host');

    const cross: any = { headers: { authorization: 'Bearer host-token' }, params: { id: 'c_other' } };
    await assert.rejects(
        () => host.canActivate(context(cross)),
        (error: any) => error instanceof PlatformError && error.code === 'AUTH_INVALID',
    );

    await assert.rejects(
        () => host.canActivate(context({ headers: {}, params: {} })),
        (error: any) => error instanceof PlatformError && error.code === 'AUTH_REQUIRED',
    );
});
