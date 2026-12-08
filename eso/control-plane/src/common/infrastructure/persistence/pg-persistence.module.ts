import { Global, Module } from '@nestjs/common';

import { DB_EXECUTOR, UNIT_OF_WORK } from '../../application/ports/repository.port.js';
import { PgPoolService } from './pg-pool.service.js';
import { PgSqlRunner } from './pg-sql-runner.js';
import { PgUnitOfWorkService } from './pg-unit-of-work.service.js';
import { PgPlatformStore } from '../../../platform/registry/store.js';
import { PgScopedDb, type ScopedDb } from '../../db/isolation.js';

/**
 * New pg persistence module. Deliberately separate from the legacy
 * common/infrastructure/database.module.ts, which remains for the demo app and
 * the old provisioning tests until Phase 1/5.
 */
export const SCOPED_DB = Symbol('SCOPED_DB');

@Global()
@Module({
    providers: [
        PgPoolService,
        PgUnitOfWorkService,
        {
            provide: PgSqlRunner,
            useFactory: (pool: PgPoolService) => new PgSqlRunner(pool.getPool()),
            inject: [PgPoolService],
        },
        {
            provide: PgPlatformStore,
            useFactory: (runner: PgSqlRunner) => new PgPlatformStore(runner),
            inject: [PgSqlRunner],
        },
        { provide: SCOPED_DB, useFactory: (runner: PgSqlRunner): ScopedDb => new PgScopedDb(runner), inject: [PgSqlRunner] },
        { provide: DB_EXECUTOR, useExisting: PgPoolService },
        { provide: UNIT_OF_WORK, useExisting: PgUnitOfWorkService },
    ],
    exports: [PgPoolService, PgUnitOfWorkService, PgSqlRunner, PgPlatformStore, SCOPED_DB, DB_EXECUTOR, UNIT_OF_WORK],
})
export class PgPersistenceModule {}
