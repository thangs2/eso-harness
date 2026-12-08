import { Inject, Injectable } from '@nestjs/common';

import { PgPlatformStore } from '../../../platform/registry/store.js';
import { PlatformError } from '../../../platform/registry/errors.js';
import { SCOPED_DB } from '../../../common/infrastructure/persistence/pg-persistence.module.js';
import type { ScopedDb } from '../../../common/db/isolation.js';
import { SchemaProvisioningService } from '../../../provisioning/schema/schema-provisioning.service.js';
import { MaterialProvisioningService } from '../../../provisioning/material/material-provisioning.service.js';
import { ProvisioningStateService } from '../../../provisioning/state/provisioning-state.service.js';
import { ensureMemorySchema } from '../../store/postgres.store.js';

@Injectable()
export class PlatformProvisioningService {
    constructor(
        private readonly store: PgPlatformStore,
        @Inject(SCOPED_DB) private readonly scoped: ScopedDb,
        private readonly schema: SchemaProvisioningService,
        private readonly material: MaterialProvisioningService,
        private readonly state: ProvisioningStateService,
    ) {}

    async provision(id: string, body: any) {
        try {
            const schema = await this.schema.provision(id);
            await ensureMemorySchema(this.scoped, id);
            await this.material.provision(id, { profile: body?.profile, zones: body?.zones });
            const setup = await this.state.persistSetup(id, { expectReady: true, status: 'ready' });
            return {
                consumer: id,
                status: 'provisioned',
                schema: schema.schemaName,
                material: {
                    agents: true,
                    harness: '.harness/config.json',
                    manifest: '.harness/manifest.json',
                },
                setup: { ready: setup.setup.ready, updated_at: setup.setup.updatedAt },
            };
        } catch (error) {
            await this.store.setStatus(id, 'error', new Date().toISOString());
            throw error;
        }
    }

    /** BUG-38 — compensate a failed canonical create before reraising. */
    async provisionNew(id: string, body: any) {
        try {
            return await this.provision(id, body);
        } catch (error) {
            try { await this.store.dropSchema(id); } catch { /* best effort */ }
            try { await this.store.removeConsumer(id); } catch { /* best effort */ }
            if (error instanceof PlatformError) throw error;
            throw new PlatformError('PROVISION_FAILED', String((error as Error)?.message || error));
        }
    }

    readSetup(id: string) {
        return this.state.readSetup(id);
    }

    reprovision(id: string, body: any) {
        return this.material.provision(id, { profile: body?.profile, zones: body?.zones, preserveProfileHash: Boolean(body?.preserveProfileHash) });
    }
}
