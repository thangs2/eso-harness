import { AfterViewInit, ChangeDetectionStrategy, Component, ElementRef, OnDestroy, OnInit, computed, effect, inject, signal, viewChild } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { CONTROL_PLANE_API_CLIENT } from '../../../core/tokens.js';
import type { ConsumerSummary, ObservationDto } from '../../../../../../../libs/api-client/types.js';
import { OfficeScene, type OfficeStatus, type OfficeWorker } from '../components/office-scene.js';

interface WorkerDef {
    id: string;
    label: string;
    role: string;
    color: string;
}

const WORKERS: WorkerDef[] = [
    { id: 'worker-scout', label: 'Scout', role: 'Research', color: '#67e8f9' },
    { id: 'worker-plan', label: 'Plan', role: 'Planner', color: '#60a5fa' },
    { id: 'worker-build', label: 'Build', role: 'Builder', color: '#34d399' },
    { id: 'worker-verify', label: 'Verify', role: 'QA', color: '#a78bfa' },
    { id: 'worker-audit', label: 'Audit', role: 'Auditor', color: '#fbbf24' },
    { id: 'worker-fixbug', label: 'Fixbug', role: 'Fixer', color: '#fb923c' },
    { id: 'worker-qc', label: 'QC 1', role: 'QC', color: '#f472b6' },
    { id: 'worker-qc-2', label: 'QC 2', role: 'QC', color: '#fb7185' },
];

@Component({
    selector: 'eso-office-page',
    standalone: true,
    imports: [MatButtonModule, RouterLink],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './office.page.html',
    styleUrl: './office.page.scss',
})
export class OfficePage implements OnInit, AfterViewInit, OnDestroy {
    private readonly api = inject(CONTROL_PLANE_API_CLIENT, { optional: true });
    private readonly route = inject(ActivatedRoute);
    private readonly router = inject(Router);
    private readonly canvas = viewChild<ElementRef<HTMLCanvasElement>>('canvas');
    private scene: OfficeScene | null = null;
    private timer: ReturnType<typeof setInterval> | null = null;

    readonly consumers = signal<ConsumerSummary[]>([]);
    readonly consumerId = signal('');
    readonly observations = signal<ObservationDto[]>([]);
    readonly loading = signal(false);
    readonly error = signal('');
    readonly selectedWorker = signal('');
    readonly sceneReady = signal(false);
    readonly activeTraceId = signal('');
    /** BUG-29: the 5 s poll must be stoppable, otherwise the page keeps loading for as long as it is open. */
    readonly autoRefresh = signal(true);

    readonly workers = computed<OfficeWorker[]>(() => {
        const trace = this.activeTraceId();
        const all = this.observations();
        const rows = trace ? all.filter((item) => item.traceId === trace) : all;
        return WORKERS.map((def) => {
            const latest = rows.find((item) => item.workerId === def.id);
            const any = all.find((item) => item.workerId === def.id);
            const status = latest ? this.statusFor(latest) : any ? 'idle' : 'offline';
            return {
                id: def.id,
                label: def.label,
                role: def.role,
                color: def.color,
                status,
                lastEvent: latest?.event || 'no event',
                lastAt: latest?.at || '—',
                traceId: trace,
            };
        });
    });
    readonly traceId = computed(() => this.activeTraceId());
    readonly traceSummary = computed(() => {
        const trace = this.traceId();
        if (!trace) return null;
        const rows = this.observations().filter((item) => item.traceId === trace);
        const last = rows[0];
        return { events: rows.length, workers: new Set(rows.map((item) => item.workerId).filter(Boolean)).size, outcome: last?.outcome || '—', lastAt: last?.at || '' };
    });
    readonly missionTitle = computed(() => this.traceId() || 'No active mission');
    readonly activity = computed(() => this.observations().slice(0, 12));
    readonly requestCount = computed(() => this.observations().filter((item) => item.event === 'prompt.submitted').length);

