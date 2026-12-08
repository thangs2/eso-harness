import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable } from '@nestjs/common';

import { assertConsumerSlug } from '../../db/isolation.js';
import { PlatformError } from '../../../platform/registry/errors.js';
import { quoteSchema, schemaNameFor } from '../../../platform/registry/ddl.js';
import type { IUnitOfWork } from '../../application/ports/unit-of-work.port.js';
import type { DbExecutor, ScopedDbExecutor } from '../../application/ports/db-executor.port.js';
import { PgPoolService } from './pg-pool.service.js';
import { PgSqlRunner } from './pg-sql-runner.js';

@Injectable()
export class PgUnitOfWorkService implements IUnitOfWork {
    private readonly scopedContext = new AsyncLocalStorage<ScopedDbExecutor>();

    constructor(private readonly poolService: PgPoolService) {}

    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
        const runner = new PgSqlRunner(this.poolService.getPool());
        return runner.begin((tx) => fn(tx));
    }

    async withConsumer<T>(consumerId: string, fn: (tx: ScopedDbExecutor) => Promise<T>): Promise<T> {
        if (this.scopedContext.getStore()) throw new Error('NESTED_CONSUMER_TRANSACTION');
        const id = assertConsumerSlug(consumerId);
        const consumer = await this.poolService.queryOne<{ status: string }>(
            'SELECT status FROM platform.consumer WHERE id = $1',
            [id],
        );
        if (!consumer || consumer.status !== 'ready') {
            throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);
        }
        const schema = schemaNameFor(id);
        const runner = new PgSqlRunner(this.poolService.getPool());
        return runner.begin(async (tx) => {
            await tx.unsafe(`SET LOCAL search_path = ${quoteSchema(schema)}, platform, public`);
            const scoped: ScopedDbExecutor = {
                consumerId: id,
                schema,
                query: (sql, params) => tx.query(sql, params),
                queryOne: (sql, params) => tx.queryOne(sql, params),
                execute: (sql, params) => tx.execute(sql, params),
            };
            return this.scopedContext.run(scoped, () => fn(scoped));
        });
    }
}
