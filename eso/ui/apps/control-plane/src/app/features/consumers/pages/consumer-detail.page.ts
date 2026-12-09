import { Component, ChangeDetectionStrategy, ElementRef, OnInit, inject, signal, computed, viewChild } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
import { ConsumerLifecycleService } from '../../../core/consumers/consumer-lifecycle.service.js';
import { ReconciliationService } from '../services/reconciliation.service.js';
import type { ConsumerProfile } from '../../../../../../../libs/api-client/types.js';

@Component({
    selector: 'eso-consumer-detail-page',
    standalone: true,
    imports: [MatButtonModule, RouterLink],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './consumer-detail.page.html',
    styleUrl: './consumer-detail.page.scss',
})
export class ConsumerDetailPage implements OnInit {
    private readonly service = inject(ConsumerProfileService);
    private readonly lifecycle = inject(ConsumerLifecycleService);
    private readonly route = inject(ActivatedRoute);
    private readonly router = inject(Router);
    private readonly reconciliation = inject(ReconciliationService);
    readonly profile = signal<ConsumerProfile | null>(null);
    readonly error = signal<string | null>(null);
    readonly errorCode = signal('');
    readonly created = signal(false);
    readonly gapCount = computed(() => this.reconciliation.gaps().filter((g) => g.status === 'open').length);
    readonly actionError = signal('');
    readonly busy = signal(false);
    readonly pending = signal<'retire' | 'remove' | null>(null);
    private readonly lifecycleDialog = viewChild<ElementRef<HTMLDialogElement>>('lifecycleDialog');
    private returnFocus: HTMLElement | null = null;
    readonly stagedCount = computed(() => this.reconciliation.gaps().filter((g) => g.status === 'staged_in_inbox').length);

    ngOnInit(): void {
        const id = this.route.snapshot.paramMap.get('id')!;
        this.created.set(this.route.snapshot.queryParamMap.get('created') === '1');
        if (id) {
            this.reconciliation.setActiveConsumer(id);
            void this.reconciliation.loadGaps(id).catch(() => {
                // non-blocking
            });
        }
        this.service
            .get(id)
            .then((profile) => this.profile.set(profile))
            .catch((err) => {
                const status = (err as { status?: number })?.status;
                this.errorCode.set(status === 404 ? 'DETAIL_NOT_FOUND' : status === 401 || status === 403 ? 'DETAIL_DENIED' : 'DETAIL_UPSTREAM_FAILED');
                this.error.set((err as { detail?: string; message?: string })?.detail || (err as Error)?.message || 'Unable to load consumer');
            });
    }


    openLifecycle(action: 'retire' | 'remove'): void {
        this.returnFocus = document.activeElement as HTMLElement | null;
        this.pending.set(action);
        this.actionError.set('');
        const dialog = this.lifecycleDialog()?.nativeElement;
        if (dialog && !dialog.open) dialog.showModal();
    }

    closeLifecycle(): void {
        this.pending.set(null);
        this.lifecycleDialog()?.nativeElement.close();
        this.returnFocus?.focus();
    }

    async confirmLifecycle(): Promise<void> {
        const p = this.profile();
        const action = this.pending();
        if (!p || !action) return;
        this.busy.set(true); this.actionError.set('');
        try {
            if (action === 'retire') await this.lifecycle.retire(p.id);
            else await this.lifecycle.remove(p.id);
            await this.router.navigate(['/consumers']);
        } catch (err) {
            const e = err as { code?: string; detail?: string; message?: string };
            this.actionError.set(`${e?.code || (action === 'retire' ? 'RETIRE_FAILED' : 'DELETE_FAILED')} — ${e?.detail || e?.message || 'Lifecycle action failed'}`);
        } finally { this.busy.set(false); }
    }

    enabled(map: Record<string, unknown>): string {
        const keys = Object.entries(map || {})
            .filter(([, value]) => value === true)
            .map(([key]) => key);
        return keys.length ? keys.join(', ') : '—';
    }
}
