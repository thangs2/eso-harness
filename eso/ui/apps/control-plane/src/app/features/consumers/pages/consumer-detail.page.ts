import { Component, ChangeDetectionStrategy, OnInit, inject, signal, computed } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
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
    private readonly reconciliation = inject(ReconciliationService);
    readonly profile = signal<ConsumerProfile | null>(null);
    readonly error = signal<string | null>(null);
    readonly errorCode = signal('');
    readonly created = signal(false);
    readonly gapCount = computed(() => this.reconciliation.gaps().filter((g) => g.status === 'open').length);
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

    enabled(map: Record<string, unknown>): string {
        const keys = Object.entries(map || {})
            .filter(([, value]) => value === true)
            .map(([key]) => key);
        return keys.length ? keys.join(', ') : '—';
    }
}
