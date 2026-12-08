import type { ScopedDbExecutor } from '../../../application/ports/db-executor.port.js';
import { serializeEntity, type EntityColumnSpec } from './column-values.js';
import { quoteSchema } from '../../../../platform/registry/ddl.js';

export interface ScopedColumnSpec<TEntity> {
    column: string;
    property: keyof TEntity;
    json?: boolean;
}

/**
 * Tenant-data base repository. EVERY method takes the transaction-scoped executor
 * from IUnitOfWork.withConsumer; the repository must never open a pool/transaction.
 */
export abstract class GenericScopedRepository<TRow extends Record<string, any>, TEntity> {
    protected constructor(
        protected readonly table: string,
        protected readonly mapper: (row: TRow) => TEntity,
        protected readonly columns: ScopedColumnSpec<TEntity>[] = [],
    ) {}

    protected tableName(tx: ScopedDbExecutor): string {
        return `${quoteSchema(tx.schema)}.${this.table}`;
    }

    protected values(entity: Partial<TEntity>) {
        return serializeEntity(entity, this.columns as EntityColumnSpec<TEntity>[]);
    }

    async findById(tx: ScopedDbExecutor, idColumn: string, id: unknown): Promise<TEntity | null> {
        const row = await tx.queryOne<TRow>(`SELECT * FROM ${this.tableName(tx)} WHERE ${idColumn} = $1`, [id]);
        return row ? this.mapper(row) : null;
    }

    async findMany(tx: ScopedDbExecutor, where = 'TRUE', params: unknown[] = [], orderBy = ''): Promise<TEntity[]> {
        const rows = await tx.query<TRow>(
            `SELECT * FROM ${this.tableName(tx)} WHERE ${where}${orderBy ? ` ORDER BY ${orderBy}` : ''}`,
            params,
        );
        return rows.map((row) => this.mapper(row));
    }

    async insert(tx: ScopedDbExecutor, entity: Partial<TEntity>, returning = '*'): Promise<TEntity> {
        const { columns, values, placeholders } = this.values(entity);
        const row = await tx.queryOne<TRow>(
            `INSERT INTO ${this.tableName(tx)} (${columns.join(',')}) VALUES (${placeholders.join(',')}) RETURNING ${returning}`,
            values,
        );
        return this.mapper(row as TRow);
    }

    async update(tx: ScopedDbExecutor, idColumn: string, id: unknown, patch: Partial<TEntity>): Promise<TEntity | null> {
        const { columns, values } = this.values(patch);
        if (columns.length === 0) return this.findById(tx, idColumn, id);
        const sets = columns.map((column, index) => `${column} = $${index + 1}`);
        const row = await tx.queryOne<TRow>(
            `UPDATE ${this.tableName(tx)} SET ${sets.join(', ')} WHERE ${idColumn} = $${values.length + 1} RETURNING *`,
            [...values, id],
        );
        return row ? this.mapper(row) : null;
    }
}
