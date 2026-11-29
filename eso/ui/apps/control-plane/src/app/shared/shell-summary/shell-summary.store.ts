import { Injectable, computed, signal } from '@angular/core';

/**
 * G-71 — the one number the app shell needs from a feature.
 *
 * The shell renders a badge with the count of open reconciliation gaps. It used to take that
 * number by injecting `ReconciliationService`, which is a `features/consumers` service — a real
 * boundary violation (`layout/` must not import `features/`), and the checker flagged it. The
 * service also carries per-consumer state (`gapsByConsumer` is private, keyed by the ACTIVE
 * consumer), so moving the service down here would have dragged feature state into shared/.
 *
 * The shape that keeps both laws: shared owns only the number and who reported it, and the feature
 * that actually computes gaps publishes here. Neither side knows about the other.
 *
 * Why `consumerId` is stored alongside the count: the badge must not show one consumer's gap count
 * while another is selected. The shell reads with the id it is Displaying, and a stale publish for a
 * different consumer reads as 0 rather than as somebody else's number.
 */
@Injectable({ providedIn: 'root' })
export class ShellSummaryStore {
    private readonly entry = signal<{ consumerId: string; openGapCount: number } | null>(null);

    /** Called by the feature that owns the data. Cheap and idempotent; safe to call on each recompute. */
    publishOpenGapCount(consumerId: string, openGapCount: number): void {
        const id = String(consumerId ?? '');
        const count = Number.isFinite(openGapCount) && openGapCount > 0 ? Math.trunc(openGapCount) : 0;
        const current = this.entry();
        if (current && current.consumerId === id && current.openGapCount === count) return;
        this.entry.set({ consumerId: id, openGapCount: count });
    }

    /** The count for ONE consumer. A publish for any other consumer is not this consumer's badge. */
    openGapCountFor(consumerId: string): number {
        const current = this.entry();
        if (!current || !consumerId || current.consumerId !== String(consumerId)) return 0;
        return current.openGapCount;
    }

    /** Signal form, for a `computed()` in a template. */
    countFor(consumerId: string) {
        return computed(() => this.openGapCountFor(consumerId));
    }
}
