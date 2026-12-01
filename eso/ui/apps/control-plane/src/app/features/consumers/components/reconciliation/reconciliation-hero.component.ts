import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import type { ReconciliationScanScope } from '../../models/reconciliation.models.js';

@Component({
    selector: 'eso-reconciliation-hero',
    standalone: true,
    imports: [CommonModule, RouterLink],
    templateUrl: './reconciliation-hero.component.html',
    styleUrl: './reconciliation-hero.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReconciliationHeroComponent {
    readonly consumerId = input<string>('');
    readonly scanning = input<boolean>(false);
    readonly scanScope = input<ReconciliationScanScope>('full');
    readonly ignoredCount = input<number>(0);
    readonly syncingIndex = input<boolean>(false);
    readonly postgresDriftCount = input<number>(0);

    readonly scan = output<void>();
    readonly scanScopeChange = output<ReconciliationScanScope>();
    readonly syncIndex = output<void>();
}
