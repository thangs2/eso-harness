import { Component, ChangeDetectionStrategy, input, output } from '@angular/core';
import type { WorkOverviewItem } from '../models/work-overview.model.js';

/**
 * Presentational Component: S1 Work Table (SKILL.md §1.2, §2 & §5)
 * Pure presentation: NEVER injects data service.
 * Read-only surface: MUST NOT render write controls (D-72 / AC-UI-01).
 */
@Component({
    selector: 'eso-work-overview-table',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './work-overview-table.component.html',
})
export class WorkOverviewTableComponent {
    readonly items = input.required<WorkOverviewItem[]>();
    readonly whyTriggered = output<string>();
}
