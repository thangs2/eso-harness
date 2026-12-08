import type { Pool, PoolClient } from 'pg';
import type { DbExecutor } from '../../application/ports/db-executor.port.js';

function jsonbPositions(sql: string): Set<number> {
    const positions = new Set<number>();
    for (const match of sql.matchAll(/\$(\d+)\s*::\s*jsonb/gi)) positions.add(Number(match[1]));
    return positions;
}

/**
 * pg serializes JS arrays as PostgreSQL array literals. When the placeholder is
 * explicitly cast to ::jsonb, the value must be a JSON string instead. Objects
 * are also stringified here so no driver-level surprise leaks into SQL.
 */
function normalizeParams(sql: string, params?: unknown[]): unknown[] | undefined {
    if (!params) return params;
    const positions = jsonbPositions(sql);
    if (positions.size === 0) return params;
    return params.map((value, index) => {
        if (!positions.has(index + 1) || value === null || value === undefined) return value;
        if (typeof value === 'object' && !(value instanceof Date) && !(typeof Buffer !== 'undefined' && Buffer.isBuffer(value))) {
            return JSON.stringify(value);
        }
        return value;
    });
}

let savepointSequence = 0;

/**
 * Thin adapter that preserves the `.unsafe()` / `.begin()` contract used by
 * PgPlatformStore during the strangler. `.unsafe()` returns rows directly
 * (like the legacy driver), never the pg QueryResult wrapper. Nested `.begin()` uses
 * SAVEPOINTs so withSearchPath()/transaction() can compose safely.
 */
export class PgSqlRunner implements DbExecutor {
    constructor(
        private readonly pool: Pool,
        private readonly client?: PoolClient,
        private readonly depth = 0,
    ) {}

    async unsafe<T extends Record<string, any> = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]> {
        return this.query<T>(sql, params);
    }

    async query<T extends Record<string, any> = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]> {
        const values = normalizeParams(sql, params);
        const result = this.client
            ? await this.client.query(sql, values as any[])
            : await this.pool.query(sql, values as any[]);
        return result.rows as T[];
    }

    async queryOne<T extends Record<string, any> = Record<string, any>>(sql: string, params?: unknown[]): Promise<T | null> {
        const rows = await this.query<T>(sql, params);
        return rows[0] ?? null;
    }

    async execute(sql: string, params?: unknown[]): Promise<{ rowCount: number }> {
        const values = normalizeParams(sql, params);
        const result = this.client
            ? await this.client.query(sql, values as any[])
            : await this.pool.query(sql, values as any[]);
        return { rowCount: result.rowCount ?? 0 };
    }

    async begin<T>(fn: (tx: PgSqlRunner) => Promise<T>): Promise<T> {
        if (this.client) {
            const savepoint = `eso_sp_${this.depth}_${++savepointSequence}`;
            await this.client.query(`SAVEPOINT ${savepoint}`);
            try {
                const tx = new PgSqlRunner(this.pool, this.client, this.depth + 1);
                const result = await fn(tx);
                await this.client.query(`RELEASE SAVEPOINT ${savepoint}`);
                return result;
            } catch (error) {
                await this.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => undefined);
                throw error;
            }
        }

        const client = await this.pool.connect();
        try {
            await client.query('BEGIN');
            const tx = new PgSqlRunner(this.pool, client, 1);
            const result = await fn(tx);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
    }

    async close(): Promise<void> {
        if (!this.client) await this.pool.end();
    }
}
