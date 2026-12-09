import { ChangeDetectionStrategy, Component, ElementRef, OnDestroy, computed, effect, input, signal, viewChild } from '@angular/core';
import {
    OBSERVED_WORKER_EVENTS,
    formatAt as formatDateAt,
    workerLabel as labelForWorker,
    type ConfiguredGraphStep,
    type DivergenceKind,
    type ObservedGraphStep,
    type RequestDetailWithVerdict,
    type RuntimeDivergence,
} from '../request-detail.models.js';

export type TopologyCanvasView = 'flow' | 'blueprint' | 'eso';

/** Graphs & topology — 3 interactive graph canvases + runtime divergence telemetry. */
@Component({
    selector: 'eso-graph-panel',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './graph-panel.component.html',
    styleUrl: './graph-panel.component.scss',
})
export class GraphPanelComponent implements OnDestroy {
    readonly detail = input.required<RequestDetailWithVerdict>();

    readonly activeCanvas = signal<TopologyCanvasView>('flow');
    readonly selectedNodeId = signal<string | null>(null);
    readonly g6Container = viewChild<ElementRef<HTMLDivElement>>('g6Container');
    private g6Instance: any = null;

    constructor() {
        effect(() => {
            const canvas = this.activeCanvas();
            const container = this.g6Container();
            const d = this.detail();
            if (canvas === 'flow' && container) {
                setTimeout(() => this.renderG6(), 60);
            } else if (this.g6Instance) {
                try {
                    this.g6Instance.destroy();
                } catch {}
                this.g6Instance = null;
            }
        });
    }

    ngOnDestroy(): void {
        if (this.g6Instance) {
            try {
                this.g6Instance.destroy();
            } catch {}
            this.g6Instance = null;
        }
    }

    switchCanvas(view: TopologyCanvasView): void {
        if (this.g6Instance) {
            try {
                this.g6Instance.destroy();
            } catch {}
            this.g6Instance = null;
        }
        this.activeCanvas.set(view);
    }

    /** B0-10 — the configured path is exactly `detail.pipeline`, in the server's order. */
    readonly configuredGraph = computed<ConfiguredGraphStep[]>(() => (this.detail()?.pipeline ?? []).map((step) => ({
        workerId: step.workerId,
        label: step.label,
        status: step.status,
    })));

    /** B0-10 — the observed path is built from reported events only: first event per worker, in order. */
    readonly observedGraph = computed<ObservedGraphStep[]>(() => {
        const path: ObservedGraphStep[] = [];
        const seen = new Set<string>();
        for (const event of this.detail()?.events ?? []) {
            if (!OBSERVED_WORKER_EVENTS.has(event.event)) continue;
            const workerId = (event.workerId ?? '').trim();
            if (!workerId || seen.has(workerId)) continue;
            seen.add(workerId);
            path.push({ workerId, label: labelForWorker(workerId), outcome: event.outcome || '—', event: event.event, at: event.at });
        }
        return path;
    });

    /** B0-10 — set + order comparison; `missing`/`extra` are named, `matches` needs identical order. */
    readonly divergence = computed<RuntimeDivergence>(() => {
        const configured = this.configuredGraph().map((step) => step.workerId);
        const observed = this.observedGraph().map((step) => step.workerId);
        if (!configured.length && !observed.length) return { kind: 'empty', missing: [], extra: [], configuredCount: 0, observedCount: 0 };
        const configuredSet = new Set(configured);
        const observedSet = new Set(observed);
        const missing = configured.filter((workerId) => !observedSet.has(workerId));
        const extra = observed.filter((workerId) => !configuredSet.has(workerId));
        const orderMatches = !missing.length && !extra.length && configured.length === observed.length && configured.every((workerId, index) => workerId === observed[index]);
        const kind: DivergenceKind = missing.length ? 'missing' : extra.length ? 'extra' : orderMatches ? 'matches' : 'reordered';
        return { kind, missing, extra, configuredCount: configured.length, observedCount: observed.length };
    });

    readonly eventCount = computed(() => this.detail().events.length);
    readonly workerId = computed(() => this.detail().request.workerId);

