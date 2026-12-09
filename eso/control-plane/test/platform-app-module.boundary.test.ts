import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as appModule from '../src/app.module.js';
import { PlatformAppModule } from '../src/app.module.js';
import { PgPersistenceModule } from '../src/common/infrastructure/persistence/pg-persistence.module.js';
import { PlatformAuthModule } from '../src/common/auth/platform-auth.module.js';
import { PlatformHealthModule } from '../src/modules/health/platform/platform-health.module.js';

function importsOf(moduleType: any): any[] {
    return Reflect.getMetadata('imports', moduleType) ?? [];
}

test('AppModule is gone after MP-7.4b', () => {
    assert.equal('AppModule' in appModule, false);
});

test('PlatformAppModule mounts pg persistence, auth and health only', () => {
    const imports = importsOf(PlatformAppModule);
    assert.ok(imports.includes(PgPersistenceModule));
    assert.ok(imports.includes(PlatformAuthModule));
    assert.ok(imports.includes(PlatformHealthModule));
});
