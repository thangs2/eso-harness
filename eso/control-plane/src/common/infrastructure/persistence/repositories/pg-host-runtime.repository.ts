import type { DbExecutor } from '../../../application/ports/db-executor.port.js';
import { GenericPgRepository } from './generic-pg.repository.js';

export class PgHostRuntimeRepository extends GenericPgRepository<Record<string, any>, Record<string, any>> {
    constructor(db: DbExecutor) {
        super(db, 'platform.host_runtime', (row) => ({ ...row }), [
            { column: 'host_id', property: 'host_id' },
            { column: 'runtime_id', property: 'runtime_id' },
            { column: 'runtime_kind', property: 'runtime_kind' },
            { column: 'models', property: 'models', json: true },
            { column: 'model_tiers', property: 'model_tiers', json: true },
        ]);
    }

    listRuntimes() {
        return this.findMany('TRUE', [], 'host_id, runtime_id');
    }

    getRuntime(hostId: string, runtimeId: string) {
        return this.findOne('host_id = $1 AND runtime_id = $2', [hostId, runtimeId]);
    }
}