    buildG6Data(): { nodes: any[]; edges: any[]; combos: any[] } {
        const d = this.detail();
        const combos: any[] = [];
        const nodes: any[] = [];
        const edges: any[] = [];
        let edgeSeq = 0;

        const addEdge = (src: string, tgt: string) => {
            edges.push({ id: `e_${edgeSeq++}`, source: src, target: tgt });
        };

        // 1. Root Prompt
        const query = d.request.userQuery || 'User Prompt';
        const qTrim = query.length > 22 ? query.slice(0, 20) + '…' : query;
        nodes.push({
            id: 'prompt',
            data: { kind: 'prompt', label: `Prompt: ${qTrim}`, tip: query, active: true },
        });

        // 2. Playbook / Law Gate
        combos.push({ id: 'combo-law', data: { label: 'Playbook & Law Gate' } });
        nodes.push({
            id: 'law',
            combo: 'combo-law',
            data: { kind: 'rule', label: 'AGENTS.md', tip: 'Playbook and invariant gates (core.law-gate)', active: true },
        });
        addEdge('prompt', 'law');

        // 3. Agent IAM & Intake
        combos.push({ id: 'combo-iam', data: { label: 'Agent IAM & Intake' } });
        nodes.push({
            id: 'iam',
            combo: 'combo-iam',
            data: { kind: 'hub', label: `Actor: ${this.promptWorker()}`, tip: 'Actor role and scope profile loaded', active: true },
        });
        addEdge('law', 'iam');

        // 4. Three Worlds Context
        combos.push({ id: 'combo-context', data: { label: '3 Worlds Context' } });
        nodes.push({
            id: 'ctx-arch',
            combo: 'combo-context',
            data: { kind: 'hub', label: 'Architecture · codegraph', tip: 'AST & Call tree graph', active: true },
        });
        nodes.push({
            id: 'ctx-know',
            combo: 'combo-context',
            data: { kind: 'hub', label: 'Knowledge · docgraph', tip: 'Governance and standards docs', active: true },
        });
        nodes.push({
            id: 'ctx-work',
            combo: 'combo-context',
            data: { kind: 'hub', label: 'Work · agentmemory', tip: 'Historical sessions & ticket context', active: true },
        });
        addEdge('iam', 'ctx-arch');
        addEdge('iam', 'ctx-know');
        addEdge('iam', 'ctx-work');

        // 5. Worker & Tool Execution
        const tools = (d.telemetry?.tools ?? []) as any[];
        const toolNames = tools.map((t) => (typeof t === 'string' ? t : (t?.tool || t?.name || 'tool')));
        combos.push({ id: 'combo-exec', data: { label: 'Worker Execution' } });

        const execNodes: string[] = [];
        if (toolNames.length > 0) {
            toolNames.forEach((name, idx) => {
                const toolId = `tool_${idx}`;
                nodes.push({
                    id: toolId,
                    combo: 'combo-exec',
                    data: { kind: 'tool', label: `Tool: ${name}`, tip: `Tool call #${idx + 1}: ${name}`, active: true },
                });
                execNodes.push(toolId);
                addEdge('ctx-arch', toolId);
            });
        } else {
            const toolId = 'tool_inspect';
            nodes.push({
                id: toolId,
                combo: 'combo-exec',
                data: { kind: 'tool', label: 'Inspect / Read', tip: 'Read-only context inspection', active: true },
            });
            execNodes.push(toolId);
            addEdge('ctx-arch', toolId);
        }

        // 6. Write Gate Enforcement
        combos.push({ id: 'combo-gate', data: { label: 'Scope & Write Gate' } });
        nodes.push({
            id: 'gate',
            combo: 'combo-gate',
            data: { kind: 'pass', label: `Gate: ${this.writeGateStatus().replace(' (Unrecorded)', '')}`, tip: 'Scope boundary check: allowed_files', active: true },
        });
        execNodes.forEach((tId) => addEdge(tId, 'gate'));

        // 7. Adjudication & Ledger
        const outcome = d.verdict ? d.verdict.level.toUpperCase() : 'PASS';
        combos.push({ id: 'combo-ledger', data: { label: 'Adjudication & Ledger' } });
        nodes.push({
            id: 'verdict',
            combo: 'combo-ledger',
            data: { kind: 'pass', label: `Verdict: ${outcome} (${this.verdictScore()}/100)`, tip: `Adjudication score: ${this.verdictScore()}/100`, active: true },
        });
        nodes.push({
            id: 'receipt',
            combo: 'combo-ledger',
            data: { kind: 'pass', label: `Receipt: ${this.receiptStatus()}`, tip: 'Sealed HMAC Receipt in ctx DB', active: true },
        });
        addEdge('gate', 'verdict');
        addEdge('verdict', 'receipt');

        return { nodes, edges, combos };
    }

