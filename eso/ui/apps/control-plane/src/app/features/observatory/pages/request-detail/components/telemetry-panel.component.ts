import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { workerLabel as labelForWorker, type RequestDetailDto, type TokenSummaryView } from '../request-detail.models.js';

/** Telemetry & trace — the LLM call table, token ratio bar, and hook ingest ledger. */
@Component({
    selector: 'eso-telemetry-panel',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './telemetry-panel.component.html',
    styleUrl: './telemetry-panel.component.scss',
})
export class TelemetryPanelComponent {
    readonly calls = input<RequestDetailDto['telemetry']['llmCalls']>([]);
    readonly tokens = input<TokenSummaryView>({ input: null, output: null, cacheRead: null, estimated: false });
    readonly toolCount = input<number>(0);
    readonly fileCount = input<number>(0);
    readonly events = input<RequestDetailDto['events']>([]);

    readonly totalTokens = computed(() => {
        const inTok = this.tokens().input ?? 0;
        const outTok = this.tokens().output ?? 0;
        return inTok + outTok;
    });

    readonly inputPct = computed(() => {
        const total = this.totalTokens();
        if (total <= 0) return 50;
        return Math.max(1, Math.min(99, Math.round(((this.tokens().input ?? 0) / total) * 100)));
    });

    readonly outputPct = computed(() => 100 - this.inputPct());

    workerLabel(id: string | null | undefined): string {
        return labelForWorker(id);
    }

    formatClock(value: string | null | undefined): string {
        if (!value) return '—';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return value;
        return new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date);
    }
}
