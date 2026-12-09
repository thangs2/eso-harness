import { Component, ChangeDetectionStrategy, OnInit, inject, signal, computed } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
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


    async retire(): Promise<void> {
        const p = this.profile();
        if (!p || !globalThis.confirm(`Retire consumer ${p.id}? Data and schema are kept.`)) return;
        this.busy.set(true); this.actionError.set('');
        try { await this.service.retire(p.id); await this.router.navigate(['/consumers']); }
        catch (err) { const e = err as { code?: string; detail?: string; message?: string }; this.actionError.set(`${e?.code || 'RETIRE_FAILED'} — ${e?.detail || e?.message || 'Retire failed'}`); }
        finally { this.busy.set(false); }
    }

    async softDelete(): Promise<void> {
        const p = this.profile();
        if (!p || !globalThis.confirm(`Delete consumer ${p.id}? It is hidden but data is retained; restore from /consumers.`)) return;
        this.busy.set(true); this.actionError.set('');
        try { await this.service.remove(p.id); await this.router.navigate(['/consumers']); }
        catch (err) { const e = err as { code?: string; detail?: string; message?: string }; this.actionError.set(`${e?.code || 'DELETE_FAILED'} — ${e?.detail || e?.message || 'Delete failed'}`); }
        finally { this.busy.set(false); }
    }

    enabled(map: Record<string, unknown>): string {
        const keys = Object.entries(map || {})
            .filter(([, value]) => value === true)
            .map(([key]) => key);
        return keys.length ? keys.join(', ') : '—';
    }
}
