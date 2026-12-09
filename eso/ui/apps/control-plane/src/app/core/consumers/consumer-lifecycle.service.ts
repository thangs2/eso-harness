import { Injectable, inject } from '@angular/core';
import { CONTROL_PLANE_API_CLIENT } from '../tokens.js';
import { ConsumerRegistryStore } from '../../shared/consumer-registry/consumer-registry.store.js';
import type { ConsumerListResponse, ConsumerSummary } from '../../../../../../libs/api-client/types.js';

/** F-04 gateway. Kept out of ConsumerProfileService so list/profile and lifecycle can evolve apart. */
@Injectable({ providedIn: 'root' })
export class ConsumerLifecycleService {
    private readonly client = inject(CONTROL_PLANE_API_CLIENT, { optional: true });
    private readonly registry = inject(ConsumerRegistryStore);

    listDeleted(): Promise<ConsumerListResponse> {
        if (!this.client) return Promise.resolve({ items: [] });
        return this.client.listDeletedConsumers();
    }

    async retire(id: string): Promise<ConsumerSummary> { return this.run(() => this.requireClient().retireConsumer(id)); }
    async reactivate(id: string): Promise<ConsumerSummary> { return this.run(() => this.requireClient().reactivateConsumer(id)); }
    async remove(id: string): Promise<ConsumerSummary> { return this.run(() => this.requireClient().deleteConsumer(id)); }
    async restore(id: string): Promise<ConsumerSummary> { return this.run(() => this.requireClient().restoreConsumer(id)); }
    async purge(id: string, confirmId: string): Promise<ConsumerSummary> { return this.run(() => this.requireClient().purgeConsumer(id, confirmId)); }

    private async run(action: () => Promise<ConsumerSummary>): Promise<ConsumerSummary> {
        const result = await action();
        this.registry.bump();
        return result;
    }

    private requireClient() {
        if (!this.client) throw new Error('API client is not configured');
        return this.client;
    }
}
