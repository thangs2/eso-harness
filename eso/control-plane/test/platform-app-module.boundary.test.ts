import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AppModule, PlatformAppModule } from '../src/app.module.js';
import { DatabaseModule } from '../src/common/infrastructure/database.module.js';
import { PgPersistenceModule } from '../src/common/infrastructure/persistence/pg-persistence.module.js';
import { ConfigModule } from '../src/modules/config/config.module.js';
import { WorkOverviewModule } from '../src/modules/work-overview/work-overview.module.js';
import { ConsumerModule } from '../src/modules/consumers/consumer.module.js';
import { GraphModule } from '../src/modules/graph/graph.module.js';

function importsOf(moduleType: any): any[] {
    return Reflect.getMetadata('imports', moduleType) ?? [];
}

test('PlatformAppModule mounts pg persistence and no demo-only module', () => {
    const imports = importsOf(PlatformAppModule);
    assert.ok(imports.includes(PgPersistenceModule), 'production app must mount PgPersistenceModule');

    for (const demo of [DatabaseModule, ConfigModule, WorkOverviewModule, ConsumerModule, GraphModule]) {
        assert.equal(imports.includes(demo), false, `production app must not import ${demo.name}`);
    }
});

test('AppModule keeps the demo composition until Phase 5', () => {
    const imports = importsOf(AppModule);
    for (const demo of [ConfigModule, WorkOverviewModule, ConsumerModule, GraphModule]) {
        assert.equal(imports.includes(demo), true, `demo app must keep ${demo.name} until Phase 5`);
    }
});
