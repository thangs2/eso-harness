import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MatButtonModule } from '@angular/material/button';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { combineLatest } from 'rxjs';
import { CONTROL_PLANE_API_CLIENT } from '../../../core/tokens.js';
import type { EvidenceReceiptDto, KnowledgeSufficiencyDto } from '../../../../../../../libs/api-client/types.js';
import { EvidenceEffectivenessPanelComponent } from './request-detail/components/evidence-effectiveness-panel.component.js';
import { ExecutiveDiagnosticsComponent } from './request-detail/components/executive-diagnostics.component.js';
import { GraphPanelComponent } from './request-detail/components/graph-panel.component.js';
import { PipelineFlowComponent } from './request-detail/components/pipeline-flow.component.js';
import { PipelineStepperComponent } from './request-detail/components/pipeline-stepper.component.js';
import { RequestHeroComponent } from './request-detail/components/request-hero.component.js';
import { RulesPanelComponent } from './request-detail/components/rules-panel.component.js';
import { TelemetryPanelComponent } from './request-detail/components/telemetry-panel.component.js';
import { VerdictPanelComponent } from './request-detail/components/verdict-panel.component.js';
import { WaterfallPanelComponent } from './request-detail/components/waterfall-panel.component.js';
import { buildEvidenceEffectivenessView, isKnowledgeTemplateMissingError, type EvidenceEffectivenessView, type EvidenceFetchFailures } from './request-detail/evidence-effectiveness.selectors.js';
import {
    TAB_GLYPH,
    shortIdOf,
    workerTokenUsage,
    type ActionEventView,
    type EffectivenessView,
    type HostSignalsView,
    type JevView,
    type PipelineStepView,
    type PreTurnGateView,
    type ReceiptVerificationState,
    type RequestDetailWithVerdict,
    type RequestReceiptSummaryDto,
    type SpecRefView,
    type TabKey,
    type TokenSummaryView,
    type TurnVerdictView,
    type WriteGateView,
} from './request-detail/request-detail.models.js';
import { toActionEvents, toFlowSteps, toPreTurnGate, toTraceEvents } from './request-detail/request-detail.selectors.js';

/**
 * Request detail container — it loads one payload, owns the two independent UI selections
 * (`selectedStepId` for evidence, `activeTab` for the drill pane) and wires the panels.
 * No panel markup lives here.
 */
