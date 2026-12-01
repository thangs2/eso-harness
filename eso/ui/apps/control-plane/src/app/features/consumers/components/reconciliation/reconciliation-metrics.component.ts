import { ChangeDetectionStrategy, Component, input, output, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import type { ReconciliationScanSummaryDto } from '../../models/reconciliation.models.js';

interface CategoryMeta {
    id: string;
    code: string;
    label: string;
    dotClass: string;
    what: string;
    target: string;
    action: string;
}

@Component({
    selector: 'eso-reconciliation-metrics',
    standalone: true,
    imports: [CommonModule],
    templateUrl: './reconciliation-metrics.component.html',
    styleUrl: './reconciliation-metrics.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReconciliationMetricsComponent {
    readonly summary = input.required<ReconciliationScanSummaryDto>();
    readonly activeFilter = input<string>('all');
    readonly filterSelect = output<string>();

    readonly guideOpen = signal<boolean>(false);

    readonly categories: CategoryMeta[] = [
        {
            id: 'GAP_A_ORPHAN_ROUTE',
            code: 'GAP-A',
            label: 'Orphan Routes',
            dotClass: 'dot-a',
            what: 'Implemented API endpoints in source code lacking S8 API contract or S7 Acceptance Criteria.',
            target: 'sdlc/07.technical/03.api/',
            action: 'Extract Draft to Inbox -> Gate S17',
        },
        {
            id: 'GAP_B_UNFED_SCHEMA',
            code: 'GAP-B',
            label: 'Unfed Schemas',
            dotClass: 'dot-b',
            what: 'Database models, Prisma entities, or DDL tables missing S9 Data Dictionary documentation.',
            target: 'sdlc/07.technical/02.data-design/',
            action: 'Extract Draft to Inbox -> Gate S17',
        },
        {
            id: 'GAP_C_STALE_HASH',
            code: 'GAP-C',
            label: 'Stale Contracts',
            dotClass: 'dot-c',
            what: 'Governed files modified on disk whose SHA-256 diverges from .harness/knowledge-manifest.json.',
            target: '.harness/knowledge-manifest.json',
            action: 'Re-verify & Re-lock Hash',
        },
        {
            id: 'GAP_D_UNLINKED_SPIKE',
            code: 'GAP-D',
            label: 'Unlinked Spikes',
            dotClass: 'dot-d',
            what: 'Experimental notes in artifacts/ not anchored to an ADR decision log or WBS ticket.',
            target: 'sdlc/03.inception/02.decision-log/',
            action: 'Extract Draft to Inbox -> Link ADR',
        },
        {
            id: 'GAP_E_MISSING_SDLC_DOC',
            code: 'GAP-E',
            label: 'Missing SDLC Docs',
            dotClass: 'dot-e',
            what: 'Required master pipeline stages (S1-S17: BRD, PRD, FRD, SRS, AC, SCN) with zero docs on disk.',
            target: 'sdlc/05.requirements/ .. 12.phases/',
            action: 'Generate YAML Skeleton to Inbox',
        },
        {
            id: 'GAP_F_INDEX_DRIFT',
            code: 'GAP-F',
            label: 'Postgres Index Drift',
            dotClass: 'dot-f',
            what: 'Markdown files on disk unindexed, hash-stale, or ghosted relative to PostgreSQL knowledge_doc.',
            target: 'platform.knowledge_doc (PostgreSQL)',
            action: 'Sync & Re-index PostgreSQL',
        },
    ];

    onSelect(filterId: string): void {
        if (this.activeFilter() === filterId && filterId !== 'all') {
            this.filterSelect.emit('all');
        } else {
            this.filterSelect.emit(filterId);
        }
    }
}
