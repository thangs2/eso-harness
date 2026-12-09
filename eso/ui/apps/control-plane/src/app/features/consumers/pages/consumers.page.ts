import { Component, ChangeDetectionStrategy, ElementRef, OnInit, computed, inject, signal, viewChild } from '@angular/core';
import { Router, RouterLink, ActivatedRoute } from '@angular/router';
import { DatePipe } from '@angular/common';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatMenuModule } from '@angular/material/menu';
import { MatSelectModule } from '@angular/material/select';
import { ConsumerLifecycleService } from '../../../core/consumers/consumer-lifecycle.service.js';
import type { ConsumerSummary } from '../../../../../../../libs/api-client/types.js';
import { purgeConfirmed, type LifecycleAction } from '../consumer-lifecycle.js';
import { ConsumersListStore } from '../state/consumers-list.store.js';

@Component({
    selector: 'eso-consumers-page',
    standalone: true,
    imports: [RouterLink, DatePipe, ReactiveFormsModule, MatButtonModule, MatFormFieldModule, MatMenuModule, MatSelectModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './consumers.page.html',
    styleUrl: './consumers.page.scss',
})
export class ConsumersPage implements OnInit {
    private readonly store = inject(ConsumersListStore);
    private readonly lifecycle = inject(ConsumerLifecycleService);
    private readonly router = inject(Router);
    private readonly route = inject(ActivatedRoute);
    private readonly confirmDialog = viewChild<ElementRef<HTMLDialogElement>>('confirmDialog');
    private readonly purgeDialog = viewChild<ElementRef<HTMLDialogElement>>('purgeDialog');
    private returnFocus: HTMLElement | null = null;

    readonly items = this.store.items;
    readonly readyCount = computed(() => this.items().filter((item) => item.status === 'ready').length);
    readonly latest = computed(() => {
        const dates = this.items().map((item) => item.updatedAt).filter(Boolean).sort();
        return dates.length ? dates[dates.length - 1].slice(0, 16).replace('T', ' ') : '';
    });
    readonly loading = this.store.loading;
    readonly error = this.store.error;
    readonly errorCode = this.store.errorCode;
    readonly statusFilter = this.store.filter;
    readonly deletedItems = this.store.deletedItems;
    readonly loadingDeleted = this.store.loadingDeleted;
    readonly actionError = signal('');
    readonly actionNotice = signal('');
    readonly busyId = signal<string | null>(null);
    readonly purgeTarget = signal<ConsumerSummary | null>(null);
    readonly purgeConfirm = new FormControl('', { nonNullable: true });
    readonly purgeError = signal('');
    readonly pending = signal<{ item: ConsumerSummary; action: LifecycleAction } | null>(null);
    readonly visible = this.store.visible;
    readonly confirmTitle = computed(() => {
        const p = this.pending();
        if (!p) return '';
        const verb = p.action === 'remove' ? 'Delete' : p.action.charAt(0).toUpperCase() + p.action.slice(1);
        return `${verb} ${p.item.id}?`;
    });
    readonly confirmBody = computed(() => {
        const action = this.pending()?.action;
        if (action === 'remove') return 'This is a soft delete: the schema and data are retained and the consumer can be restored from the Deleted filter.';
        if (action === 'retire') return 'Retire keeps the schema and data; the consumer becomes read-only and leaves the active list.';
        if (action === 'reactivate') return 'Reactivate returns the consumer to ready. Its schema and data were kept.';
        return 'Restore returns the soft-deleted consumer to ready.';
    });

    ngOnInit(): void {
        const status = this.route.snapshot.queryParamMap.get('status');
        if (status === 'ready' || status === 'retired' || status === 'deleted') this.statusFilter.set(status);
        void this.store.load();
        if (status === 'deleted') void this.store.loadDeleted();
    }

    onFilterChange(filter: 'all' | 'ready' | 'retired' | 'deleted'): void {
        void this.store.selectFilter(filter);
        this.actionError.set('');
        void this.router.navigate([], {
            queryParams: { status: filter === 'all' ? null : filter },
            queryParamsHandling: 'merge',
            replaceUrl: true,
        });
    }

    openConfirm(item: ConsumerSummary, action: LifecycleAction): void {
        this.returnFocus = document.activeElement as HTMLElement | null;
        this.pending.set({ item, action });
        const dialog = this.confirmDialog()?.nativeElement;
        if (dialog && !dialog.open) dialog.showModal();
    }

    closeConfirm(): void {
        this.pending.set(null);
        this.confirmDialog()?.nativeElement.close();
        this.returnFocus?.focus();
    }

    async runPending(): Promise<void> {
        const p = this.pending();
        if (!p) return;
        this.busyId.set(p.item.id);
        this.actionError.set('');
        this.actionNotice.set('');
        try {
            await this.lifecycle[p.action](p.item.id);
            this.actionNotice.set(`${p.action} succeeded for ${p.item.id}.`);
            this.closeConfirm();
            await this.store.reload();
        } catch (err) { this.setActionError(err); }
        finally { this.busyId.set(null); }
    }

    openPurge(item: ConsumerSummary): void {
        this.returnFocus = document.activeElement as HTMLElement | null;
        this.purgeTarget.set(item);
        this.purgeConfirm.setValue('');
        this.purgeError.set('');
        const dialog = this.purgeDialog()?.nativeElement;
        if (dialog && !dialog.open) dialog.showModal();
        queueMicrotask(() => document.getElementById('purge-confirm')?.focus());
    }

    closePurge(): void {
        this.purgeTarget.set(null);
        this.purgeConfirm.setValue('');
        this.purgeError.set('');
        const dialog = this.purgeDialog()?.nativeElement;
        if (dialog?.open) dialog.close();
        this.returnFocus?.focus();
    }

    purgeMatches(id: string): boolean {
        return purgeConfirmed(id, this.purgeConfirm.value);
    }

    async confirmPurge(): Promise<void> {
        const target = this.purgeTarget();
        if (!target) return;
        if (!this.purgeMatches(target.id)) { this.purgeError.set('PURGE_CONFIRM_MISMATCH — type the exact consumer id.'); return; }
        this.busyId.set(target.id);
        try {
            await this.lifecycle.purge(target.id, this.purgeConfirm.value);
            this.actionNotice.set(`purged ${target.id}.`);
            this.closePurge();
            await this.store.reload();
        } catch (err) {
            const e = err as { code?: string; detail?: string; message?: string };
            this.purgeError.set(`${e?.code || 'PURGE_FAILED'} — ${e?.detail || e?.message || 'Purge failed'}`);
        } finally { this.busyId.set(null); }
    }

    private setActionError(err: unknown): void {
        const e = err as { status?: number; code?: string; detail?: string; message?: string };
        this.actionError.set(`${e?.code || (e?.status === 404 ? 'CONSUMER_NOT_FOUND' : 'LIFECYCLE_FAILED')} — ${e?.detail || e?.message || 'Lifecycle action failed'}`);
    }
}