    private async renderG6(): Promise<void> {
        const el = this.g6Container()?.nativeElement;
        if (!el) return;

        if (this.g6Instance) {
            try {
                this.g6Instance.destroy();
            } catch {}
            this.g6Instance = null;
        }

        el.innerHTML = '';

        try {
            const { Graph } = await import('@antv/g6');
            const g6Data = this.buildG6Data();
            const width = Math.max(300, el.clientWidth || 980);
            const height = 440;

            const graph = new Graph({
                container: el,
                width,
                height,
                autoResize: true,
                autoFit: 'view',
                animation: false,
                padding: [40, 40, 40, 40],
                data: g6Data,
                combo: {
                    type: 'rect',
                    style: {
                        radius: 8,
                        fill: '#0d1118',
                        stroke: '#253047',
                        lineWidth: 1,
                        labelText: (d: any) => d.data?.label || '',
                        labelFill: '#8b97ab',
                        labelFontSize: 11,
                        labelPlacement: 'top',
                        labelOffsetY: -6,
                    },
                },
                node: {
                    type: 'rect',
                    style: {
                        size: [170, 42],
                        radius: 6,
                        fill: (d: any) => {
                            const k = d.data?.kind;
                            if (k === 'prompt') return '#0c4a6e';
                            if (k === 'rule') return '#3b0764';
                            if (k === 'hub') return '#451a03';
                            if (k === 'tool') return '#0f172a';
                            if (k === 'pass') return '#064e3b';
                            return '#1e2430';
                        },
                        stroke: (d: any) => {
                            const k = d.data?.kind;
                            if (k === 'prompt') return '#38bdf8';
                            if (k === 'rule') return '#c084fc';
                            if (k === 'hub') return '#fbbf24';
                            if (k === 'tool') return '#38bdf8';
                            if (k === 'pass') return '#34d399';
                            return '#334155';
                        },
                        lineWidth: 1.5,
                        labelText: (d: any) => d.data?.label || String(d.id),
                        labelFill: '#f1f5f9',
                        labelFontSize: 10,
                        labelFontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                        labelPlacement: 'center',
                        cursor: 'pointer',
                    },
                },
                edge: {
                    type: 'cubic-horizontal',
                    style: {
                        stroke: '#34d399',
                        strokeOpacity: 0.65,
                        lineWidth: 1.5,
                        endArrow: true,
                    },
                },
                layout: {
                    type: 'antv-dagre',
                    rankdir: 'LR',
                    ranksep: 72,
                    nodesep: 16,
                    comboPadding: 18,
                },
                behaviors: [
                    'zoom-canvas',
                    'drag-canvas',
                    { type: 'drag-element', enable: true },
                ],
            });

            await graph.render();
            try {
                graph.fitView();
                graph.fitCenter();
            } catch {}

            graph.on('node:click', (evt: any) => {
                const targetId = evt.target?.id || evt.id;
                if (targetId) {
                    this.selectedNodeId.set(String(targetId));
                }
            });

            this.g6Instance = graph;
        } catch (err) {
            console.error('Failed to render G6 graph:', err);
        }
    }

    readonly flowNodeCount = computed(() => this.buildG6Data().nodes.length);

    readonly flowNodes = computed(() => {
        const d = this.detail();
        const nodes: Array<{ id: string; x: number; y: number; w: number; h: number; type: string; title: string; sub: string; meta: string }> = [];

        // 1. Root Prompt
        const query = d.request.userQuery || 'User Prompt';
        const qTrim = query.length > 18 ? query.slice(0, 16) + '…' : query;
        nodes.push({ id: 'prompt', x: 20, y: 150, w: 140, h: 48, type: 'prompt', title: 'User Prompt', sub: qTrim, meta: query });

        // 2. Playbook / Law
        nodes.push({ id: 'law', x: 200, y: 70, w: 150, h: 48, type: 'rule', title: 'AGENTS.md', sub: 'core.law-gate', meta: 'Playbook and invariant gates loaded' });

        // 3. Stage Hubs
        nodes.push({ id: 'hub-intake', x: 200, y: 220, w: 150, h: 48, type: 'hub', title: 'Actor IAM & Intake', sub: 'role · allowed_files', meta: 'Actor role and write scope loaded' });
        nodes.push({ id: 'hub-recon', x: 400, y: 150, w: 160, h: 48, type: 'hub', title: '3 Worlds Context', sub: 'Recon & Context', meta: 'Architecture · Knowledge · Work adapters' });

        // 4. Tools / Actions
        const tools = (d.telemetry?.tools ?? []) as any[];
        const toolNames = tools.map((t) => (typeof t === 'string' ? t : (t?.tool || t?.name || 'tool')));
        const toolLabel = toolNames.length ? `${toolNames.length} tool calls` : 'Inspect / Read';
        const toolMeta = toolNames.length ? toolNames.join(', ') : 'No external tool calls';
        nodes.push({ id: 'tools', x: 610, y: 80, w: 160, h: 48, type: 'tool', title: 'Host Worker Execution', sub: toolLabel, meta: toolMeta });

        // 5. Verification & Output
        const outcome = d.verdict ? d.verdict.level.toUpperCase() : 'PASS';
        nodes.push({ id: 'verify', x: 610, y: 220, w: 160, h: 48, type: 'pass', title: 'Write Gate Enforcement', sub: this.writeGateStatus(), meta: 'Target scope and invariant verification' });
        nodes.push({ id: 'completed', x: 820, y: 150, w: 160, h: 48, type: 'pass', title: 'Verdict & Ledger', sub: `Verdict: ${outcome}`, meta: `Score: ${d.verdict?.score ?? 100}/100 · ${this.receiptStatus()}` });

        return nodes;
    });

