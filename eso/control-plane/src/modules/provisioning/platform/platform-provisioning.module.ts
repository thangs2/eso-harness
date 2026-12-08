import { Module } from '@nestjs/common';

import { PgPlatformStore } from '../../../platform/registry/store.js';
import { SCOPED_DB } from '../../../common/infrastructure/persistence/pg-persistence.module.js';
import type { ScopedDb } from '../../../common/db/isolation.js';
import { SchemaProvisioningService } from '../../../provisioning/schema/schema-provisioning.service.js';
import { MaterialProvisioningService } from '../../../provisioning/material/material-provisioning.service.js';
import { ProvisioningStateService } from '../../../provisioning/state/provisioning-state.service.js';
import { PlatformProvisioningController } from './platform-provisioning.controller.js';
import { PlatformProvisioningService } from './platform-provisioning.service.js';

@Module({
    controllers: [PlatformProvisioningController],
    providers: [
        { provide: SchemaProvisioningService, useFactory: (store: PgPlatformStore) => new SchemaProvisioningService(store), inject: [PgPlatformStore] },
        { provide: MaterialProvisioningService, useFactory: (store: PgPlatformStore) => new MaterialProvisioningService(store), inject: [PgPlatformStore] },
        { provide: ProvisioningStateService, useFactory: (store: PgPlatformStore) => new ProvisioningStateService(store), inject: [PgPlatformStore] },
        PlatformProvisioningService,
    ],
    exports: [PlatformProvisioningService],
})
export class PlatformProvisioningModule {}
