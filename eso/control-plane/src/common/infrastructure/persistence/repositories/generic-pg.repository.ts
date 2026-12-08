import type { DbExecutor } from '../../../application/ports/db-executor.port.js';
import { serializeEntity, type EntityColumnSpec } from './column-values.js';

export interface ColumnSpec<TEntity> {
    column: string;
    property: keyof TEntity;
    json?: boolean;
}

/**
 * Base repository for global `platform.*` tables. It never opens a transaction;
 * the caller supplies the DbExecutor (pool or a transaction).
 */
export abstract class GenericPgRepository<TRow extends Record<string, any>, TEntity> {
    protected constructor(
        protected readonly db: DbExecutor,
        protected readonly table: string,
        protected readonly mapper: (row: TRow) => TEntity,
        protected readonly columns: ColumnSpec<TEntity>[] = [],
    ) {}

    protected values(entity: Partial<TEntity>) {
        return serializeEntity(entity, this.columns as EntityColumnSpec<TEntity>[]);
    }

    async findById(idColumn: string, id: unknown): Promise<TEntity | null> {
        const row = await this.db.queryOne<TRow>(`SELECT * FROM ${this.table} WHERE ${idColumn} = $1`, [id]);
        return row ? this.mapper(row) : null;
    }

    async findOne(where: string, params: unknown[] = []): Promise<TEntity | null> {
        const row = await this.db.queryOne<TRow>(`SELECT * FROM ${this.table} WHERE ${where} LIMIT 1`, params);
        return row ? this.mapper(row) : null;
    }

    async findMany(where = 'TRUE', params: unknown[] = [], orderBy = ''): Promise<TEntity[]> {
        const rows = await this.db.query<TRow>(
            `SELECT * FROM ${this.table} WHERE ${where}${orderBy ? ` ORDER BY ${orderBy}` : ''}`,
            params,
        );
        return rows.map((row) => this.mapper(row));
    }

    async insert(entity: Partial<TEntity>, returning = '*'): Promise<TEntity> {
        const { columns, values, placeholders } = this.values(entity);
        const row = await this.db.queryOne<TRow>(
            `INSERT INTO ${this.table} (${columns.join(',')}) VALUES (${placeholders.join(',')}) RETURNING ${returning}`,
            values,
        );
        return this.mapper(row as TRow);
    }

    async update(idColumn: string, id: unknown, patch: Partial<TEntity>): Promise<TEntity | null> {
        const { columns, values } = this.values(patch);
        if (columns.length === 0) return this.findById(idColumn, id);
        const sets = columns.map((column, index) => `${column} = $${index + 1}`);
        const row = await this.db.queryOne<TRow>(
            `UPDATE ${this.table} SET ${sets.join(', ')} WHERE ${idColumn} = $${values.length + 1} RETURNING *`,
            [...values, id],
        );
        return row ? this.mapper(row) : null;
    }

    async delete(idColumn: string, id: unknown): Promise<boolean> {
        const result = await this.db.execute(`DELETE FROM ${this.table} WHERE ${idColumn} = $1`, [id]);
        return result.rowCount > 0;
    }
}
