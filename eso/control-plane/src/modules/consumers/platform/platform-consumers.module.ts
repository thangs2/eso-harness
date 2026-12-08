import { Module } from '@nestjs/common';

import { PgPlatformStore } from '../../../platform/registry/store.js';
import { RegistryService } from '../../../platform/registry/service.js';
import { SCOPED_DB } from '../../../common/infrastructure/persistence/pg-persistence.module.js';
import type { ScopedDb } from '../../../common/db/isolation.js';
import { IsolationService } from '../../../common/db/isolation.js';
import { RegistryQueryService } from '../query/registry-query.service.js';
import { RegistrationService } from '../registration/registration.service.js';
import { UpdateConsumerService } from '../update/update.service.js';
import { LifecycleService } from '../lifecycle/lifecycle.service.js';
import { PurgeService } from '../purge/purge.service.js';
import { ProfileService } from '../../profiles/profile.service.js';
import { HarnessMigrationService } from '../migration/harness-migration.service.js';
import { LegacyHarnessService } from '../legacy/legacy-harness.service.js';
import { PlatformProvisioningModule } from '../../provisioning/platform/platform-provisioning.module.js';
import { PgConsumerRepository } from '../../../common/infrastructure/persistence/repositories/pg-consumer.repository.js';
import { PgStackVersionRepository } from '../../../common/infrastructure/persistence/repositories/pg-stack-version.repository.js';
import { PgPoolService } from '../../../common/infrastructure/persistence/pg-pool.service.js';
import { PlatformConsumersController } from './platform-consumers.controller.js';

@Module({
    controllers: [PlatformConsumersController],
    imports: [PlatformProvisioningModule],
    providers: [
        { provide: PgConsumerRepository, useFactory: (pool: PgPoolService) => new PgConsumerRepository(pool), inject: [PgPoolService] },
        { provide: PgStackVersionRepository, useFactory: (pool: PgPoolService) => new PgStackVersionRepository(pool), inject: [PgPoolService] },
        { provide: RegistryService, useFactory: (store: PgPlatformStore) => new RegistryService(store), inject: [PgPlatformStore] },
        { provide: RegistryQueryService, useFactory: (store: PgPlatformStore) => new RegistryQueryService(store), inject: [PgPlatformStore] },
        { provide: RegistrationService, useFactory: (registry: RegistryService, store: PgPlatformStore) => new RegistrationService(registry, store), inject: [RegistryService, PgPlatformStore] },
        { provide: UpdateConsumerService, useFactory: (store: PgPlatformStore) => new UpdateConsumerService(store), inject: [PgPlatformStore] },
        { provide: LifecycleService, useFactory: (store: PgPlatformStore) => new LifecycleService(store), inject: [PgPlatformStore] },
        { provide: PurgeService, useFactory: (store: PgPlatformStore) => new PurgeService(store), inject: [PgPlatformStore] },
        { provide: ProfileService, useFactory: (store: PgPlatformStore) => new ProfileService(store), inject: [PgPlatformStore] },
        { provide: HarnessMigrationService, useFactory: (store: PgPlatformStore) => new HarnessMigrationService(store), inject: [PgPlatformStore] },
        { provide: LegacyHarnessService, useFactory: (store: PgPlatformStore) => new LegacyHarnessService(store), inject: [PgPlatformStore] },
        { provide: IsolationService, useFactory: (store: PgPlatformStore, scoped: ScopedDb) => new IsolationService(store, scoped), inject: [PgPlatformStore, SCOPED_DB] },
    ],
})
export class PlatformConsumersModule {}
