import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterLink } from '@angular/router';
import type {
    DiscrepancySeverity,
    DiscrepancyType,
    ReconciliationGapDto,
} from '../../models/reconciliation.models.js';

@Component({
    selector: 'eso-reconciliation-gap-card',
    standalone: true,
    imports: [CommonModule, RouterLink],
    templateUrl: './reconciliation-gap-card.component.html',
    styleUrl: './reconciliation-gap-card.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReconciliationGapCardComponent {
    readonly gap = input.required<ReconciliationGapDto>();
    readonly consumerId = input.required<string>();
    readonly isCopied = input(false);
    readonly isExtracted = input(false);
    readonly isBusy = input(false);

    readonly extract = output<ReconciliationGapDto>();
    readonly relock = output<ReconciliationGapDto>();
    readonly ignore = output<ReconciliationGapDto>();
    readonly syncIndex = output<ReconciliationGapDto>();
    readonly copyPrompt = output<ReconciliationGapDto>();

    getShortCode(type: DiscrepancyType): string {
        switch (type) {
            case 'GAP_A_ORPHAN_ROUTE': return 'GAP-A';
            case 'GAP_B_UNFED_SCHEMA': return 'GAP-B';
            case 'GAP_C_STALE_HASH': return 'GAP-C';
            case 'GAP_D_UNLINKED_SPIKE': return 'GAP-D';
            case 'GAP_E_MISSING_SDLC_DOC': return 'GAP-E';
            case 'GAP_F_INDEX_DRIFT': return 'GAP-F';
            default: return type;
        }
    }

    getTypeName(type: DiscrepancyType): string {
        switch (type) {
            case 'GAP_A_ORPHAN_ROUTE': return 'Orphan Route';
            case 'GAP_B_UNFED_SCHEMA': return 'Unfed Schema';
            case 'GAP_C_STALE_HASH': return 'Stale Contract';
            case 'GAP_D_UNLINKED_SPIKE': return 'Unlinked Spike';
            case 'GAP_E_MISSING_SDLC_DOC': return 'Missing SDLC Doc';
            case 'GAP_F_INDEX_DRIFT': return 'Postgres Index Drift';
            default: return type;
        }
    }

    getTypeExplanation(type: DiscrepancyType): string {
        switch (type) {
            case 'GAP_A_ORPHAN_ROUTE':
                return 'Implemented API endpoint in source code without a corresponding S8 API contract (sdlc/07.technical/03.api/) or S7 Acceptance Criteria.';
            case 'GAP_B_UNFED_SCHEMA':
                return 'Database model or DDL table defined in code without S9 Data Dictionary documentation (sdlc/07.technical/02.data-design/).';
            case 'GAP_C_STALE_HASH':
                return 'Governed file modified on disk whose SHA-256 diverges from the locked baseline in .harness/knowledge-manifest.json.';
            case 'GAP_D_UNLINKED_SPIKE':
                return 'Experimental spike artifact not anchored to an Architecture Decision Record (ADR) or WBS work package.';
            case 'GAP_E_MISSING_SDLC_DOC':
                return 'Required SDLC Master Pipeline stage (S1-S17) has zero markdown artifacts on disk. Generate a YAML frontmatter skeleton to reconcile.';
            case 'GAP_F_INDEX_DRIFT':
                return 'Markdown file on disk is out of sync with PostgreSQL knowledge_doc (missing row, stale content_hash, or deleted ghost row).';
            default:
                return '';
        }
    }
}
