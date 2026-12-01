import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import type { HostRuntimeDto } from '../../../../../../../libs/api-client/types.js';

/**
 * Model catalog bottom sheet for one host. The catalog is reported by the host runtime;
 * ESO only renders it. Kept in its own component so the host page stays under its
 * component-style budget and the sheet keeps one owner.
 */
@Component({
    selector: 'eso-host-model-sheet',
    standalone: true,
    imports: [FormsModule, MatButtonModule, MatFormFieldModule, MatInputModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './host-model-sheet.component.html',
    styleUrl: './host-model-sheet.component.scss',
})
export class HostModelSheetComponent {
    readonly host = input.required<HostRuntimeDto>();
    readonly search = input('');
    readonly searchChange = output<string>();
    readonly closed = output<void>();

    readonly filteredModels = computed(() => {
        const query = this.search().trim().toLowerCase();
        return query ? this.host().models.filter((model) => model.toLowerCase().includes(query)) : this.host().models;
    });

    defaultModel(): string {
        return this.host().defaultModel || this.host().models[0] || '';
    }
}