    private readonly syncScene = effect(() => {
        const workers = this.workers();
        if (!this.sceneReady() || !this.scene) return;
        this.scene.setWorkers(workers);
        const selected = this.selectedWorker();
        if (selected) this.scene.setSelected(selected);
    });

    ngOnInit(): void {
        void this.init();
        this.startPolling();
    }

    private startPolling(): void {
        if (this.timer) return;
        this.timer = setInterval(() => { if (this.autoRefresh() && !this.loading()) void this.load(); }, 5000);
    }

    private stopPolling(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    toggleAutoRefresh(): void {
        const next = !this.autoRefresh();
        this.autoRefresh.set(next);
        if (next) {
            this.startPolling();
            void this.load();
        } else {
            this.stopPolling();
        }
    }

    ngAfterViewInit(): void {
        const canvas = this.canvas()?.nativeElement;
        if (!canvas) return;
        this.scene = new OfficeScene(canvas, (workerId) => this.selectWorker(workerId));
        this.sceneReady.set(true);
    }

    ngOnDestroy(): void {
        this.stopPolling();
        this.scene?.dispose();
        this.syncScene.destroy();
    }

    private async init(): Promise<void> {
        if (!this.api) return;
        try {
            const list = await this.api.listConsumers();
            this.consumers.set(list.items || []);
        } catch (error) {
            this.error.set((error as Error)?.message || 'Unable to load consumers');
        }
        const query = this.route.snapshot.queryParamMap;
        const requested = query.get('consumer') || '';
        const fallback = this.consumers()[0]?.id || '';
        this.consumerId.set(requested && this.consumers().some((item) => item.id === requested) ? requested : fallback);
        if (this.consumerId()) await this.load();
    }

    selectConsumer(id: string): void {
        this.consumerId.set(id);
        this.selectedWorker.set('');
        // BUG-29: never keep the previous consumer's rows on screen while the new one loads.
        this.observations.set([]);
        this.activeTraceId.set('');
        this.error.set('');
        void this.router.navigate([], { relativeTo: this.route, queryParams: { consumer: id }, queryParamsHandling: 'merge', replaceUrl: true });
        void this.load();
    }

    async load(): Promise<void> {
        if (!this.api || !this.consumerId()) return;
        this.loading.set(true);
        this.error.set('');
        try {
            const rows = await this.api.getConsumerObservations(this.consumerId(), 500);
            const sorted = [...rows].sort((left, right) => String(right.at || right.receivedAt).localeCompare(String(left.at || left.receivedAt)));
            this.observations.set(sorted);
            const counts = new Map<string, number>();
            for (const event of sorted) counts.set(event.traceId, (counts.get(event.traceId) || 0) + 1);
            const best = [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] || sorted[0]?.traceId || '';
            if (best && best !== this.activeTraceId()) this.activeTraceId.set(best);
        } catch (error) {
            this.error.set((error as Error)?.message || 'Unable to load events');
            // BUG-29: a failed poll must not leave the last successful rows looking current.
            this.observations.set([]);
            this.activeTraceId.set('');
        } finally {
            this.loading.set(false);
        }
    }

    selectWorker(id: string): void {
        this.selectedWorker.set(id);
        this.scene?.setSelected(id);
    }

    selectEvent(event: ObservationDto): void {
        if (event.workerId) this.selectWorker(event.workerId);
    }

    resetCamera(): void {
        this.scene?.resetCamera();
    }

    workerById(id: string): OfficeWorker | undefined {
        return this.workers().find((item) => item.id === id);
    }

    workerColor(workerId: string | null | undefined): string {
        return WORKERS.find((item) => item.id === workerId)?.color || '#64748b';
    }

    private statusFor(event: ObservationDto | undefined): OfficeStatus {
        if (!event) return 'offline';
        if (event.event === 'prompt.submitted') return 'working';
        if (event.outcome === 'FAIL' || event.outcome === 'BLOCKED') return 'blocked';
        if (event.outcome === 'PASS') return 'done';
        return 'thinking';
    }
}
