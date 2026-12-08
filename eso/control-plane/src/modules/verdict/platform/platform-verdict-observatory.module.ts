import { Module } from '@nestjs/common';
import { PgPlatformStore } from '../../../platform/registry/store.js';
import { EvidenceIngestService } from '../../ingest/ingest.service.js';
import { EvidenceCollectorService } from '../../evidence-collector/evidence-collector.service.js';
import { VerdictService } from '../verdict.service.js';
import { hybridOptions } from '../hybrid-verdict.wiring.js';
import { ReceiptService } from '../../receipt/receipt.service.js';
import { RequestService } from '../../requests/request.service.js';
import { TeamObservatoryService } from '../../observatory/team-observatory.service.js';
import { JevService } from '../../judgment/jev.service.js';
import { ParityService } from '../../parity/parity.service.js';
import { JudgmentService } from '../../judgment/judgment.service.js';
import { ScopeService } from '../../scope/scope.service.js';
import { ConfigSnapshotService } from '../../config-snapshot/config-snapshot.service.js';
import { PlatformEvidenceModule } from '../../evidence-ledger/platform/platform-evidence.module.js';
import { PlatformPluginsModule } from '../../plugins/platform/platform-plugins.module.js';
import { PlatformVerdictObservatoryController } from './platform-verdict-observatory.controller.js';

@Module({
    imports: [PlatformEvidenceModule, PlatformPluginsModule],
    controllers: [PlatformVerdictObservatoryController],
    providers: [
        {
            provide: VerdictService,
            useFactory: (store: PgPlatformStore, ingest: EvidenceIngestService) => new VerdictService(store, hybridOptions({
                collector: new EvidenceCollectorService(store, ingest),
                onHybridError: (error: unknown) => console.warn(`HYBRID_COLLECTOR_FAILED:${error instanceof Error ? error.message : String(error)}`),
            })),
            inject: [PgPlatformStore, EvidenceIngestService],
        },
        { provide: ReceiptService, useFactory: (store: PgPlatformStore, verdict: VerdictService) => new ReceiptService(store, verdict), inject: [PgPlatformStore, VerdictService] },
        { provide: RequestService, useFactory: (store: PgPlatformStore, snapshot: ConfigSnapshotService, verdict: VerdictService, receipts: ReceiptService) => new RequestService(store, snapshot, verdict, receipts), inject: [PgPlatformStore, ConfigSnapshotService, VerdictService, ReceiptService] },
        { provide: TeamObservatoryService, useFactory: (store: PgPlatformStore) => new TeamObservatoryService(store), inject: [PgPlatformStore] },
        { provide: JevService, useFactory: (store: PgPlatformStore) => new JevService(store), inject: [PgPlatformStore] },
        { provide: ParityService, useFactory: (store: PgPlatformStore) => new ParityService(store), inject: [PgPlatformStore] },
        { provide: JudgmentService, useFactory: (store: PgPlatformStore) => new JudgmentService(store, { logger: (m: string) => console.warn(m) }), inject: [PgPlatformStore] },
        { provide: ScopeService, useFactory: (store: PgPlatformStore) => new ScopeService(store), inject: [PgPlatformStore] },
    ],
})
export class PlatformVerdictObservatoryModule {}
