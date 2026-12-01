import { ChangeDetectionStrategy, Component, ElementRef, ViewChild, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { EvidenceEffectivenessView } from '../evidence-effectiveness.selectors.js';

/**
 * 5-Axis Evidence Effectiveness panel ("Bằng chứng có hiệu quả hay không").
 * Placed right below RequestHero on Observatory v2 Detail so operators can immediately
 * judge Retrieval Precision, Sufficiency Coverage, Evidence Basis, Execution Impact,
 * and Closed-Loop Learn → Train handoffs strictly from real backend evidence (BR-12).
 */
@Component({
    selector: 'eso-evidence-effectiveness',
    standalone: true,
    imports: [RouterLink],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './evidence-effectiveness-panel.component.html',
    styleUrl: './evidence-effectiveness-panel.component.scss',
})
export class EvidenceEffectivenessPanelComponent {
    readonly view = input.required<EvidenceEffectivenessView>();
    readonly consumerId = input<string>('');

    @ViewChild('filesDialog') private filesDialog?: ElementRef<HTMLDialogElement>;

    /** Open the full retrieval list; `showModal()` gives focus trap, Esc and backdrop for free. */
    openFiles(): void {
        this.filesDialog?.nativeElement.showModal();
    }

    closeFiles(): void {
        this.filesDialog?.nativeElement.close();
    }

    /** A click on the backdrop lands on the dialog itself, never on the panel. */
    onSheetBackdrop(event: MouseEvent): void {
        if (event.target === this.filesDialog?.nativeElement) this.closeFiles();
    }

    stateLabel(state: string): string {
        if (state === 'strong') return 'Strong';
        if (state === 'partial') return 'Partial';
        if (state === 'weak') return 'Weak';
        return 'Not captured';
    }

    formatDuration(ms: number | null): string {
        if (ms === null) return 'n/a';
        if (ms < 1000) return `${ms} ms`;
        return `${(ms / 1000).toFixed(1)} s`;
    }

    formatTokens(total: number | null, estimated: boolean): string {
        if (total === null) return 'n/a';
        const formatted = total >= 1000 ? `${(total / 1000).toFixed(1)}k` : String(total);
        return estimated ? `${formatted}~` : formatted;
    }
}
