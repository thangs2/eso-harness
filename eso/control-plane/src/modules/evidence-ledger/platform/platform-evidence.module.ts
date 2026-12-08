import { Module } from '@nestjs/common';
import { PgPlatformStore } from '../../../platform/registry/store.js';
import { StoreEvidenceLedger } from '../../ingest/store-evidence-ledger.js';
import { EvidenceIngestService } from '../../ingest/ingest.service.js';
import { EvidenceLedgerService } from '../evidence-ledger.service.js';
import { EvidenceScoreService } from '../../evidence-score/evidence-score.service.js';
import { PlatformEvidenceController } from './platform-evidence.controller.js';

@Module({
    controllers: [PlatformEvidenceController],
    providers: [
        { provide: EvidenceIngestService, useFactory: (store: PgPlatformStore) => new EvidenceIngestService(new StoreEvidenceLedger(store)), inject: [PgPlatformStore] },
        { provide: EvidenceLedgerService, useFactory: (store: PgPlatformStore) => new EvidenceLedgerService(store), inject: [PgPlatformStore] },
        { provide: EvidenceScoreService, useFactory: (store: PgPlatformStore) => new EvidenceScoreService(store), inject: [PgPlatformStore] },
    ],
    exports: [EvidenceIngestService],
})
export class PlatformEvidenceModule {}
