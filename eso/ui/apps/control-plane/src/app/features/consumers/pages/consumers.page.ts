import { Component, ChangeDetectionStrategy, OnInit, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DatePipe } from '@angular/common';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
import type { ConsumerSummary } from '../../../../../../../libs/api-client/types.js';
import { filterConsumers, purgeConfirmed } from '../consumer-lifecycle.js';

@Component({
    selector: 'eso-consumers-page',
    standalone: true,
    imports: [RouterLink, DatePipe, MatButtonModule, MatFormFieldModule, MatSelectModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './consumers.page.html',
    styleUrl: './consumers.page.scss',
})
export class ConsumersPage implements OnInit {
    private readonly service = inject(ConsumerProfileService);
    readonly items = signal<ConsumerSummary[]>([]);
    readonly readyCount = computed(() => this.items().filter((item) => item.status === 'ready').length);
    readonly latest = computed(() => {
        const dates = this.items().map((item) => item.updatedAt).filter(Boolean).sort();
        return dates.length ? dates[dates.length - 1].slice(0, 16).replace('T', ' ') : '';
    });
    readonly loading = signal(true);
    readonly error = signal<string | null>(null);
    readonly errorCode = signal('');
    readonly statusFilter = signal<'all' | 'ready' | 'retired' | 'deleted'>('all');
    readonly deletedItems = signal<ConsumerSummary[]>([]);
    readonly loadingDeleted = signal(false);
    readonly actionError = signal('');
    readonly busyId = signal<string | null>(null);
    readonly purgeTarget = signal<ConsumerSummary | null>(null);
    readonly purgeConfirm = signal('');
    readonly purgeError = signal('');
    readonly visible = computed(() => {
        const filter = this.statusFilter();
        if (filter === 'deleted') return this.deletedItems();
        return filterConsumers(this.items(), filter);
    });

    onFilterChange(filter: 'all' | 'ready' | 'retired' | 'deleted'): void {
        this.statusFilter.set(filter);
        this.actionError.set('');
        if (filter === 'deleted') void this.loadDeleted();
    }

    private async loadDeleted(): Promise<void> {
        this.loadingDeleted.set(true);
        try { this.deletedItems.set((await this.service.listDeleted()).items || []); }
        catch (err) { this.setActionError(err); }
        finally { this.loadingDeleted.set(false); }
    }

    confirmAndAct(item: ConsumerSummary, action: 'retire' | 'reactivate' | 'remove' | 'restore'): void {
        const verb = action === 'remove' ? 'Delete' : action.charAt(0).toUpperCase() + action.slice(1);
        if (!globalThis.confirm(`${verb} consumer ${item.id}? ${action === 'remove' ? 'Data is retained; use Purge to remove it permanently.' : ''}`)) return;
        void this.act(item, action);
    }

    async act(item: ConsumerSummary, action: 'retire' | 'reactivate' | 'remove' | 'restore'): Promise<void> {
        this.busyId.set(item.id);
        this.actionError.set('');
        try {
            await this.service[action](item.id);
            await this.reload();
        } catch (err) { this.setActionError(err); }
        finally { this.busyId.set(null); }
    }

    openPurge(item: ConsumerSummary): void {
        this.purgeTarget.set(item);
        this.purgeConfirm.set('');
        this.purgeError.set('');
    }

    closePurge(): void { this.purgeTarget.set(null); this.purgeConfirm.set(''); this.purgeError.set(''); }

    async confirmPurge(): Promise<void> {
        const target = this.purgeTarget();
        if (!target) return;
        if (!purgeConfirmed(target.id, this.purgeConfirm())) { this.purgeError.set('PURGE_CONFIRM_MISMATCH — type the exact consumer id.'); return; }
        this.busyId.set(target.id);
        try {
            await this.service.purge(target.id, this.purgeConfirm());
            this.closePurge();
            await this.reload();
        } catch (err) {
            const e = err as { code?: string; detail?: string; message?: string };
            this.purgeError.set(`${e?.code || 'PURGE_FAILED'} — ${e?.detail || e?.message || 'Purge failed'}`);
        } finally { this.busyId.set(null); }
    }

    private async reload(): Promise<void> {
        this.items.set((await this.service.list()).items || []);
        if (this.statusFilter() === 'deleted') await this.loadDeleted();
    }

    private setActionError(err: unknown): void {
        const e = err as { status?: number; code?: string; detail?: string; message?: string };
        this.actionError.set(`${e?.code || (e?.status === 404 ? 'CONSUMER_NOT_FOUND' : 'LIFECYCLE_FAILED')} — ${e?.detail || e?.message || 'Lifecycle action failed'}`);
    }

    ngOnInit(): void {
        this.service
            .list()
            .then((res) => this.items.set(res.items || []))
            .catch((err) => {
                const status = (err as { status?: number })?.status;
                this.errorCode.set(status === 401 || status === 403 ? 'CONS_DENIED' : 'CONS_UPSTREAM_FAILED');
                this.error.set((err as { detail?: string; message?: string })?.detail || (err as Error)?.message || 'Unable to load consumers');
            })
            .finally(() => this.loading.set(false));
    }
}
