import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import type {
    PostgresKnowledgeStatsDto,
    ReconciliationScanScope,
    SdlcPipelineStageCoverageDto,
} from '../../models/reconciliation.models.js';

@Component({
    selector: 'eso-reconciliation-pipeline',
    standalone: true,
    templateUrl: './reconciliation-pipeline.component.html',
    styleUrl: './reconciliation-pipeline.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ReconciliationPipelineComponent {
    readonly stages = input<SdlcPipelineStageCoverageDto[]>([]);
    readonly postgresStats = input<PostgresKnowledgeStatsDto | null>(null);
    readonly scanScope = input<ReconciliationScanScope>('full');
    readonly activePillar = input<'all' | 'code' | 'sdlc' | 'postgres'>('all');
    readonly codeDriftCount = input<number>(0);
    readonly missingSdlcCount = input<number>(0);
    readonly postgresDriftCount = input<number>(0);

    readonly pillarChange = output<'all' | 'code' | 'sdlc' | 'postgres'>();
    readonly stageSelect = output<SdlcPipelineStageCoverageDto>();

    readonly pipelineExpanded = signal<boolean>(true);

    /** Explains, for sighted and screen-reader users alike, why these counters exceed the git-diff ledger. */
    readonly scopeNoteTitle =
        'Pillar, S1–S17 stage and knowledge_doc counts come from a full scan of the whole repository. ' +
        'Only the discrepancy list is filtered to files changed since the last commit (git-diff).';

    readonly groupAStages = computed(() => this.stages().filter((s) => s.group === 'A'));
    readonly groupBStages = computed(() => this.stages().filter((s) => s.group === 'B'));
    readonly groupCStages = computed(() => this.stages().filter((s) => s.group === 'C'));
    readonly groupDStages = computed(() => this.stages().filter((s) => s.group === 'D'));
    readonly coveredCount = computed(() => this.stages().filter((s) => s.status === 'covered').length);

    /**
     * Dot colour and chip tone are derived from the same `status` field the backend reports.
     * An unknown status maps to no modifier class, so the dot stays neutral instead of inheriting a stale colour.
     */
    stageClass(s: SdlcPipelineStageCoverageDto): string {
        return s.status === 'covered' || s.status === 'drift' || s.status === 'missing' ? `st-${s.status}` : '';
    }

    /**
     * One string, one source: stage code, name, owner, real doc count and the folder that count came from.
     */
    stageTitle(s: SdlcPipelineStageCoverageDto): string {
        return `${s.stage} ${s.name} (${s.owner}) — ${s.docCount} docs in ${s.directory}`;
    }

    selectPillar(pillar: 'all' | 'code' | 'sdlc' | 'postgres'): void {
        if (this.activePillar() === pillar && pillar !== 'all') {
            this.pillarChange.emit('all');
        } else {
            this.pillarChange.emit(pillar);
        }
    }
}
