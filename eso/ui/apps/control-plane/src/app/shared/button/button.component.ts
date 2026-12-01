import { Component, ChangeDetectionStrategy, input, output } from '@angular/core';

@Component({
    selector: 'eso-button',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './button.component.html',
})
export class ButtonComponent {
    readonly type = input<'button' | 'submit' | 'reset'>('button');
    readonly disabled = input<boolean>(false);
    readonly variant = input<'primary' | 'secondary' | 'danger'>('primary');

    readonly clicked = output<MouseEvent>();

    buttonClass(): string {
        return `btn btn-${this.variant()}`;
    }
}