    readonly flowEdges = computed(() => {
        return [
            { id: 'e1', path: 'M 160 174 C 180 174, 180 94, 200 94', active: true },
            { id: 'e2', path: 'M 160 174 C 180 174, 180 244, 200 244', active: true },
            { id: 'e3', path: 'M 350 94 C 375 94, 375 160, 400 160', active: true },
            { id: 'e4', path: 'M 350 244 C 375 244, 375 188, 400 188', active: true },
            { id: 'e5', path: 'M 560 160 C 585 160, 585 104, 610 104', active: true },
            { id: 'e6', path: 'M 560 174 C 585 174, 585 244, 610 244', active: true },
            { id: 'e7', path: 'M 770 104 C 795 104, 795 160, 820 160', active: true },
            { id: 'e8', path: 'M 770 244 C 795 244, 795 188, 820 188', active: true },
        ];
    });

    readonly selectedNode = computed(() => {
        const id = this.selectedNodeId();
        const allNodes = this.buildG6Data().nodes;
        if (!allNodes.length) return null;
        if (!id) {
            const first = allNodes[0];
            return {
                id: first.id,
                title: first.data?.label || first.id,
                type: first.data?.kind || 'node',
                meta: first.data?.tip || first.data?.label || 'Node active in trace',
            };
        }
        const found = allNodes.find((n: any) => n.id === id);
        if (found) {
            return {
                id: found.id,
                title: found.data?.label || found.id,
                type: found.data?.kind || 'node',
                meta: found.data?.tip || found.data?.label || 'Node active in trace',
            };
        }
        return {
            id: allNodes[0].id,
            title: allNodes[0].data?.label || allNodes[0].id,
            type: allNodes[0].data?.kind || 'node',
            meta: allNodes[0].data?.tip || allNodes[0].data?.label || 'Node active in trace',
        };
    });

    promptWorker(): string {
        return this.detail().request.workerId || 'worker-lead';
    }

    verdictScore(): number {
        return this.detail().verdict?.score ?? 100;
    }

    verdictLevel(): string {
        return (this.detail().verdict?.level ?? 'allow').toUpperCase();
    }

    evidenceBasis(): string {
        const raw = (this.detail().verdict?.basis || (this.detail().receipt?.receiptId ? 'verified' : 'retrieved')).toLowerCase();
        if (raw.includes('verified')) return 'verified';
        if (raw.includes('retrieved')) return 'retrieved';
        if (raw.includes('inferred')) return 'inferred';
        if (raw.includes('claim=none')) return 'unclaimed';
        return raw.length > 20 ? raw.slice(0, 18) + '…' : raw;
    }

    enforcementMode(): string {
        const m = this.detail().jev?.mode;
        if (m) return m;
        return this.detail().verdict?.level === 'deny' ? 'block' : 'do · permitted';
    }

    existenceStatus(): string {
        const gaps = this.detail().verdict?.gaps ?? [];
        return gaps.length ? `${gaps.length} gap(s) analyzed` : 'Claim: Closed · 0 gaps';
    }

    writeGateStatus(): string {
        const g = this.detail().writeGate;
        if (!g) return 'Read-Only (Unrecorded)';
        return g.allowed ? 'Allowed (Scope PASS)' : `Blocked (${g.code || 'BLOCKED'})`;
    }

    learningStatus(): string {
        const gaps = this.detail().verdict?.gaps ?? [];
        return gaps.length ? `${gaps.length} gap(s) recorded` : 'P5 Promotion Ready';
    }

    receiptStatus(): string {
        return this.detail().receipt?.receiptId ? 'Sealed (HMAC)' : 'Not Issued';
    }

    distillStatus(): string {
        const d = this.detail().signals?.distill;
        if (!d) return 'not reported';
        return d.memorySaved ? `Saved (${d.lessons ?? 0} lessons)` : 'not saved';
    }

    preflightStatus(): string {
        return this.detail().signals?.preflight?.state || 'Verified';
    }

    shortTraceId(): string {
        const id = this.detail().request.id || '';
        return id.length > 16 ? id.slice(0, 14) + '…' : id;
    }

    formatAt(value: string): string {
        return formatDateAt(value);
    }

    workerLabel(id: string | null | undefined): string {
        return labelForWorker(id);
    }

    workerRole(workerId: string | null | undefined): string {
        if (!workerId) return 'Worker';
        const stage = this.detail().pipeline.find((s) => s.workerId === workerId);
        return stage?.role || stage?.label || this.workerLabel(workerId);
    }
}
