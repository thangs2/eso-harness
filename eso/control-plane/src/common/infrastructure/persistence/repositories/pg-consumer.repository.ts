import type { DbExecutor } from '../../../application/ports/db-executor.port.js';
import { GenericPgRepository } from './generic-pg.repository.js';
import type { ConsumerRecord } from '../../../../platform/registry/types.js';

function toIso(value: unknown): string {
    return value instanceof Date ? value.toISOString() : String(value ?? '');
}

function mapConsumer(row: any): ConsumerRecord {
    return {
        id: row.id,
        name: row.name,
        root: row.root,
        sdlcRoot: row.sdlc_root ?? null,
        schemaName: row.schema_name,
        status: row.status,
        version: Number(row.version),
        storageMode: 'schema',
        materializedHash: row.materialized_hash ?? null,
        createdAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
    };
}

export class PgConsumerRepository extends GenericPgRepository<Record<string, any>, ConsumerRecord> {
    constructor(db: DbExecutor) {
        super(db, 'platform.consumer', mapConsumer, [
            { column: 'id', property: 'id' },
            { column: 'name', property: 'name' },
            { column: 'root', property: 'root' },
            { column: 'status', property: 'status' },
            { column: 'version', property: 'version' },
        ]);
    }

    getConsumer(id: string) {
        return this.findById('id', id);
    }
}
