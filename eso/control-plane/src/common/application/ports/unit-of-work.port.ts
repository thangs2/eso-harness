import type { DbExecutor, ScopedDbExecutor } from './db-executor.port.js';

/**
 * One use case gets one transaction. `withConsumer` must be called once at the
 * application-service boundary; scoped repositories receive the executor it
 * supplies and never open their own transaction.
 */
export interface IUnitOfWork {
    withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
    withConsumer<T>(consumerId: string, fn: (tx: ScopedDbExecutor) => Promise<T>): Promise<T>;
}
