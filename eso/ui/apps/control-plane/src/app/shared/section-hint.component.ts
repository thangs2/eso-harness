import { ChangeDetectionStrategy, Component, input } from '@angular/core';

export interface SectionHintItem {
    label: string;
    text: string;
}

/**
 * One consistent "?" affordance for section headers. Native <details> gives keyboard and
 * screen-reader behaviour; the panel is absolute so opening it never moves the layout.
 * Use it to say what the section answers and what each value means.
 */
@Component({
    selector: 'eso-section-hint',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './section-hint.component.html',
    styleUrl: './section-hint.component.scss',
})
export class SectionHintComponent {
    readonly summary = input.required<string>();
    readonly items = input<readonly SectionHintItem[]>([]);
}
