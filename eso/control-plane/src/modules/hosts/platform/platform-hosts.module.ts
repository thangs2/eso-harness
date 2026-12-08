import { Module } from '@nestjs/common';

import { PgPlatformStore } from '../../../platform/registry/store.js';
import { HostRuntimeService } from '../../host-runtime/host-runtime.service.js';
import { HostDiscoveryService } from '../../../common/hosts/host-discovery.service.js';
import { HostProbeService } from '../../host-probe/host-probe.service.js';
import { HostSyncService } from '../../host-sync/host-sync.service.js';
import { PlatformHostsController } from './platform-hosts.controller.js';
import { PgHostRuntimeRepository } from '../../../common/infrastructure/persistence/repositories/pg-host-runtime.repository.js';
import { PgConsumerRepository } from '../../../common/infrastructure/persistence/repositories/pg-consumer.repository.js';
import { PgPoolService } from '../../../common/infrastructure/persistence/pg-pool.service.js';

@Module({
    controllers: [PlatformHostsController],
    providers: [
        { provide: PgConsumerRepository, useFactory: (pool: PgPoolService) => new PgConsumerRepository(pool), inject: [PgPoolService] },
        { provide: PgHostRuntimeRepository, useFactory: (pool: PgPoolService) => new PgHostRuntimeRepository(pool), inject: [PgPoolService] },
        { provide: HostRuntimeService, useFactory: (store: PgPlatformStore, repo: PgHostRuntimeRepository) => new HostRuntimeService(store, repo), inject: [PgPlatformStore, PgHostRuntimeRepository] },
        HostDiscoveryService,
        HostProbeService,
        HostSyncService,
    ],
})
export class PlatformHostsModule {}
