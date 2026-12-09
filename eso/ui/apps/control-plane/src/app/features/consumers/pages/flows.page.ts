import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { FCanvasComponent, FFlowModule, type FCreateConnectionEvent, type FMoveNodesEvent } from '@foblex/flow';
import { ActivatedRoute } from '@angular/router';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
import type { FlowDefinitionDto, FlowProposalDto, FlowSummaryDto, FlowValidationDto, WorkerConfigDto } from '../../../../../../../libs/api-client/types.js';

@Component({
    selector: 'eso-flows-page',
    standalone: true,
    imports: [FormsModule, MatButtonModule, MatFormFieldModule, MatInputModule, MatSelectModule, FFlowModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './flows.page.html',
    styleUrl: './flows.page.scss',
})
export class FlowsPage implements OnInit {
    private readonly service = inject(ConsumerProfileService);
    private readonly route = inject(ActivatedRoute);
    private readonly canvas = viewChild(FCanvasComponent);

    readonly consumerId = this.route.snapshot.paramMap.get('id') || '';
    readonly summaries = signal<FlowSummaryDto[]>([]);
    readonly active = signal<FlowDefinitionDto | null>(null);
    readonly workers = signal<WorkerConfigDto | null>(null);
    readonly selectedNode = signal<string | null>(null);
    readonly selectedEdge = signal<string | null>(null);
    readonly validation = signal<FlowValidationDto | null>(null);
    readonly error = signal('');
    readonly errorCode = signal('');
    readonly loading = signal(false);
    readonly creating = signal(false);
    readonly validating = signal(false);
    readonly publishing = signal(false);
    readonly proposal = signal<FlowProposalDto | null>(null);
    readonly proposalApplying = signal(false);
    readonly deleteDraftConfirm = signal(false);
    readonly deletingDraft = signal(false);
    readonly renaming = signal(false);
    readonly renameDraft = signal('');
    readonly renameSaving = signal(false);
    readonly history = signal<FlowDefinitionDto[]>([]);
    readonly future = signal<FlowDefinitionDto[]>([]);
    readonly selectedEdgeView = computed(() => {
        const flow = this.active();
        return flow?.edges.find((edge) => edge.id === this.selectedEdge()) || null;
    });


    ngOnInit(): void {
        void this.load();
    }

    /** Mã lỗi tầng UI cho page flows: 401/403 ⇒ FLOW_DENIED · 404 ⇒ FLOW_NOT_FOUND. */
    private fail(err: unknown, fallbackCode: string, fallbackMessage: string): void {
        const e = err as { status?: number; code?: string; detail?: string; message?: string };
        const code = e?.status === 401 || e?.status === 403
            ? 'FLOW_DENIED'
            : e?.status === 404
                ? 'FLOW_NOT_FOUND'
                : fallbackCode;
        this.errorCode.set(code);
        this.error.set(e?.detail || e?.message || fallbackMessage);
    }

    activeId(): string {
        return this.active()?.id || '';
    }

    private load(): Promise<void> {
        this.loading.set(true);
        return Promise.all([this.service.getFlows(this.consumerId), this.service.getWorkers(this.consumerId), this.service.getFlowProposal(this.consumerId)])
            .then(([flows, workers, proposal]) => {
                this.summaries.set(flows);
                this.workers.set(workers);
                this.proposal.set(proposal.available ? proposal : null);
                if (flows.length > 0) return this.selectFlow(flows[0].id);
                return undefined;
            })
            .catch((err) => this.fail(err, 'FLOW_UPSTREAM_FAILED', 'Could not load flows'))
            .finally(() => this.loading.set(false));
    }

    selectFlow(id: string): Promise<void> {
        this.error.set('');
        return this.service.getFlow(this.consumerId, id)
            .then((flow) => {
                const arranged = flow.status === 'published' ? this.arrangeFlow(flow) : flow;
                this.active.set(arranged);
                this.history.set([]);
                this.future.set([]);
                this.selectedEdge.set(flow.edges[0]?.id || null);
                this.validation.set(null);
            })
            .catch((err) => this.fail(err, 'FLOW_UPSTREAM_FAILED', 'Could not load flow'));
    }

    createFlow(): void {
        const workers = this.workers()?.workers || [];
        if (workers.length === 0) {
            this.errorCode.set('FLOW_WORKERS_REQUIRED');
        this.error.set('Save workers first. A flow cannot reference an empty worker set.');
            return;
        }
        this.creating.set(true);
        const id = this.uniqueFlowId('flow-seven-star');
        this.service.getDefaultFlow(this.consumerId)
            .catch(() => null)
            .then((defaultFlow) => {
                const defaultIds = new Set((defaultFlow?.nodes || []).map((node) => node.workerId));
                const selected = defaultIds.size > 0 ? workers.filter((worker) => defaultIds.has(worker.id)) : workers.filter((worker) => worker.status === 'active');
                const nodes = selected.map((worker) => ({ workerId: worker.id, x: 0, y: 0 }));
                const edges = defaultFlow?.edges?.length
                    ? defaultFlow.edges.map((edge, index) => ({ id: `e-${index + 1}`, from: edge.from, to: edge.to, on: edge.on || 'PASS' }))
                    : (this.workers()?.edges || []).map((edge, index) => ({ id: `e-${index + 1}`, from: edge.from, to: edge.to, on: edge.on || 'PASS' }));
                const arranged = this.arrangeFlow({ id, name: 'Seven-Star Formation', version: 1, status: 'draft', nodes, edges, viewport: { x: 0, y: 0, zoom: 1 } } as FlowDefinitionDto);
                return this.service.saveFlow(this.consumerId, id, { ...arranged, viewport: { x: 0, y: 0, zoom: 1 } });
            })
            .then(() => this.service.getFlows(this.consumerId))
            .then((flows) => {
                this.summaries.set(flows);
                return this.selectFlow(id);
            })
            .catch((err) => this.fail(err, 'FLOW_UPSTREAM_FAILED', 'Could not create flow'))
            .finally(() => this.creating.set(false));
    }

    private arrangeFlow(flow: FlowDefinitionDto): FlowDefinitionDto {
        // Mirrors the worker formation used by the Observatory Worker graph:
        // scout/plan at the top, build/verify in the middle, audit left, qc left-bottom,
        // qc-2 right-bottom and fixbug on the returning branch.
        const formation: Record<string, { x: number; y: number }> = {
            'worker-scout': { x: 280, y: 40 },
            'worker-plan': { x: 500, y: 112 },
            'worker-build': { x: 280, y: 250 },
            'worker-verify': { x: 500, y: 322 },
            'worker-audit': { x: 130, y: 422 },
            'worker-fixbug': { x: 500, y: 482 },
            'worker-qc': { x: 50, y: 552 },
            'worker-qc-2': { x: 740, y: 552 },
        };
        const fallback = (index: number) => ({ x: 80 + (index % 3) * 210, y: 40 + Math.floor(index / 3) * 110 });
        return { ...flow, nodes: flow.nodes.map((node, index) => ({ ...node, ...(formation[node.workerId] || fallback(index)) })) };
    }

    autoArrange(): void {
        const flow = this.active();
        if (!flow) return;
        this.commit(this.arrangeFlow(flow));
        setTimeout(() => this.fitCanvas(), 50);
    }

    snapGrid(): void {
        const flow = this.active();
        if (!flow) return;
        const size = 24;
        const nodes = flow.nodes.map((node) => ({
            ...node,
            x: Math.round(node.x / size) * size,
            y: Math.round(node.y / size) * size,
        }));
        if (nodes.every((node, index) => node.x === flow.nodes[index].x && node.y === flow.nodes[index].y)) return;
        this.commit({ ...flow, nodes });
        setTimeout(() => this.fitCanvas(), 50);
    }

    isEdgeDimmed(edge: { id: string; from: string; to: string }): boolean {
        const selectedEdge = this.selectedEdge();
        if (selectedEdge) return selectedEdge !== edge.id;
        const selectedNode = this.selectedNode();
        return Boolean(selectedNode && edge.from !== selectedNode && edge.to !== selectedNode);
    }

    startRename(): void {
        const flow = this.active();
        if (!flow) return;
        this.renameDraft.set(flow.name);
        this.renaming.set(true);
    }

    onRenameInput(event: Event): void {
        this.renameDraft.set((event.target as HTMLInputElement).value);
    }

    cancelRename(): void {
        this.renaming.set(false);
        this.renameDraft.set('');
    }

    saveRename(): void {
        const flow = this.active();
        const name = this.renameDraft().trim();
        if (!flow || !name || name === flow.name) { this.cancelRename(); return; }
        this.renameSaving.set(true);
        this.commit({ ...flow, name });
        this.saveDraft()
            .then(() => {
                this.renaming.set(false);
                this.renameDraft.set('');
            })
            .finally(() => this.renameSaving.set(false));
    }

    deleteDraft(): void {
        const flow = this.active();
        if (!flow || flow.status !== 'draft') return;
        this.deletingDraft.set(true);
        this.service.deleteFlowDraft(this.consumerId, flow.id)
            .then(() => this.service.getFlows(this.consumerId))
            .then((flows) => {
                this.summaries.set(flows);
                this.deleteDraftConfirm.set(false);
                this.active.set(null);
                if (flows.length > 0) return this.selectFlow(flows[0].id);
                return undefined;
            })
            .catch((err) => this.fail(err, 'FLOW_UPSTREAM_FAILED', 'Could not delete draft'))
            .finally(() => this.deletingDraft.set(false));
    }

    private uniqueFlowId(base: string): string {
        const ids = new Set(this.summaries().map((flow) => flow.id));
        if (!ids.has(base)) return base;
        let index = 2;
        while (ids.has(`${base}-${index}`)) index++;
        return `${base}-${index}`;
    }

    private commit(next: FlowDefinitionDto): void {
        const current = this.active();
        if (!current) return;
        this.history.update((items) => [...items.slice(-49), current]);
        this.future.set([]);
        this.active.set(next);
    }

    undo(): void {
        const previous = this.history().at(-1);
        const current = this.active();
        if (!previous || !current) return;
        this.history.update((items) => items.slice(0, -1));
        this.future.update((items) => [current, ...items].slice(0, 50));
        this.active.set(previous);
    }

    redo(): void {
        const next = this.future()[0];
        const current = this.active();
        if (!next || !current) return;
        this.future.update((items) => items.slice(1));
        this.history.update((items) => [...items.slice(-49), current]);
        this.active.set(next);
    }

    onMoveNodes(event: FMoveNodesEvent): void {
        const flow = this.active();
        if (!flow) return;
        const positions = new Map(event.nodes.map((item) => [item.id, item.position]));
        let changed = false;
        const nodes = flow.nodes.map((node) => {
            const position = positions.get(node.workerId);
            if (!position) return node;
            if (position.x === node.x && position.y === node.y) return node;
            changed = true;
            return { ...node, x: Math.round(position.x), y: Math.round(position.y) };
        });
        if (changed) this.commit({ ...flow, nodes });
    }

    onCreateConnection(event: FCreateConnectionEvent): void {
        const flow = this.active();
        if (!flow || !event.targetId) return;
        const from = event.sourceId.replace(/^out-/, '');
        const to = event.targetId.replace(/^in-/, '');
        if (!flow.nodes.some((node) => node.workerId === from) || !flow.nodes.some((node) => node.workerId === to)) return;
        if (flow.edges.some((edge) => edge.from === from && edge.to === to)) return;
        const edge = { id: `e-${from}-${to}`, from, to, on: 'PASS', condition: { kind: 'outcome', equals: 'PASS' }, priority: 0 };
        this.commit({ ...flow, edges: [...flow.edges, edge] });
        this.selectedEdge.set(edge.id);
    }

    removeEdge(edgeId: string): void {
        const flow = this.active();
        if (!flow) return;
        this.commit({ ...flow, edges: flow.edges.filter((edge) => edge.id !== edgeId) });
        if (this.selectedEdge() === edgeId) this.selectedEdge.set(null);
    }

    updateEdge(edgeId: string, field: 'on', value: string): void {
        const flow = this.active();
        if (!flow) return;
        this.commit({ ...flow, edges: flow.edges.map((edge) => edge.id === edgeId ? { ...edge, [field]: value } : edge) });
    }

    updateGuard(edgeId: string, value: string): void {
        const flow = this.active();
        if (!flow) return;
        this.commit({ ...flow, edges: flow.edges.map((edge) => edge.id === edgeId ? { ...edge, condition: value ? { kind: 'guard', equals: value } : undefined } : edge) });
    }

    saveDraft(): Promise<void> {
        const flow = this.active();
        if (!flow) return Promise.resolve();
        this.error.set('');
        return this.service.saveFlow(this.consumerId, flow.id, flow)
            .then((saved) => Promise.all([this.service.getFlows(this.consumerId), Promise.resolve(saved)]))
            .then(([flows, saved]) => {
                this.summaries.set(flows);
                this.active.set(saved);
            })
            .catch((err) => this.fail(err, 'FLOW_UPSTREAM_FAILED', 'Could not save flow'));
    }

    validate(): void {
        const flow = this.active();
        if (!flow) return;
        this.validating.set(true);
        this.error.set('');
        this.service.validateFlow(this.consumerId, flow.id, flow)
            .then((result) => this.validation.set(result))
            .catch((err) => this.fail(err, 'FLOW_UPSTREAM_FAILED', 'Could not validate flow'))
            .finally(() => this.validating.set(false));
    }

    publish(): void {
        const flow = this.active();
        if (!flow) return;
        this.publishing.set(true);
        this.error.set('');
        this.service.validateFlow(this.consumerId, flow.id, flow)
            .then((result) => {
                this.validation.set(result);
                if (!result.ok) return null;
                return this.saveDraft().then(() => this.service.publishFlow(this.consumerId, flow.id));
            })
            .then((result) => {
                if (!result) return;
                return this.load();
            })
            .catch((err) => this.fail(err, 'FLOW_UPSTREAM_FAILED', 'Could not publish flow'))
            .finally(() => this.publishing.set(false));
    }

    applyProposal(): void {
        const proposal = this.proposal();
        if (!proposal) return;
        this.proposalApplying.set(true);
        this.service.applyFlowProposal(this.consumerId)
            .then(() => this.load())
            .then(() => this.proposal.set(null))
            .catch((err) => this.fail(err, 'FLOW_UPSTREAM_FAILED', 'Could not apply SLP proposal'))
            .finally(() => this.proposalApplying.set(false));
    }

    isActiveDefault(): boolean {
        return Boolean(this.active() && this.summaries().find((flow) => flow.id === this.active()?.id)?.isDefault);
    }

    setDefault(): void {
        const flow = this.active();
        if (!flow || flow.status !== 'published') return;
        this.service.setDefaultFlow(this.consumerId, flow.id, flow.version)
            .then(() => this.load())
            .catch((err) => this.fail(err, 'FLOW_UPSTREAM_FAILED', 'Could not set default flow'));
    }

    fitCanvas(): void {
        setTimeout(() => this.canvas()?.fitToScreen({ x: 32, y: 32 }, false, false, 1), 80);
    }

    workerLabel(id: string): string {
        return this.workers()?.workers.find((worker) => worker.id === id)?.name || id;
    }

    workerRole(id: string): string {
        return this.workers()?.workers.find((worker) => worker.id === id)?.role || 'worker';
    }

    workerLayer(id: string): string {
        return this.workers()?.workers.find((worker) => worker.id === id)?.layer || 'peer';
    }

    workerStatus(id: string): string {
        return this.workers()?.workers.find((worker) => worker.id === id)?.status || 'declared';
    }

    workerScope(id: string): string {
        const scope = this.workers()?.workers.find((worker) => worker.id === id)?.scope || '';
        return scope.length > 28 ? scope.slice(0, 26) + '…' : scope;
    }

    workerInitial(id: string): string {
        return (this.workerLabel(id) || 'W').slice(0, 1).toUpperCase();
    }
}
