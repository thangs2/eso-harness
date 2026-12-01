import { ChangeDetectionStrategy, Component, EventEmitter, Output, computed, input } from '@angular/core';
import type { ObservationDto } from '../../../../../../../libs/api-client/types.js';

export type OfficeRoomState = 'idle' | 'working' | 'done' | 'blocked';

export interface OfficeWorker {
    id: string;
    label: string;
    events: number;
    failures: number;
    state?: OfficeRoomState;
}

interface OfficeRoom {
    id: string;
    label: string;
    index: number;
    theme: string;
    accent: string;
    events: number;
    failures: number;
    state: OfficeRoomState;
    x: number;
    y: number;
    scale: number;
    labelSide: 'top' | 'bottom';
}

const THEMES: Record<string, { theme: string; accent: string }> = {
    scout: { theme: 'Research', accent: '#60a5fa' },
    plan: { theme: 'Planning', accent: '#a78bfa' },
    build: { theme: 'Engineering', accent: '#34d399' },
    verify: { theme: 'Verification', accent: '#fbbf24' },
    audit: { theme: 'Audit', accent: '#f472b6' },
    qc: { theme: 'Quality', accent: '#22d3ee' },
    'qc-2': { theme: 'Quality 2', accent: '#2dd4bf' },
    fixbug: { theme: 'Repair Bay', accent: '#fb923c' },
};

/** 2.5D office: modular rooms arranged around the Lead brain. */
@Component({
    selector: 'eso-office-2d5d',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './office-2d5d.component.html',
    styleUrl: './office-2d5d.component.scss',
})
export class Office2d5dComponent {
    readonly workers = input<OfficeWorker[]>([]);
    readonly edges = input<{ from: string; to: string }[]>([]);
    readonly events = input<ObservationDto[]>([]);
    readonly pulseIndex = input(0);
    readonly playing = input(false);
    readonly selectedWorker = input('');
    @Output() readonly selectWorker = new EventEmitter<string>();

    readonly rooms = computed<OfficeRoom[]>(() => {
        const workers = this.workers();
        const visible = this.events().slice(0, Math.max(0, this.pulseIndex()));
        const count = workers.length;
        const center = { x: 50, y: 50 };
        const innerCount = Math.min(8, count);
        return workers.map((worker, index) => {
            const meta = THEMES[worker.id] || THEMES[worker.id.replace(/^worker-/, '')] || { theme: 'Workspace', accent: '#60a5fa' };
            let x = center.x;
            let y = center.y;
            let scale = 1;
            if (index < innerCount) {
                const angle = (-90 + (360 / Math.max(1, innerCount)) * index) * Math.PI / 180;
                x = center.x + Math.cos(angle) * 33;
                y = center.y + Math.sin(angle) * 29;
                scale = count > 8 ? .84 : .92;
            } else {
                const outerIndex = index - innerCount;
                const angle = (90 + outerIndex * 38) * Math.PI / 180;
                x = center.x + Math.cos(angle) * 43;
                y = center.y + Math.sin(angle) * 37;
                scale = .76;
            }
            const latest = [...visible].reverse().find((event) => event.workerId === worker.id);
            let state: OfficeRoomState = 'idle';
            if (latest?.event === 'prompt.submitted') state = 'working';
            else if (latest?.outcome === 'PASS') state = 'done';
            else if (latest?.outcome === 'FAIL' || latest?.outcome === 'BLOCKED') state = 'blocked';
            else if (!visible.length) state = worker.state || 'idle';
            return { id: worker.id, label: worker.label, index: index + 1, theme: meta.theme, accent: meta.accent, events: worker.events, failures: worker.failures, state, x, y, scale, labelSide: y < 48 ? 'top' : 'bottom' };
        });
    });
    readonly workerOrder = computed<string[]>(() => {
        const visible = this.events().slice(0, Math.max(0, this.pulseIndex())).filter((event) => event.workerId);
        const order: string[] = [];
        for (const event of visible) if (order[order.length - 1] !== event.workerId) order.push(event.workerId!);
        return order;
    });
    readonly linkViews = computed(() => {
        const order = this.workerOrder();
        const pairs = order.slice(1).map((to, index) => ({ from: order[index], to }));
        const rooms = new Map(this.rooms().map((room) => [room.id, room]));
        return this.edges().map((edge, index) => {
            const from = rooms.get(edge.from);
            const to = rooms.get(edge.to);
            if (!from || !to) return { id: String(index), d: '', midX: 0, midY: 0, onPath: false, active: false, step: 0 };
            const stepIndex = pairs.findIndex((pair) => pair.from === from.id && pair.to === to.id);
            const midX = (from.x + to.x) / 2;
            const midY = (from.y + to.y) / 2 - 5;
            const d = `M ${from.x} ${from.y} Q ${midX} ${(from.y + to.y) / 2 - 8} ${to.x} ${to.y}`;
            return { id: `${from.id}-${to.id}-${index}`, d, midX, midY, onPath: stepIndex >= 0, active: stepIndex === pairs.length - 1 && stepIndex >= 0, step: stepIndex + 1 };
        });
    });
    readonly stepLinks = computed(() => this.linkViews().filter((link) => link.onPath));
    readonly totalEvents = computed(() => this.workers().reduce((sum, worker) => sum + worker.events, 0));
}
