import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';

@Component({
    selector: 'eso-reconciliation-toolbar',
    standalone: true,
    imports: [CommonModule, FormsModule],
    templateUrl: './reconciliation-toolbar.component.html',
    styleUrl: './reconciliation-toolbar.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReconciliationToolbarComponent {
    readonly searchQuery = input<string>('');
    readonly filterType = input<string>('all');
    readonly filterSeverity = input<string>('all');
    readonly activePillar = input<'all' | 'code' | 'sdlc' | 'postgres'>('all');
    readonly hasActiveFilters = input<boolean>(false);

    readonly searchQueryChange = output<string>();
    readonly filterTypeChange = output<string>();
    readonly filterSeverityChange = output<string>();
    readonly activePillarChange = output<'all' | 'code' | 'sdlc' | 'postgres'>();
    readonly resetFilters = output<void>();
}
