import { Module } from '@nestjs/common';
import { PgPlatformStore } from '../../../platform/registry/store.js';
import { FlowFileService } from '../flow-file.service.js';
import { FlowProposalService } from '../flow-proposal.service.js';
import { WorkerFileService } from '../../workers/worker-file.service.js';
import { WorkerImportService } from '../../workers/worker-import.service.js';
import { WorkerPolicyService } from '../../workers/worker-policy.service.js';
import { RuleFileService } from '../../rules/rule-file.service.js';
import { PlatformWorkersFlowsRulesController } from './platform-workers-flows-rules.controller.js';

@Module({
    controllers: [PlatformWorkersFlowsRulesController],
    providers: [
        { provide: WorkerFileService, useFactory: (store: PgPlatformStore) => new WorkerFileService(store), inject: [PgPlatformStore] },
        { provide: WorkerImportService, useFactory: (workers: WorkerFileService) => new WorkerImportService(workers), inject: [WorkerFileService] },
        { provide: WorkerPolicyService, useFactory: (store: PgPlatformStore) => new WorkerPolicyService(store), inject: [PgPlatformStore] },
        { provide: RuleFileService, useFactory: (store: PgPlatformStore) => new RuleFileService(store), inject: [PgPlatformStore] },
        { provide: FlowFileService, useFactory: (store: PgPlatformStore, workers: WorkerFileService) => new FlowFileService(store, workers), inject: [PgPlatformStore, WorkerFileService] },
        { provide: FlowProposalService, useFactory: (store: PgPlatformStore, workers: WorkerFileService, flows: FlowFileService) => new FlowProposalService(store, workers, flows), inject: [PgPlatformStore, WorkerFileService, FlowFileService] },
    ],
})
export class PlatformWorkersFlowsRulesModule {}
