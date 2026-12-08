/**
 * Application-layer database port. Must stay independent of Nest and `pg`.
 */
export interface DbExecutor {
    query<T extends Record<string, any> = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
    queryOne<T extends Record<string, any> = Record<string, any>>(sql: string, params?: unknown[]): Promise<T | null>;
    execute(sql: string, params?: unknown[]): Promise<{ rowCount: number }>;
}

/** Created only by IUnitOfWork.withConsumer; repositories must require it. */
export interface ScopedDbExecutor extends DbExecutor {
    readonly consumerId: string;
    readonly schema: string;
}
