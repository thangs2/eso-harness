import { ChangeDetectionStrategy, Component, OnDestroy, OnInit, computed, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { CONTROL_PLANE_API_CLIENT } from '../../../core/tokens.js';
import { RequestGridComponent } from '../components/request-grid.component.js';
import { JevBandSummaryComponent } from '../components/jev-band-summary.component.js';
import { Office2d5dComponent, type OfficeWorker } from '../components/office-2d5d.component.js';
import { WorkersFlowComponent } from '../components/workers-flow.component.js';
import type { ConsumerSummary, FlowDefinitionDto, ObservationDto } from '../../../../../../../libs/api-client/types.js';

interface GraphNode {
    id: string;
    kind?: 'lead' | 'worker' | 'conditional';
    x: number;
    y: number;
    label: string;
    events: number;
    failures: number;
    selected: boolean;
}
interface GraphEdge {
    id: string;
    from: string;
    to: string;
    d: string;
    count: number;
}
interface TraceSummary {
    traceId: string;
    events: number;
    workers: number;
    prompts: number;
    outcome: string;
    lastAt: string;
}

@Component({
    selector: 'eso-observatory-page',
    standalone: true,
    imports: [MatButtonModule, MatFormFieldModule, MatSelectModule, RouterLink, RequestGridComponent, JevBandSummaryComponent, Office2d5dComponent, WorkersFlowComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './observatory.page.html',
    styleUrl: './observatory.page.scss',
})
export class ObservatoryPage implements OnInit, OnDestroy {
    private readonly api = inject(CONTROL_PLANE_API_CLIENT, { optional: true });
    private readonly route = inject(ActivatedRoute);
    private readonly router = inject(Router);
    /** V2 telemetry: one in-memory session id per page load, never persisted. */
    private readonly uiSession = crypto.randomUUID();

    readonly consumers = signal<ConsumerSummary[]>([]);
    readonly consumerId = signal('');
    /** Mirrors the band summary CTA into the request grid's filter. */
    readonly jevMismatchOnly = signal(false);
    readonly observations = signal<ObservationDto[]>([]);
    readonly flow = signal<FlowDefinitionDto | null>(null);
    readonly loading = signal(false);
    readonly error = signal('');
    readonly errorCode = signal('');
    readonly observationConsent = signal(false);
    readonly selectedWorker = signal('');

    readonly consumer = computed(() => this.consumers().find((item) => item.id === this.consumerId()) ?? null);
    readonly workerStats = computed(() => {
        const stats = new Map<string, { events: number; failures: number }>();
        for (const event of this.observations()) {
            const key = event.workerId || 'unknown';
            if (!stats.has(key)) stats.set(key, { events: 0, failures: 0 });
            const row = stats.get(key)!;
            row.events += 1;
            if (event.outcome === 'FAIL' || event.outcome === 'BLOCKED') row.failures += 1;
        }
        return stats;
    });
    readonly graph = computed(() => {
        const flow = this.flow();
        if (!flow || !flow.nodes.length) return { nodes: [] as GraphNode[], edges: [] as GraphEdge[], width: 820, height: 360 };
        const width = 820;
        const height = 360;
        const xs = flow.nodes.map((node) => node.x);
        const ys = flow.nodes.map((node) => node.y);
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        const padX = 70;
        const padY = 60;
        const scaleX = maxX === minX ? 1 : (width - padX * 2) / (maxX - minX);
        const scaleY = maxY === minY ? 1 : (height - padY * 2) / (maxY - minY);
        const positions = new Map(flow.nodes.map((node) => [node.workerId, { x: padX + (node.x - minX) * scaleX, y: padY + (node.y - minY) * scaleY }]));
        const selected = this.selectedWorker();
        const stats = this.workerStats();
        const nodes: GraphNode[] = flow.nodes.map((node) => ({
            id: node.workerId,
            kind: node.workerId === 'worker-fixbug' ? 'conditional' as const : 'worker' as const,
            x: positions.get(node.workerId)!.x,
            y: positions.get(node.workerId)!.y,
            label: node.workerId,
            events: stats.get(node.workerId)?.events || 0,
            failures: stats.get(node.workerId)?.failures || 0,
            selected: selected === node.workerId,
        }));
        const counts = this.transitionCounts();
        const edges: GraphEdge[] = flow.edges.map((edge) => {
            const from = positions.get(edge.from);
            const to = positions.get(edge.to);
            if (!from || !to) return { id: edge.id, from: edge.from, to: edge.to, d: '', count: 0 };
            return { id: edge.id, from: edge.from, to: edge.to, d: `M ${from.x} ${from.y} L ${to.x} ${to.y}`, count: counts.get(`${edge.from}->${edge.to}`) || 0 };
        });
        return { nodes, edges, width, height };
    });

    readonly officeWorkers = computed<OfficeWorker[]>(() => this.graph().nodes.map((node) => ({
        id: node.id,
        label: this.shortId(node.id),
        events: node.events,
        failures: node.failures,
        state: this.workerState(node.id),
    })));

    readonly flowEdges = computed(() => (this.flow()?.edges ?? []).map((edge) => ({ from: edge.from, to: edge.to })));

    readonly graphView = signal<'workers' | 'offices'>('workers');
    readonly pulseQuery = signal('');
    readonly pulseTrace = signal('');
    readonly pulseEvents = signal<ObservationDto[]>([]);
    readonly pulseIndex = signal(0);
    readonly pulsePlaying = signal(false);
    readonly pulseError = signal('');
    readonly pulseErrorCode = signal('');
    private pulseTimer: ReturnType<typeof setInterval> | null = null;
    readonly displayEvents = computed(() => this.pulseEvents().length
        ? this.pulseEvents().slice(0, this.pulseIndex())
        : this.sideEvents());
    readonly pulseProgress = computed(() => this.pulseEvents().length
        ? Math.round(this.pulseIndex() / this.pulseEvents().length * 100)
        : 0);
    readonly selectedEvents = computed(() => {
        const worker = this.selectedWorker();
        return this.observations().filter((item) => !worker || item.workerId === worker);
    });
    readonly sideEvents = computed(() => this.selectedEvents().slice(0, 10));
    readonly traces = computed<TraceSummary[]>(() => {
        const groups = new Map<string, ObservationDto[]>();
        for (const event of this.observations()) {
            if (!groups.has(event.traceId)) groups.set(event.traceId, []);
            groups.get(event.traceId)!.push(event);
        }
        return [...groups.entries()].map(([traceId, events]) => {
            const sorted = [...events].sort((left, right) => String(left.at).localeCompare(String(right.at)));
            const last = sorted[sorted.length - 1];
            return {
                traceId,
                events: events.length,
                workers: new Set(events.map((item) => item.workerId).filter(Boolean)).size,
                prompts: events.filter((item) => item.event === 'prompt.submitted').length,
                outcome: last?.outcome || '—',
                lastAt: last?.at || '',
            };
        }).sort((left, right) => String(right.lastAt).localeCompare(String(left.lastAt)));
    });
    readonly prompts = computed(() => this.observations().filter((item) => item.event === 'prompt.submitted'));
    readonly failureCount = computed(() => this.observations().filter((item) => item.outcome === 'FAIL' || item.outcome === 'BLOCKED').length);
    readonly lastEventAt = computed(() => this.observations()[0]?.at || '');

    ngOnInit(): void {
        this.trackSurface('surface.observatory.open');
        void this.init();
    }

    /** V2 telemetry — fire-and-forget; a beacon failure must never block or surface in the UI. */
    private trackSurface(surface: string): void {
        if (!this.api) return;
        const consumerId = this.consumerId() || this.route.snapshot.queryParamMap.get('consumer') || null;
        void this.api.postUiEvent({ surface, consumerId, session: this.uiSession }).catch(() => undefined);
    }

    private async init(): Promise<void> {
        if (!this.api) return;
        try {
            const list = await this.api.listConsumers();
            this.consumers.set(list.items || []);
        } catch (error) {
            this.fail(error, 'OBS_UPSTREAM_FAILED', 'Unable to load consumers');
            return;
        }
        const query = this.route.snapshot.queryParamMap;
        const requested = query.get('consumer') || query.get('project') || '';
        const requestedTrace = query.get('trace') || query.get('pulse') || query.get('request') || '';
        const fallback = this.consumers()[0]?.id || '';
        if (requested && !this.consumers().some((item) => item.id === requested)) {
            this.failWith('OBS_CONSUMER_UNKNOWN', `Consumer "${requested}" not found`);
            return;
        }
        const selected = requested || fallback;
        this.consumerId.set(selected);
        // BUG: the dropdown defaulted to a consumer while the URL stayed /observatory — a copied
        // URL opened a different consumer. Keep URL and selection in sync: defaulting or an old
        // `?project=` alias is normalised to `?consumer=<id>` (replaceUrl, no history entry).
        if (selected && (!requested || query.has('project'))) {
            void this.router.navigate([], {
                relativeTo: this.route,
                queryParams: { consumer: selected, project: null },
                queryParamsHandling: 'merge',
                replaceUrl: true,
            });
        }
        if (this.consumerId()) await this.load();
        if (requestedTrace) {
            this.pulseQuery.set(requestedTrace);
            this.playPulse();
        }
    }

    selectConsumer(id: string): void {
        this.stopPulse();
        this.consumerId.set(id);
        // A mismatch filter belongs to the consumer it was opened for.
        this.jevMismatchOnly.set(false);
        this.selectedWorker.set('');
        this.pulseQuery.set('');
        this.pulseTrace.set('');
        this.pulseEvents.set([]);
        this.pulseIndex.set(0);
        this.pulseError.set('');
        this.pulseErrorCode.set('');
        this.errorCode.set('');
        void this.router.navigate([], { relativeTo: this.route, queryParams: { consumer: id, trace: null }, queryParamsHandling: 'merge', replaceUrl: true });
        void this.load();
    }

    async load(): Promise<void> {
        const id = this.consumerId();
        if (!id || !this.api) return;
        this.loading.set(true);
        this.error.set('');
        this.errorCode.set('');
        let rows: ObservationDto[] = [];
        try {
            rows = await this.api.getConsumerObservations(id, 500);
        } catch (error) {
            this.loading.set(false);
            this.fail(error, 'OBS_UPSTREAM_FAILED', 'Unable to load observations');
            return;
        }
        try {
            const [flows, detail] = await Promise.all([
                this.api.getConsumerFlows(id).catch(() => []),
                this.api.getConsumer(id).catch(() => null),
            ]);
            this.observations.set([...rows].sort((left, right) => String(right.at || right.receivedAt).localeCompare(String(left.at || left.receivedAt))));
            const summary = (flows || []).find((item) => item.isDefault) || (flows || []).find((item) => item.status === 'published') || (flows || [])[0];
            if (summary) this.flow.set(await this.api.getConsumerFlow(id, summary.id).catch(() => null));
            const anyDetail = detail as any;
            this.observationConsent.set(anyDetail?.profile?.observation?.consent === true || anyDetail?.profile?.profile?.observation?.consent === true);
        } catch (error) {
            this.fail(error, 'OBS_UPSTREAM_FAILED', 'Unable to load observatory');
        } finally {
            this.loading.set(false);
        }
    }

    /** Mã lỗi theo SRS `04` §6: 401/403 ⇒ OBS_DENIED · 404 consumer ⇒ OBS_CONSUMER_UNKNOWN. */
    private fail(error: unknown, fallbackCode: string, fallbackMessage: string): void {
        const e = error as { status?: number; code?: string; detail?: string; message?: string };
        const code = e?.status === 401 || e?.status === 403
            ? 'OBS_DENIED'
            : e?.code === 'CONSUMER_NOT_FOUND'
                ? 'OBS_CONSUMER_UNKNOWN'
                : fallbackCode;
        this.errorCode.set(code);
        this.error.set(e?.detail || e?.message || fallbackMessage);
    }

    private failWith(code: string, message: string): void {
        this.errorCode.set(code);
        this.error.set(message);
    }

    private transitionCounts(): Map<string, number> {
        const byTrace = new Map<string, ObservationDto[]>();
        for (const event of this.observations()) {
            if (!byTrace.has(event.traceId)) byTrace.set(event.traceId, []);
            byTrace.get(event.traceId)!.push(event);
        }
        const counts = new Map<string, number>();
        for (const events of byTrace.values()) {
            const sorted = events.filter((item) => item.workerId).sort((left, right) => String(left.at).localeCompare(String(right.at)));
            for (let index = 1; index < sorted.length; index += 1) {
                const key = `${sorted[index - 1].workerId}->${sorted[index].workerId}`;
                counts.set(key, (counts.get(key) || 0) + 1);
            }
        }
        return counts;
    }

    edgeMid(edge: GraphEdge): { x: number; y: number } {
        const match = /M ([\d.]+) ([\d.]+) L ([\d.]+) ([\d.]+)/.exec(edge.d);
        if (!match) return { x: 0, y: 0 };
        return { x: (Number(match[1]) + Number(match[3])) / 2, y: (Number(match[2]) + Number(match[4])) / 2 };
    }

    selectNode(id: string): void {
        this.selectedWorker.set(id === 'lead' ? '' : id);
    }

    startStream(traceId: string): void {
        this.pulseQuery.set(traceId);
        this.playPulse();
        setTimeout(() => document.getElementById('live-pulse')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 40);
    }

    playPulse(event?: Event): void {
        event?.preventDefault();
        this.stopPulse();
        const query = (this.pulseQuery() || this.pulseTrace()).trim().toLowerCase();
        if (!query) { this.pulseErrorCode.set('OBS_QUERY_EMPTY'); this.pulseError.set('Enter a trace ID or request text.'); return; }
        const traceIds = [...new Set(this.observations().map((item) => item.traceId))];
        const exact = traceIds.find((id) => id.toLowerCase() === query);
        const matched = exact || traceIds.find((id) => this.observations().some((item) => item.traceId === id && [
            item.workerId, item.event, item.outcome,
            (item.evidence as Record<string, unknown> | undefined)?.['userQuery'], (item.evidence as Record<string, unknown> | undefined)?.['requestHash'], (item.evidence as Record<string, unknown> | undefined)?.['requestLength'],
        ].join(' ').toLowerCase().includes(query)));
        if (!matched) { this.pulseErrorCode.set('OBS_TRACE_NOT_MATCHED'); this.pulseError.set('No trace or request matched.'); return; }
        const events = this.observations()
            .filter((item) => item.traceId === matched)
            .sort((left, right) => String(left.at).localeCompare(String(right.at)));
        if (!events.length) { this.pulseErrorCode.set('OBS_TRACE_EMPTY'); this.pulseError.set('Trace has no events.'); return; }
        this.pulseError.set('');
        this.pulseErrorCode.set('');
        this.pulseQuery.set(matched);
        this.pulseTrace.set(matched);
        void this.router.navigate([], { relativeTo: this.route, queryParams: { trace: matched }, queryParamsHandling: 'merge', replaceUrl: true });
        this.pulseEvents.set(events);
        this.pulseIndex.set(1);
        this.pulsePlaying.set(true);
        this.selectedWorker.set(events[0].workerId || '');
        this.pulseTimer = setInterval(() => {
            const next = this.pulseIndex() + 1;
            if (next > events.length) { this.stopPulse(); return; }
            this.pulseIndex.set(next);
            this.selectedWorker.set(events[Math.min(next, events.length) - 1]?.workerId || '');
            if (next >= events.length) this.stopPulse();
        }, 450);
    }

    stopPulse(): void {
        if (this.pulseTimer) clearInterval(this.pulseTimer);
        this.pulseTimer = null;
        this.pulsePlaying.set(false);
    }

    ngOnDestroy(): void {
        this.stopPulse();
    }

    private workerState(workerId: string): 'idle' | 'working' | 'done' | 'blocked' {
        const latest = this.observations()
            .filter((event) => event.workerId === workerId)
            .sort((left, right) => String(right.at).localeCompare(String(left.at)))[0];
        if (!latest) return 'idle';
        if (latest.event === 'prompt.submitted') return 'working';
        if (latest.outcome === 'PASS') return 'done';
        if (latest.outcome === 'FAIL' || latest.outcome === 'BLOCKED') return 'blocked';
        return 'idle';
    }

    shortId(id: string): string {
        return id.replace(/^worker-/, '').slice(0, 9);
    }

    openEvent(event: ObservationDto): void {
        if (event.event === 'prompt.submitted') {
            void this.router.navigate(['/observatory/requests', event.traceId], { queryParams: { consumer: this.consumerId() } });
            return;
        }
        void this.router.navigate(['/observatory/requests', event.traceId], { queryParams: { consumer: this.consumerId() } });
    }

    evidenceValue(event: ObservationDto, key: string): string {
        const value = (event.evidence as Record<string, unknown> | null) ?? {};
        const item = value[key];
        return item === undefined || item === null || item === '' ? '—' : String(item);
    }
}
