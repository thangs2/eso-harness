import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { SectionHintComponent, type SectionHintItem } from '../../../../../shared/section-hint.component.js';
import {
    formatAt as formatDateAt,
    workerLabel as labelForWorker,
    type ObservationDto,
    type RequestLlmCallDto,
} from '../request-detail.models.js';

interface FileRow {
    path: string;
    meta: string;
    title: string;
}

interface ToolRow {
    tool: string;
    count: number;
}

interface LlmRow {
    index: number;
    label: string;
    title: string;
    tokens: number | null;
    estimated: boolean;
    bar: number;
}

/**
 * Execution waterfall — the dense event table plus the legacy right rail. The rail is restored
 * only when at least one of its three datasets exists (files / tool calls / LLM emissions);
 * when all three are empty the rail is not rendered and the table spans the full width.
 */
@Component({
    selector: 'eso-waterfall-panel',
    standalone: true,
    imports: [SectionHintComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './waterfall-panel.component.html',
    styleUrl: './waterfall-panel.component.scss',
})
export class WaterfallPanelComponent {
    readonly hint: { summary: string; items: SectionHintItem[] } = {
        summary: 'The raw event ledger for this trace, plus side rails for files, tool calls and LLM emissions. Every row is an observation the host sent.',
        items: [
            { label: 'All / Failures / Requests', text: 'Filter chips. Requests keeps only prompt.submitted; Failures keeps FAIL/BLOCKED outcomes.' },
            { label: 'Files / Tool calls / LLM calls', text: 'Counts of what the host reported. The right rail only renders when at least one of these exists.' },
            { label: 'Time / Event / Worker', text: 'When the observation was recorded, its event name, and which worker reported it. "—" means not reported.' },
            { label: 'Outcome', text: 'PASS/COMPLETED are green; FAIL/BLOCKED are red. An empty outcome means the host sent none.' },
            { label: 'Evidence', text: 'Expand to see the exact JSON the host sent. ESO does not rewrite it; missing keys stay missing.' },
            { label: 'duration', text: 'The duration carried by the observation. It is not recomputed from timestamps.' },
        ],
    };
    readonly events = input<ObservationDto[]>([]);
    readonly files = input<unknown[]>([]);
    readonly tools = input<unknown[]>([]);
    readonly llmCalls = input<RequestLlmCallDto[]>([]);
    readonly rawEvidenceOpened = output<void>();

    readonly selectedStage = signal<'ALL' | 'TOOL' | 'PROMPT' | 'FAIL'>('ALL');
    readonly eventQuery = signal('');

    readonly allCount = computed(() => this.events().length);
    readonly toolCount = computed(() => this.events().filter((e) => this.eventKind(e) === 'TOOL').length);
    readonly promptCount = computed(() => this.events().filter((e) => this.eventKind(e) === 'PROMPT').length);
    readonly failCount = computed(() => this.events().filter((e) => this.eventKind(e) === 'FAIL').length);

    readonly fileRows = computed<FileRow[]>(() =>
        this.files().map((item, index) => {
            if (typeof item === 'string') return { path: item, meta: '—', title: item };
            const rec = this.record(item);
            const path = this.text(rec['path']) || this.text(rec['file']) || this.text(rec['name']) || `file ${index + 1}`;
            const actions = this.text(rec['actions']);
            const reads = this.number(rec['reads']);
            const edits = this.number(rec['edits']);
            const meta = actions || (reads != null || edits != null ? `${reads ?? 0}r/${edits ?? 0}e` : '—');
            return { path, meta, title: path };
        }),
    );

    readonly toolRows = computed<ToolRow[]>(() =>
        this.tools().map((item, index) => {
            if (typeof item === 'string') return { tool: item, count: 1 };
            const rec = this.record(item);
            const tool = this.text(rec['tool']) || this.text(rec['name']) || this.text(rec['id']) || `tool ${index + 1}`;
            return { tool, count: this.number(rec['count']) ?? 1 };
        }),
    );

    readonly llmRows = computed<LlmRow[]>(() => {
        const calls = this.llmCalls();
        const totals = calls.map((call) => {
            const values = [call.inputTokens, call.outputTokens].filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
            return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
        });
        const max = Math.max(1, ...totals.map((value) => value ?? 0));
        return calls.map((call, index) => ({
            index: index + 1,
            label: call.model || call.adapter || `call ${index + 1}`,
            title: [call.model, call.workerId, call.adapter].filter(Boolean).join(' · '),
            tokens: totals[index],
            estimated: call.estimated === true,
            bar: totals[index] == null ? 0 : Math.max(4, Math.round((totals[index]! / max) * 100)),
        }));
    });

    readonly hasRail = computed(() => this.fileRows().length > 0 || this.toolRows().length > 0 || this.llmRows().length > 0);

    readonly waterfallEvents = computed(() => {
        const stage = this.selectedStage();
        let list = this.events();
        if (stage !== 'ALL') {
            list = list.filter((event) => this.eventKind(event) === stage);
        }
        const query = this.eventQuery().trim().toLowerCase();
        if (!query) return list;
        return list.filter((event) => [event.event, event.workerId, event.outcome, String((event.evidence as Record<string, unknown> | null)?.['errorCode'] || '')].some((value) => String(value || '').toLowerCase().includes(query)));
    });

    /** The legacy row pill: a prompt event, a fail outcome, or a tool/worker call. */
    eventKind(event: ObservationDto): 'PROMPT' | 'TOOL' | 'FAIL' {
        if (event.outcome === 'FAIL' || event.outcome === 'BLOCKED' || /fail/i.test(event.event)) return 'FAIL';
        if (/prompt|request/i.test(event.event)) return 'PROMPT';
        return 'TOOL';
    }

    workerLabel(id: string | null | undefined): string {
        return labelForWorker(id);
    }

    formatAt(value: string): string {
        return formatDateAt(value);
    }

    /** Waterfall duration — host-reported ms when present, otherwise the observed span, never a guess. */
    eventDuration(event: ObservationDto): string {
        const evidence = (event.evidence as Record<string, unknown> | null) ?? {};
        const reported = evidence['durationMs'];
        if (typeof reported === 'number' && Number.isFinite(reported)) return this.humanDuration(reported);
        const span = new Date(event.receivedAt).getTime() - new Date(event.at).getTime();
        return Number.isFinite(span) && span > 0 ? this.humanDuration(span) : '—';
    }

    /** Waterfall time column — clock only; the full timestamp stays in the tooltip. */
    formatClock(value: string): string {
        if (!value) return '—';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return value;
        return new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date);
    }

    evidenceText(value: unknown): string {
        try {
            return JSON.stringify(value, null, 2);
        } catch {
            return String(value);
        }
    }

    humanDuration(ms: number | null | undefined): string {
        if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
        const total = Math.max(0, ms);
        if (total < 1000) return `${total} ms`;
        const seconds = total / 1000;
        if (seconds < 60) return `${seconds.toFixed(1)} s`;
        const minutes = Math.floor(seconds / 60);
        const rest = Math.round(seconds % 60);
        return `${minutes}m ${rest}s`;
    }

    onQueryInput(event: Event): void {
        this.eventQuery.set((event.target as HTMLInputElement).value);
    }

    onEvidenceToggle(event: Event): void {
        if (!(event.target as HTMLDetailsElement)?.open) return;
        this.rawEvidenceOpened.emit();
    }

    private record(value: unknown): Record<string, unknown> {
        return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
    }

    private text(value: unknown): string {
        return typeof value === 'string' ? value.trim() : '';
    }

    private number(value: unknown): number | null {
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
    }
}