@Component({
    selector: 'eso-request-detail-page',
    standalone: true,
    imports: [MatButtonModule, RouterLink, RequestHeroComponent, EvidenceEffectivenessPanelComponent, ExecutiveDiagnosticsComponent, PipelineStepperComponent, PipelineFlowComponent, WaterfallPanelComponent, VerdictPanelComponent, RulesPanelComponent, GraphPanelComponent, TelemetryPanelComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './request-detail.page.html',
    styleUrl: './request-detail.page.scss',
})
export class RequestDetailPage implements OnInit {
    private readonly api = inject(CONTROL_PLANE_API_CLIENT, { optional: true });
    private readonly route = inject(ActivatedRoute);
    private readonly destroyRef = inject(DestroyRef);   // G-70
    /** V2 telemetry: one in-memory session id per page load, never persisted. */
    private readonly uiSession = crypto.randomUUID();
    /** Guards against double-load races (route + query subscriptions) re-verifying or overwriting. */
    private loadSeq = 0;
    private lastLoadKey = '';

    readonly loading = signal(true);
    readonly error = signal('');
    readonly consumerId = signal('');
    readonly detail = signal<RequestDetailWithVerdict | null>(null);
    readonly fullReceipt = signal<EvidenceReceiptDto | null>(null);
    readonly kbSufficiency = signal<KnowledgeSufficiencyDto | null>(null);
    /**
     * Which side calls failed. A `null` value alone cannot tell "the server has nothing" from "the call
     * failed", so the failures are recorded here and fed to BR-18 Explicit Unknowns instead of being
     * swallowed — a page that stays silent about a failed fetch is claiming more than it proved.
     */
    readonly fetchFailures = signal<EvidenceFetchFailures>({});
    readonly activeTab = signal<TabKey>('decisions');
    readonly selectedStepId = signal<string | null>(null);
    /** Per-step disclosure override; unset follows the step's own empty state. */
    readonly stepOpen = signal<Record<string, boolean>>({});
    readonly receiptVerification = signal<ReceiptVerificationState>('unavailable');
    readonly requestId = signal(decodeURIComponent(this.route.snapshot.paramMap.get('requestId') || ''));
    readonly tabs = [
        { id: 'waterfall' as const, label: 'Execution & Waterfall' },
        { id: 'topology' as const, label: 'Graphs & Topology' },
        { id: 'decisions' as const, label: 'Verdict & gaps' },
        { id: 'rules' as const, label: 'Rules & Context' },
        { id: 'telemetry' as const, label: 'Telemetry & Trace' },
    ];

    readonly traceEvents = computed(() => toTraceEvents(this.detail()?.events ?? []));
    readonly flowSteps = computed<PipelineStepView[]>(() => toFlowSteps(this.detail()?.systemStages ?? []));
    readonly actionEvents = computed<ActionEventView[]>(() => toActionEvents(this.detail()?.events ?? []));
    readonly preTurnGate = computed<PreTurnGateView | null>(() => toPreTurnGate(this.detail()?.events ?? []));
    readonly tokenSummary = computed<TokenSummaryView>(() => {
        const metrics = this.detail()?.requestMetrics;
        return {
            input: metrics?.inputTokens ?? null,
            output: metrics?.outputTokens ?? null,
            cacheRead: metrics?.cacheReadTokens ?? null,
            estimated: metrics?.tokensEstimated === true,
        };
    });
    /**
     * Cost card — one row per worker that joined the path. The trace-wide sum above stays the headline,
     * but the burn is per worker, so the card must not fold them into a single number.
     */
    readonly workerUsage = computed(() => {
        const detail = this.detail();
        return workerTokenUsage((detail?.events ?? []) as unknown as Record<string, any>[], (detail?.telemetry?.llmCalls ?? []) as unknown as Record<string, any>[]);
    });

    /** P2 — ESO's adjudication of this turn; never derived from prompt text or worker status. */
    readonly verdict = computed<TurnVerdictView | null>(() => this.detail()?.verdict ?? null);
    /** P6c — host-reported signals; `null` means the host reported nothing for this turn. */
    readonly signals = computed<HostSignalsView | null>(() => this.detail()?.signals ?? null);
    /** Pipeline v2 — the backend tally; `null` means this payload predates or omits the field. */
    readonly effectiveness = computed<EffectivenessView | null>(() => this.detail()?.effectiveness ?? null);
    /** Pipeline v2 — the JEV decision recorded for this turn; never derived from the verdict. */
    readonly jev = computed<JevView | null>(() => this.detail()?.jev ?? null);
    /** Write gate — the latest recorded scope decision; never derived from the verdict. */
    readonly writeGate = computed<WriteGateView | null>(() => this.detail()?.writeGate ?? null);
    /** B0-9 — the normative doc reference; a pointer only, never the doc's prose. */
    readonly spec = computed<SpecRefView | null>(() => this.detail()?.spec ?? null);
    /** P5a — receipt summary for Q5; absent on payloads that predate the field, never fabricated. */
    readonly receipt = computed<RequestReceiptSummaryDto | null>(() => this.detail()?.receipt ?? null);
    /** 5-Axis Evidence Effectiveness view — strictly derived from real DTOs (BR-12). */
    readonly evidenceEffectiveness = computed<EvidenceEffectivenessView | null>(() => {
        const detail = this.detail();
        if (!detail) return null;
        return buildEvidenceEffectivenessView({
            detail,
            preTurnGate: this.preTurnGate(),
            actionEvents: this.actionEvents(),
            tokenSummary: this.tokenSummary(),
            fullReceipt: this.fullReceipt(),
            receiptVerification: this.receiptVerification(),
            kbSufficiency: this.kbSufficiency(),
            fetchFailures: this.fetchFailures(),
        });
    });
    readonly receiptSources = computed(() => this.evidenceEffectiveness()?.receiptSources ?? []);
    readonly explicitUnknowns = computed(() => this.evidenceEffectiveness()?.explicitUnknowns ?? []);

    readonly expandedStepIds = computed<ReadonlySet<string>>(() => {
        const open = new Set<string>();
        for (const step of this.flowSteps()) {
            const override = this.stepOpen()[step.id];
            if (override === undefined ? !step.empty : override) open.add(step.id);
        }
        return open;
    });

    ngOnInit(): void {
        this.trackSurface('surface.request.open');
        // BUG-30: observe both route params and query params together without double-firing load().
        // G-70 — route streams never complete; without this the page leaves a live subscriber per visit.
        combineLatest([this.route.paramMap, this.route.queryParamMap])
            .pipe(takeUntilDestroyed(this.destroyRef))
            .subscribe(([params, query]) => {
            const nextReq = decodeURIComponent(params.get('requestId') || '');
            const nextConsumer = query.get('consumer') || 'fineso';
            const key = `${nextConsumer}::${nextReq}`;
            if (key === this.lastLoadKey) return;
            this.lastLoadKey = key;
            this.requestId.set(nextReq);
            this.consumerId.set(nextConsumer);
            void this.load();
        });
    }

    /** Stepper click — select + expand + scroll. It never changes the tab. */
    selectStep(id: string): void {
        this.selectedStepId.set(id);
        this.stepOpen.update((map) => ({ ...map, [id]: true }));
        this.scrollToStep(id);
    }

    toggleStep(step: PipelineStepView): void {
        const open = this.expandedStepIds().has(step.id);
        this.stepOpen.update((map) => ({ ...map, [step.id]: !open }));
    }

    private scrollToStep(id: string): void {
        if (typeof document === 'undefined') return;
        requestAnimationFrame(() => document.getElementById(`step-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    }

    tabCount(tab: TabKey): number {
        const detail = this.detail();
        if (!detail) return 0;
        if (tab === 'waterfall') return this.traceEvents().length;
        if (tab === 'topology') return 3;
        if (tab === 'decisions') return detail.checks.length;
        if (tab === 'rules') return 1;
        return detail.telemetry.llmCalls.length;
    }

    readonly tabGlyph = (id: TabKey): string => TAB_GLYPH[id] ?? '·';
    readonly shortId = shortIdOf;

    /** V2 telemetry — fire-and-forget; a beacon failure must never block or surface in the UI. */
    private trackSurface(surface: string): void {
        if (!this.api) return;
        const consumerId = this.consumerId() || this.route.snapshot.queryParamMap.get('consumer') || null;
        void this.api.postUiEvent({ surface, consumerId, session: this.uiSession }).catch(() => undefined);
    }

    /** V2 raw proxy — expanding the raw evidence JSON is the "raw log" signal. */
    private trackRawEvidence(): void {
        if (!this.api) return;
        void this.api.postUiEvent({ surface: 'raw.evidence.expand', consumerId: this.consumerId() || null, session: this.uiSession }).catch(() => undefined);
    }

    private async load(): Promise<void> {
        const seq = ++this.loadSeq;
        if (!this.api) { this.error.set('API client unavailable'); this.loading.set(false); return; }
        const query = this.route.snapshot.queryParamMap;
        this.consumerId.set(query.get('consumer') || 'fineso');
        // Q5 — a new load invalidates the previous verdict; nothing is claimed verified until re-checked.
        this.receiptVerification.set('unavailable');
        this.fullReceipt.set(null);
        this.kbSufficiency.set(null);
        this.fetchFailures.set({});
        this.selectedStepId.set(null);
        this.stepOpen.set({});
        let loaded: RequestDetailWithVerdict | null = null;
        try {
            // A failed side call must not block the page, but it must not vanish either: it is recorded
            // so BR-18 can disclose it (no-retry, no fabrication).
            const failures: EvidenceFetchFailures = {};
            const [detailRes, receiptRes, kbRes] = await Promise.all([
                this.api.getRequestDetail(this.consumerId(), this.requestId()),
                this.api.getRequestReceipt(this.consumerId(), this.requestId()).catch(() => { failures.receiptFailed = true; return null; }),
                this.api.getConsumerKnowledgeSufficiency(this.consumerId()).catch((error: unknown) => {
                    if (isKnowledgeTemplateMissingError(error)) failures.kbTemplateMissing = true;
                    else failures.kbFailed = true;
                    return null;
                }),
            ]);
            loaded = detailRes;
            if (seq !== this.loadSeq) return;
            this.detail.set(loaded);
            this.fullReceipt.set(receiptRes);
            this.kbSufficiency.set(kbRes);
            this.fetchFailures.set(failures);
        } catch (error) {
            if (seq !== this.loadSeq) return;
            this.error.set((error as { detail?: string; message?: string })?.detail || (error as Error)?.message || 'Unable to load request');
        } finally {
            if (seq === this.loadSeq) this.loading.set(false);
        }
        const receiptId = loaded?.receipt?.receiptId ?? loaded?.verdict?.receiptId ?? this.fullReceipt()?.receiptId ?? '';
        if (receiptId) await this.verifyReceipt(seq, receiptId);
    }

    /** Q5 — one verify per loaded request; a failed call is "unavailable", never "verified". */
    private async verifyReceipt(seq: number, receiptId: string): Promise<void> {
        if (!this.api) return;
        try {
            const result = await this.api.verifyReceipt(this.consumerId(), receiptId);
            if (seq !== this.loadSeq) return;
            this.receiptVerification.set(result.ok && result.hashMatches ? 'verified' : 'failed');
        } catch {
            if (seq !== this.loadSeq) return;
            this.receiptVerification.set('unavailable');
        }
    }
}
