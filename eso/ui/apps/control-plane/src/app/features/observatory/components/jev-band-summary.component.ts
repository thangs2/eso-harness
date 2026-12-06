import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { RouterLink } from '@angular/router';
import { CONTROL_PLANE_API_CLIENT } from '../../../core/tokens.js';
import type { JevBandStatsDto, JevBandSummaryDto } from '../../../../../../../libs/api-client/types.js';

type BandKey = 'auto' | 'confirm' | 'open';

interface BandRow {
    key: BandKey;
    label: string;
    /** True when the band has no turns at all — rendered as `not captured`, never as zeros. */
    empty: boolean;
    stats: JevBandStatsDto;
}

const BAND_ORDER: Array<{ key: BandKey; label: string }> = [
    { key: 'auto', label: 'auto' },
    { key: 'confirm', label: 'confirm' },
    { key: 'open', label: 'open' },
];

/**
 * W-JEV-7 — JEV band summary, descriptive only.
 *
 * Two rules are structural, not cosmetic:
 *   1. A band with `notCaptured` renders `not captured` and NO numbers. Substituting `0` would
 *      claim a measurement nobody made (`28` §2 luật 1).
 *   2. The panel never phrases a cause. It shows counts, the thresholds they were produced under,
 *      and the word "descriptive" — `28:64` forbids the overconfidence inference.
 */
@Component({
    selector: 'eso-jev-band-summary',
    standalone: true,
    imports: [MatButtonModule, RouterLink ],
    templateUrl: './jev-band-summary.component.html',
    styleUrl: './jev-band-summary.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class JevBandSummaryComponent {
    private readonly api = inject(CONTROL_PLANE_API_CLIENT, { optional: true });

    readonly consumerId = input<string>('');
    /** The grid owns the filter; this panel only asks for it when a mismatch exists. */
    readonly filterMismatch = output<void>();

    readonly summary = signal<JevBandSummaryDto | null>(null);
    readonly loading = signal(false);
    readonly error = signal('');

    constructor() {
        effect(() => {
            const id = this.consumerId();
            if (id) void this.load(id);
        });
    }

    readonly mismatchedTotal = computed(() =>
        this.rows().reduce((sum, row) => sum + (row.empty ? 0 : (row.stats.mismatched ?? 0)), 0));

    readonly rows = computed<BandRow[]>(() => {
        const summary = this.summary();
        return BAND_ORDER.map(({ key, label }) => {
            const stats = summary?.bands?.[key] ?? { turns: 0, notCaptured: true as const };
            return { key, label, empty: stats.notCaptured === true || stats.turns === 0, stats };
        });
    });

    readonly coverage = computed(() => {
        const summary = this.summary();
        if (!summary || summary.totalTurns === 0) return null;
        const captured = summary.totalTurns - summary.notCapturedTurns;
        return `${captured} / ${summary.totalTurns} turns carried a band`;
    });

    readonly denominators = computed(() => {
        const den = this.summary()?.criteriaDenominators;
        if (!den) return 'thresholds not available for this snapshot';
        return `mode ${den.mode} · auto ≥ ${den.autoThreshold} · confirm ≥ ${den.confirmThreshold}`;
    });

    async load(id = this.consumerId()): Promise<void> {
        if (!id) return;
        if (!this.api) {
            this.error.set('API client is not configured');
            return;
        }
        this.loading.set(true);
        this.error.set('');
        try {
            this.summary.set(await this.api.getJevBandSummary(id));
        } catch {
            this.error.set('Could not load the JEV band summary');
            this.summary.set(null);
        } finally {
            this.loading.set(false);
        }
    }
}
