import { ChangeDetectionStrategy, Component, ElementRef, ViewChild, input } from '@angular/core';
import type { TurnVerdictView } from '../request-detail.models.js';

/**
 * Long-form explainer for the Turn verdict. The card stays dense; this dialog carries the full
 * model: what the verdict is for, how it is computed, every level, the score arithmetic, the gap
 * catalogue, the current trace worked example, and what it does NOT affect.
 */
@Component({
    selector: 'eso-verdict-guide',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './verdict-guide.component.html',
    styleUrl: './verdict-guide.component.scss',
})
export class VerdictGuideComponent {
    readonly verdict = input<TurnVerdictView | null>(null);

    @ViewChild('dialog') private dialog?: ElementRef<HTMLDialogElement>;

    open(): void {
        this.dialog?.nativeElement.showModal();
    }

    close(): void {
        this.dialog?.nativeElement.close();
    }

    onBackdrop(event: MouseEvent): void {
        if (event.target === this.dialog?.nativeElement) this.close();
    }
}
