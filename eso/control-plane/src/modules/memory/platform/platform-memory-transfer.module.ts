import { Module } from '@nestjs/common';

import { SCOPED_DB } from '../../../common/infrastructure/persistence/pg-persistence.module.js';
import type { ScopedDb } from '../../../common/db/isolation.js';
import { MemoryService } from '../memory.service.js';
import { TransferService } from '../../transfer/transfer.service.js';
import { SqlMemoryFactStore, SqlTransferStore } from '../../store/postgres.store.js';
import { PlatformMemoryTransferController } from './platform-memory-transfer.controller.js';

@Module({
    controllers: [PlatformMemoryTransferController],
    providers: [
        { provide: MemoryService, useFactory: (db: ScopedDb) => new MemoryService(new SqlMemoryFactStore(db)), inject: [SCOPED_DB] },
        { provide: TransferService, useFactory: (db: ScopedDb) => new TransferService(new SqlTransferStore(db)), inject: [SCOPED_DB] },
    ],
})
export class PlatformMemoryTransferModule {}
