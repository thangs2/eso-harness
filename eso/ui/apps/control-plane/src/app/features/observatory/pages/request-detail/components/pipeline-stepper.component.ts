import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, input, output } from '@angular/core';
import { SectionHintComponent, type SectionHintItem } from '../../../../../shared/section-hint.component.js';
import type { StepperStageView } from '../request-detail.models.js';

/**
 * Pipeline stepper — ESO v2 (8 stages). One circular icon per stage with a status ring, a single
 * selected state, and an evidence counter. A step opens its evidence; a linked tab is a separate
 * action inside the step card (CR-042 contract).
 */
@Component({
    selector: 'eso-pipeline-stepper',
    standalone: true,
    imports: [SectionHintComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './pipeline-stepper.component.html',
    styleUrl: './pipeline-stepper.component.scss',
})
export class PipelineStepperComponent {
    readonly stages = input<StepperStageView[]>([]);
    readonly selectedStepId = input<string | null>(null);
    readonly evidencedSteps = input<number | null>(null);
    readonly stepSelected = output<string>();

    private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

    readonly hint: { summary: string; items: SectionHintItem[] } = {
        summary: 'Eight fixed ESO v2 stages. The ring colour is the evidence status of that stage for THIS trace; selecting a step opens its evidence without switching the tab.',
        items: [
            { label: 'emerald', text: 'At least one OK observation proves the stage ran.' },
            { label: 'amber', text: 'The stage ran but a gap/attention signal is recorded (for example score below 100).' },
            { label: 'sky', text: 'Informational: something was observed, but no pass/fail proof is attached.' },
            { label: 'slate', text: 'No observation for this stage in this trace — not recorded, not zero.' },
            { label: 'count', text: 'Stages that found proof for their own question. 4/8 means the other four stages have no proof on this trace. The count is the same figure the coverage axis shows.' },
            { label: 'ring', text: 'The ring colour is the stage\'s own finding — not the count. A stage can hold a value and still carry no proof (step 1: the prompt is known but the law was never read), so it stays un-evidenced.' },
            { label: 'number', text: 'The stage order (1→8), fixed by the pipeline; it is not a turn sequence.' },
            { label: 'sub-line', text: 'The stage\'s own metric. "not recorded" means the host sent no value; ESO never fills it in.' },
        ],
    };

    /**
     * Stages that found proof for their own question. The backend count is authoritative; the local
     * count uses the per-stage `evidenced` flag so both always agree. It must never fall back to
     * `status`, which is presentation only — that fallback is what made this header disagree with
     * the 5-Axis "steps" figure on the same screen.
     */
    readonly evidenced = computed(() => {
        const reported = this.evidencedSteps();
        if (reported !== null) return reported;
        return this.stages().filter((stage) => stage.evidenced === true).length;
    });

    /** No declared flag anywhere ⇒ the payload predates it; say so instead of inventing a count. */
    readonly evidencedDeclared = computed(() => this.stages().some((stage) => typeof stage.evidenced === 'boolean'));

    /** One consistent stroke icon per stage — no emoji/text glyphs. */
    iconPath(id: string): string {
        switch (id) {
            case 'intake-law':
                return 'M7 3h7l4 4v14H7z M14 3v5h4 M10 12h5 M10 16h5';
            case 'decision-jev':
                return 'M6 4v6a4 4 0 0 0 4 4h8 M6 4a1.5 1.5 0 1 0 0-.001 M18 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4 M6 20a1.5 1.5 0 1 0 0-.001';
            case 'evidence-recon':
                return 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14 M16 16l4 4';
            case 'sufficiency':
                // Gauge: a ~240° dial spanning y 2→18 (centred on 12) with a needle at 45°.
                // The previous path was a 180° arc on y 6→14: it read as a stray semicircle sitting in the
                // lower half of the badge, unlike every other 18px icon.
                return 'M6.5 18.5a7 7 0 1 1 11 0 M12 12l3.4-3.4 M12 12h.01';
            case 'slp':
                return 'M12 4a2 2 0 1 0 0 4 2 2 0 0 0 0-4 M5 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4 M19 16a2 2 0 1 0 0 4 2 2 0 0 0 0-4 M12 8v4 M12 12l-5 4 M12 12l5 4';
            case 'execution':
                return 'M5 4l14 8-14 8z M5 4v16';
            case 'seal':
                return 'M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z M9 12l2 2 4-4';
            case 'report':
                return 'M7 3h10v18H7z M10 8h4 M10 12h4 M10 16h4';
            default:
                return 'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16';
        }
    }

    /** Normalise backend subs that leak raw enum words ("none") into readable copy. */
    displaySub(sub: string): string {
        return String(sub || '')
            .replace(/\bnone\b/g, 'not recorded')
            .replace(/\bnot captured\b/g, 'not captured');
    }

    select(id: string): void {
        this.stepSelected.emit(id);
    }

    /** Arrow keys/Home/End move the single selection and keep focus on the moved step. */
    onKeydown(event: KeyboardEvent, index: number): void {
        const list = this.stages();
        if (!list.length) return;
        let next = index;
        switch (event.key) {
            case 'ArrowLeft':
                next = (index - 1 + list.length) % list.length;
                break;
            case 'ArrowRight':
                next = (index + 1) % list.length;
                break;
            case 'Home':
                next = 0;
                break;
            case 'End':
                next = list.length - 1;
                break;
            case 'Enter':
            case ' ':
                event.preventDefault();
                this.stepSelected.emit(list[index].id);
                return;
            default:
                return;
        }
        event.preventDefault();
        this.stepSelected.emit(list[next].id);
        requestAnimationFrame(() => {
            const buttons = this.host.nativeElement.querySelectorAll<HTMLButtonElement>('.pipeline-step');
            buttons[next]?.focus();
        });
    }
}
