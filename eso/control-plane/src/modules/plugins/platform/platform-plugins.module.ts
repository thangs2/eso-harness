import { Module } from '@nestjs/common';

import { PgPlatformStore } from '../../../platform/registry/store.js';
import { PgConsumerRepository } from '../../../common/infrastructure/persistence/repositories/pg-consumer.repository.js';
import { PgPoolService } from '../../../common/infrastructure/persistence/pg-pool.service.js';
import { PluginService } from '../../plugins/plugin.service.js';
import { McpDiscoveryService } from '../../../common/mcp/mcp-discovery.service.js';
import { ConsumerConfigService } from '../../consumer-config/consumer-config.service.js';
import { ConfigSnapshotService } from '../../config-snapshot/config-snapshot.service.js';
import { HarnessPackagingService } from '../../harness-packaging/harness-packaging.service.js';
import { SelfUpgradeService } from '../../self-upgrade/self-upgrade.service.js';
import { HostRuntimeService } from '../../host-runtime/host-runtime.service.js';
import { FlowFileService } from '../../flows/flow-file.service.js';
import { WorkerFileService } from '../../workers/worker-file.service.js';
import { PlatformPluginsController } from './platform-plugins.controller.js';

@Module({
    controllers: [PlatformPluginsController],
    providers: [
        { provide: PluginService, useFactory: (store: PgPlatformStore) => new PluginService(store), inject: [PgPlatformStore] },
        McpDiscoveryService,
        { provide: PgConsumerRepository, useFactory: (pool: PgPoolService) => new PgConsumerRepository(pool), inject: [PgPoolService] },
        { provide: ConsumerConfigService, useFactory: (repo: PgConsumerRepository) => new ConsumerConfigService(repo), inject: [PgConsumerRepository] },
        { provide: WorkerFileService, useFactory: (store: PgPlatformStore) => new WorkerFileService(store), inject: [PgPlatformStore] },
        { provide: FlowFileService, useFactory: (store: PgPlatformStore, worker: WorkerFileService) => new FlowFileService(store, worker), inject: [PgPlatformStore, WorkerFileService] },
        { provide: HostRuntimeService, useFactory: (store: PgPlatformStore) => new HostRuntimeService(store), inject: [PgPlatformStore] },
        { provide: ConfigSnapshotService, useFactory: (store: PgPlatformStore, flow: FlowFileService, worker: WorkerFileService, hosts: HostRuntimeService) => new ConfigSnapshotService(store, flow, worker, hosts), inject: [PgPlatformStore, FlowFileService, WorkerFileService, HostRuntimeService] },
        { provide: HarnessPackagingService, useFactory: () => new HarnessPackagingService(process.cwd()) },
        { provide: SelfUpgradeService, useFactory: () => new SelfUpgradeService(process.cwd()) },
    ],
    exports: [ConfigSnapshotService],
})
export class PlatformPluginsModule {}
