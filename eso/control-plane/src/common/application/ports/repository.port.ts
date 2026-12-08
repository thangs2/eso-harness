/**
 * Small repository ports for Phase 2–4. A domain service receives only the
 * port it needs (3–8 methods), never the 97-member PlatformStore.
 */
export interface IReadRepository<TEntity, TId> {
    findById(id: TId): Promise<TEntity | null>;
    exists(id: TId): Promise<boolean>;
    count(): Promise<number>;
}

export interface IAppendOnlyRepository<TEntity, TId> extends IReadRepository<TEntity, TId> {
    append(entity: TEntity): Promise<TEntity>;
}

export interface ICrudRepository<TEntity, TId> extends IReadRepository<TEntity, TId> {
    insert(entity: TEntity): Promise<TEntity>;
    update(id: TId, patch: Partial<TEntity>): Promise<TEntity | null>;
    delete(id: TId): Promise<boolean>;
}

export const DB_EXECUTOR = Symbol('DB_EXECUTOR');
export const UNIT_OF_WORK = Symbol('UNIT_OF_WORK');
