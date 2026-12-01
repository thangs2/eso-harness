import { Component, ChangeDetectionStrategy, input, output } from '@angular/core';

/**
 * The six UX states are a closed set (sdlc/08.ui-design/03.states.md §1):
 * empty · loading · error · denied · partial · stale. `READY` is the content
 * branch, not a seventh ST state — ST6 means **stale only**.
 */
export type UXState =
    | 'ST1_EMPTY'
    | 'ST2_LOADING'
    | 'ST3_FAILED'
    | 'ST4_DENIED'
    | 'ST5_PARTIAL'
    | 'ST6_STALE'
    | 'READY';

/**
 * Shared State Frame Component (Angular 22 / OnPush / Standalone)
 * Implements 6 UX States per SKILL.md §5 and WCAG 2.2 AA accessibility per §6.
 */
@Component({
    selector: 'eso-state-frame',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './state-frame.component.html',
})
export class StateFrameComponent {
    readonly state = input.required<UXState>();
    readonly errorMessage = input<string | null>(null);
    readonly emptyMessage = input<string>('No data yet');

    // AC-UI-01-05/06: counts and ratios are data. `null` means "not recorded",
    // and the frame then says nothing about it — a default 0 or 100% would be
    // false certainty on exactly the states that exist to warn.
    readonly missingCount = input<number | null>(null);
    readonly coverage = input<number | null>(null);

    readonly retry = output<void>();
    readonly action = output<string>();

    private coverageText(): string | null {
        const ratio = this.coverage();
        if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return null;
        return `${Math.round(ratio * 100)}%`;
    }

    partialLabel(): string {
        const missing = this.missingCount();
        const coverage = this.coverageText();
        const missingText = missing === null || missing === undefined ? 'Partial data missing' : `${missing} missing elements`;
        return coverage === null ? missingText : `${missingText} (Coverage: ${coverage})`;
    }

    staleLabel(): string {
        const coverage = this.coverageText();
        return coverage === null
            ? 'Data may be stale or coverage is low. Please refresh.'
            : `Graph coverage ${coverage} — decisions may be wrong.`;
    }
}
