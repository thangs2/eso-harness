import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Pool } from 'pg';
import type { DbExecutor } from '../../application/ports/db-executor.port.js';

@Injectable()
export class PgPoolService implements DbExecutor, OnModuleDestroy {
    private readonly pool: Pool;

    constructor() {
        const connectionString = process.env.ESO_DB_URL || process.env.ESO_TEST_DB_URL;
        if (!connectionString) throw new Error('ESO_DB_URL or ESO_TEST_DB_URL is required');
        // Keep pg's default parsers; column-specific mapping lives in repositories.
        this.pool = new Pool({ connectionString });
    }

    getPool(): Pool {
        return this.pool;
    }

    async query<T extends Record<string, any> = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]> {
        const result = await this.pool.query(sql, params as any[]);
        return result.rows as T[];
    }

    async queryOne<T extends Record<string, any> = Record<string, any>>(sql: string, params?: unknown[]): Promise<T | null> {
        const rows = await this.query<T>(sql, params);
        return rows[0] ?? null;
    }

    async execute(sql: string, params?: unknown[]): Promise<{ rowCount: number }> {
        const result = await this.pool.query(sql, params as any[]);
        return { rowCount: result.rowCount ?? 0 };
    }

    async onModuleDestroy(): Promise<void> {
        await this.pool.end();
    }
}
