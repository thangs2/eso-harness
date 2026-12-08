import { Module } from '@nestjs/common';
import { PgPlatformStore } from '../../../platform/registry/store.js';
import { SCOPED_DB } from '../../../common/infrastructure/persistence/pg-persistence.module.js';
import type { ScopedDb } from '../../../common/db/isolation.js';
import { KnowledgeIndexService } from '../knowledge-index.service.js';
import { ArtifactLifecycleService } from '../artifact-lifecycle.service.js';
import { ReconciliationScannerService } from '../reconciliation-scanner.service.js';
import { KnowledgeCheckService } from '../knowledge-check.service.js';
import { LocalEmbeddingService } from '../local-embedding.service.js';
import { KnowledgeRetrievalService } from '../knowledge-retrieval.service.js';
import { KnowledgeEvalService } from '../knowledge-eval.service.js';
import { InventoryService } from '../../inventory/inventory.service.js';
import { SufficiencyService } from '../../sufficiency/sufficiency.service.js';
import { KnowledgeMappingService } from '../knowledge-mapping.service.js';
import { KnowledgeMappingCheckService } from '../knowledge-mapping-check.service.js';
import { GraphImpactService } from '../../graph/application/services/graph-impact.service.js';
import { ArchQueryService } from '../../arch-query/arch-query.service.js';
import { PlatformKnowledgeController } from './platform-knowledge.controller.js';

@Module({
    controllers: [PlatformKnowledgeController],
    providers: [
        { provide: KnowledgeIndexService, useFactory: (store: PgPlatformStore) => new KnowledgeIndexService(store), inject: [PgPlatformStore] },
        { provide: ArtifactLifecycleService, useFactory: (store: PgPlatformStore, index: KnowledgeIndexService) => new ArtifactLifecycleService(store, index), inject: [PgPlatformStore, KnowledgeIndexService] },
        { provide: ReconciliationScannerService, useFactory: (store: PgPlatformStore, index: KnowledgeIndexService) => new ReconciliationScannerService(store, index), inject: [PgPlatformStore, KnowledgeIndexService] },
        { provide: KnowledgeCheckService, useFactory: (store: PgPlatformStore) => new KnowledgeCheckService(store), inject: [PgPlatformStore] },
        { provide: LocalEmbeddingService, useFactory: (store: PgPlatformStore) => new LocalEmbeddingService(store), inject: [PgPlatformStore] },
        { provide: KnowledgeRetrievalService, useFactory: (store: PgPlatformStore, embedding: LocalEmbeddingService) => new KnowledgeRetrievalService(store, embedding), inject: [PgPlatformStore, LocalEmbeddingService] },
        { provide: KnowledgeEvalService, useFactory: (retrieval: KnowledgeRetrievalService) => new KnowledgeEvalService(retrieval), inject: [KnowledgeRetrievalService] },
        { provide: InventoryService, useFactory: (store: PgPlatformStore) => new InventoryService(store), inject: [PgPlatformStore] },
        { provide: SufficiencyService, useFactory: (store: PgPlatformStore, inventory: InventoryService) => new SufficiencyService(store, inventory), inject: [PgPlatformStore, InventoryService] },
        { provide: KnowledgeMappingService, useFactory: (store: PgPlatformStore) => new KnowledgeMappingService(store), inject: [PgPlatformStore] },
        { provide: KnowledgeMappingCheckService, useFactory: (store: PgPlatformStore) => new KnowledgeMappingCheckService(store), inject: [PgPlatformStore] },
        { provide: GraphImpactService, useFactory: (store: PgPlatformStore, scoped?: ScopedDb) => new GraphImpactService(store, scoped ?? null), inject: [PgPlatformStore, { token: SCOPED_DB, optional: true }] },
        { provide: ArchQueryService, useFactory: () => new ArchQueryService(process.cwd()) },
    ],
})
export class PlatformKnowledgeModule {}
