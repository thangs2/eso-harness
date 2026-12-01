import { ChangeDetectionStrategy, Component, EventEmitter, Output, computed, input } from '@angular/core';
import type { ObservationDto } from '../../../../../../../libs/api-client/types.js';
import type { OfficeWorker } from './office-2d5d.component.js';

interface FlowEdge { from: string; to: string; }
interface FlowNode { id: string; label: string; x: number; y: number; state: string; }

/** Worker flow layer: positions follow the Seven-Star Formation SVG node locations. */
@Component({
    selector: 'eso-workers-flow',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './workers-flow.component.html',
    styleUrl: './workers-flow.component.scss',
})
export class WorkersFlowComponent {
    readonly workers = input<OfficeWorker[]>([]);
    readonly edges = input<FlowEdge[]>([]);
    readonly events = input<ObservationDto[]>([]);
    readonly pulseIndex = input(0);
    readonly playing = input(false);
    readonly selectedWorker = input('');
    @Output() readonly selectWorker = new EventEmitter<string>();

    private readonly positions: Record<string, { x: number; y: number }> = {
        'worker-scout': { x: 392, y: 70 },
        'worker-plan': { x: 445, y: 122 },
        'worker-build': { x: 390, y: 268 },
        'worker-verify': { x: 423, y: 328 },
        'worker-audit': { x: 260, y: 404 },
        'worker-qc': { x: 218, y: 506 },
        'worker-qc-2': { x: 584, y: 506 },
        'worker-fixbug': { x: 423, y: 474 },
    };
    readonly nodes = computed<FlowNode[]>(() => {
        const visible = this.events().slice(0, Math.max(0, this.pulseIndex()));
        const inTrace = new Set(visible.map((event) => event.workerId).filter(Boolean) as string[]);
        return this.workers().map((worker) => {
            const point = this.positions[worker.id] || { x: 400, y: 280 };
            const latest = [...visible].reverse().find((event) => event.workerId === worker.id);
            let state = 'idle';
            if (!visible.length) state = worker.state || 'idle';
            else if (latest?.event === 'prompt.submitted') state = 'working';
            else if (latest?.outcome === 'PASS') state = 'done';
            else if (latest?.outcome === 'FAIL' || latest?.outcome === 'BLOCKED') state = 'blocked';
            else if (inTrace.has(worker.id)) state = 'working';
            return { id: worker.id, label: worker.label, x: point.x, y: point.y, state };
        });
    });
    readonly workerOrder = computed<string[]>(() => {
        const visible = this.events().slice(0, Math.max(0, this.pulseIndex())).filter((event) => event.workerId);
        const order: string[] = [];
        for (const event of visible) if (order[order.length - 1] !== event.workerId) order.push(event.workerId!);
        return order;
    });
    readonly activeId = computed(() => this.workerOrder().at(-1) || this.selectedWorker());
    readonly edgeViews = computed(() => {
        const nodes = new Map(this.nodes().map((node) => [node.id, node]));
        const order = this.workerOrder();
        const active = this.activeId();
        const previous = order.length > 1 ? order[order.length - 2] : '';
        return this.edges().map((edge, index) => {
            const from = nodes.get(edge.from);
            const to = nodes.get(edge.to);
            if (!from || !to) return { id: String(index), d: '', active: false, onPath: false };
            const midX = (from.x + to.x) / 2;
            const d = `M ${from.x} ${from.y} C ${midX} ${from.y}, ${midX} ${to.y}, ${to.x} ${to.y}`;
            const onPath = order.some((id, i) => i > 0 && order[i - 1] === edge.from && id === edge.to);
            return { id: `${edge.from}-${edge.to}`, d, active: edge.from === previous && edge.to === active, onPath };
        });
    });
}
