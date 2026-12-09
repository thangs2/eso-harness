import { Injectable, computed, inject, signal } from '@angular/core';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
import { ConsumerLifecycleService } from '../../../core/consumers/consumer-lifecycle.service.js';
import type { ConsumerSummary } from '../../../../../../../libs/api-client/types.js';
import { filterConsumers } from '../consumer-lifecycle.js';

export type StatusFilter = 'all' | 'ready' | 'retired' | 'deleted';

@Injectable({ providedIn: 'root' })
export class ConsumersListStore {
    private readonly profiles = inject(ConsumerProfileService);
    private readonly lifecycle = inject(ConsumerLifecycleService);

    readonly items = signal<ConsumerSummary[]>([]);
    readonly deletedItems = signal<ConsumerSummary[]>([]);
    readonly filter = signal<StatusFilter>('all');
    readonly loading = signal(true);
    readonly loadingDeleted = signal(false);
    readonly error = signal<string | null>(null);
    readonly errorCode = signal('');
    readonly visible = computed(() => {
        const filter = this.filter();
        return filter === 'deleted' ? this.deletedItems() : filterConsumers(this.items(), filter);
    });

    async load(): Promise<void> {
        this.loading.set(true);
        this.error.set(null);
        try { this.items.set((await this.profiles.list()).items || []); }
        catch (err) {
            const e = err as { status?: number; code?: string; detail?: string; message?: string };
            this.errorCode.set(e?.status === 401 || e?.status === 403 ? 'CONS_DENIED' : 'CONS_UPSTREAM_FAILED');
            this.error.set(`${e?.detail || e?.message || 'Unable to load consumers'}`);
        } finally { this.loading.set(false); }
    }

    async loadDeleted(): Promise<void> {
        this.loadingDeleted.set(true);
        try { this.deletedItems.set((await this.lifecycle.listDeleted()).items || []); }
        catch (err) { this.error.set(`${(err as Error)?.message || 'Unable to load deleted consumers'}`); }
        finally { this.loadingDeleted.set(false); }
    }

    async selectFilter(filter: StatusFilter): Promise<void> {
        this.filter.set(filter);
        if (filter === 'deleted') await this.loadDeleted();
    }

    async reload(): Promise<void> {
        await this.load();
        if (this.filter() === 'deleted') await this.loadDeleted();
    }
}
