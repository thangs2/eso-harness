import type { DbExecutor } from '../../../application/ports/db-executor.port.js';
import { GenericPgRepository } from './generic-pg.repository.js';
import type { StackVersionRecord } from '../../../../platform/registry/types.js';

function toIso(value: unknown): string {
    return value instanceof Date ? value.toISOString() : String(value ?? '');
}

function mapStackVersion(row: any): StackVersionRecord {
    return {
        consumerId: row.consumer_id,
        version: Number(row.version),
        status: row.status,
        layers: typeof row.layers === 'string' ? JSON.parse(row.layers) : (row.layers || []),
        publishedAt: row.published_at ? toIso(row.published_at) : null,
        createdAt: toIso(row.created_at),
    };
}

export class PgStackVersionRepository extends GenericPgRepository<Record<string, any>, StackVersionRecord> {
    constructor(db: DbExecutor) {
        super(db, 'platform.harness_stack_version', mapStackVersion, [
            { column: 'consumer_id', property: 'consumerId' },
            { column: 'version', property: 'version' },
            { column: 'status', property: 'status' },
            { column: 'layers', property: 'layers', json: true },
        ]);
    }

    listByConsumer(consumerId: string) {
        return this.findMany('consumer_id = $1', [consumerId], 'version DESC');
    }
}
