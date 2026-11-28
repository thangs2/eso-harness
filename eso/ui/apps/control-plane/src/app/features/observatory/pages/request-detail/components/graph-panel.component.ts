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
    template: `
        <section class="panel graph-panel" aria-label="Graphs and Topology Studio">
            <!-- CANVAS SELECTOR TOOLBAR -->
            <div class="canvas-switcher-bar">
                <div class="switcher-left">
                    <span class="switcher-label">Select Canvas:</span>
                    <button
                        type="button"
                        class="canvas-btn"
                        [class.active]="activeCanvas() === 'flow'"
                        (click)="switchCanvas('flow')"
                    >
                        <span class="btn-dot flow-dot"></span>
                        <span>Execution Flow (G6)</span>
                        <span class="canvas-badge">{{ flowNodeCount() }} nodes</span>
                    </button>
                    <button
                        type="button"
                        class="canvas-btn"
                        [class.active]="activeCanvas() === 'blueprint'"
                        (click)="switchCanvas('blueprint')"
                    >
                        <span class="btn-dot blueprint-dot"></span>
                        <span>Decision Blueprint (SVG)</span>
                        <span class="canvas-badge">§1–§4</span>
                    </button>
                    <button
                        type="button"
                        class="canvas-btn"
                        [class.active]="activeCanvas() === 'eso'"
                        (click)="switchCanvas('eso')"
                    >
                        <span class="btn-dot eso-dot"></span>
                        <span>ESO Topology (System)</span>
                        <span class="canvas-badge ok">ESO Active</span>
                    </button>
                </div>
                <div class="switcher-right">
                    <span class="switcher-hint">Pan: drag canvas · Zoom: scroll · Drag elements</span>
                </div>
            </div>

            <!-- CANVAS 1: EXECUTION FLOW (G6) -->
            @if (activeCanvas() === 'flow') {
                <div class="canvas-host-box flow-canvas-wrap">
                    <div class="canvas-header-strip">
                        <span class="strip-title">Execution Flow (G6) · AntV Interactive Graph</span>
                        <div class="strip-legend">
                            <span class="legend-chip"><i class="chip-dot prompt"></i>Prompt</span>
                            <span class="legend-chip"><i class="chip-dot rule"></i>Playbook / Rule</span>
                            <span class="legend-chip"><i class="chip-dot hub"></i>Stage Hub</span>
                            <span class="legend-chip"><i class="chip-dot tool"></i>Tool Execution</span>
                            <span class="legend-chip"><i class="chip-dot pass"></i>Verdict &amp; Ledger</span>
                        </div>
                    </div>

                    <div class="g6-canvas-wrapper">
                        <div #g6Container class="g6-graph-host"></div>
                    </div>

                    @if (selectedNode(); as sn) {
                        <div class="node-detail-drawer">
                            <div class="nd-item">
                                <span class="nd-label">Node:</span>
                                <strong>{{ sn.title }}</strong>
                            </div>
                            <div class="nd-item">
                                <span class="nd-label">Kind:</span>
                                <span class="role-chip">{{ sn.type }}</span>
                            </div>
                            <div class="nd-item">
                                <span class="nd-label">Telemetry:</span>
                                <code>{{ sn.meta }}</code>
                            </div>
                        </div>
                    }
                </div>
            }

            <!-- CANVAS 2: DECISION BLUEPRINT (SVG 4 PLANES) -->
            @if (activeCanvas() === 'blueprint') {
                <div class="canvas-host-box blueprint-canvas-wrap">
                    <div class="canvas-header-strip">
                        <span class="strip-title">Decision Blueprint · 4 Planes Architecture (SoT V2-HIGH-LEVEL-DESIGN)</span>
                        <div class="strip-legend">
                            <span class="legend-chip"><i class="chip-dot" style="background:#64748b"></i>Gray = Baseline Architecture</span>
                            <span class="legend-chip"><i class="chip-dot" style="background:#34d399"></i>Green = Active Adjudication Path</span>
                        </div>
                    </div>

                    <div class="svg-viewport">
                        <svg class="blueprint-svg" viewBox="0 0 1020 440" preserveAspectRatio="xMidYMid meet">
                            <!-- §1 AGENT IAM & HOST PLACEMENT (IAM PLANE) -->
                            <g class="band-group">
                                <rect x="10" y="10" width="1000" height="90" rx="8" class="band-bg" />
                                <text x="24" y="32" class="band-label">§1 AGENT IAM &amp; HOST PLACEMENT (IAM PLANE)</text>
                                <g transform="translate(30, 42)">
                                    <rect width="180" height="44" rx="6" class="bp-box active" />
                                    <text x="90" y="22" class="bp-box-text active" text-anchor="middle">User Request</text>
                                    <text x="90" y="36" class="bp-box-sub" text-anchor="middle">{{ promptWorker() }}</text>
                                </g>
                                <path d="M 210 64 L 260 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(260, 42)">
                                    <rect width="200" height="44" rx="6" class="bp-box active" />
                                    <text x="100" y="22" class="bp-box-text active" text-anchor="middle">Preflight &amp; Law Gate</text>
                                    <text x="100" y="36" class="bp-box-sub" text-anchor="middle">core.law-gate · AGENTS.md</text>
                                </g>
                                <path d="M 460 64 L 510 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(510, 42)">
                                    <rect width="210" height="44" rx="6" class="bp-box active" />
                                    <text x="105" y="22" class="bp-box-text active" text-anchor="middle">Actor Profile &amp; Scope</text>
                                    <text x="105" y="36" class="bp-box-sub" text-anchor="middle">role · bar · allowed_files</text>
                                </g>
                                <path d="M 720 64 L 770 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(770, 42)">
                                    <rect width="210" height="44" rx="6" class="bp-box active" />
                                    <text x="105" y="22" class="bp-box-text active" text-anchor="middle">Host Placement</text>
                                    <text x="105" y="36" class="bp-box-sub" text-anchor="middle">Cursor · AGY · DSH · Claude</text>
                                </g>
                            </g>

                            <!-- §2 THREE WORLDS & CONTEXT RETRIEVAL (KNOWLEDGE PLANE) -->
                            <g class="band-group" transform="translate(0, 110)">
                                <rect x="10" y="10" width="1000" height="90" rx="8" class="band-bg" />
                                <text x="24" y="32" class="band-label">§2 THREE WORLDS &amp; CONTEXT RETRIEVAL (KNOWLEDGE PLANE)</text>
                                <g transform="translate(30, 42)">
                                    <rect width="220" height="44" rx="6" class="bp-box active" />
                                    <text x="110" y="22" class="bp-box-text active" text-anchor="middle">World 1: Architecture</text>
                                    <text x="110" y="36" class="bp-box-sub" text-anchor="middle">codegraph · call trees · AST</text>
                                </g>
                                <path d="M 250 64 L 290 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(290, 42)">
                                    <rect width="200" height="44" rx="6" class="bp-box active" />
                                    <text x="100" y="22" class="bp-box-text active" text-anchor="middle">World 2: Knowledge</text>
                                    <text x="100" y="36" class="bp-box-sub" text-anchor="middle">docgraph · docs · rules · skills</text>
                                </g>
                                <path d="M 490 64 L 530 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(530, 42)">
                                    <rect width="210" height="44" rx="6" class="bp-box active" />
                                    <text x="105" y="22" class="bp-box-text active" text-anchor="middle">World 3: Work &amp; History</text>
                                    <text x="105" y="36" class="bp-box-sub" text-anchor="middle">agentmemory · sessions · ticket</text>
                                </g>
                                <path d="M 740 64 L 780 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(780, 42)">
                                    <rect width="200" height="44" rx="6" class="bp-box active" />
                                    <text x="100" y="22" class="bp-box-text active" text-anchor="middle">Gap &amp; Existence Claim</text>
                                    <text x="100" y="36" class="bp-box-sub" text-anchor="middle">{{ existenceStatus() }}</text>
                                </g>
                            </g>

                            <!-- §3 TURN ADJUDICATION & VERDICT (DECISION PLANE) -->
                            <g class="band-group" transform="translate(0, 220)">
                                <rect x="10" y="10" width="1000" height="90" rx="8" class="band-bg" />
                                <text x="24" y="32" class="band-label">§3 TURN ADJUDICATION &amp; VERDICT (DECISION PLANE)</text>
                                <g transform="translate(30, 42)">
                                    <rect width="220" height="44" rx="6" class="bp-box active" />
                                    <text x="110" y="22" class="bp-box-text active" text-anchor="middle">Evidence Basis</text>
                                    <text x="110" y="36" class="bp-box-sub" text-anchor="middle">basis: {{ evidenceBasis() }}</text>
                                </g>
                                <path d="M 250 64 L 320 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(320, 42)">
                                    <rect width="200" height="44" rx="6" class="bp-box active" />
                                    <text x="100" y="22" class="bp-box-text active" text-anchor="middle">5-Level Judgement</text>
                                    <text x="100" y="36" class="bp-box-sub" text-anchor="middle">level: {{ verdictLevel() }}</text>
                                </g>
                                <path d="M 520 64 L 590 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(590, 42)">
                                    <rect width="190" height="44" rx="6" class="bp-box active" />
                                    <text x="95" y="22" class="bp-box-text active" text-anchor="middle">Turn Verdict Resolver</text>
                                    <text x="95" y="36" class="bp-box-sub" text-anchor="middle">Score: {{ verdictScore() }}/100</text>
                                </g>
                                <path d="M 780 64 L 830 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(830, 42)">
                                    <rect width="150" height="44" rx="6" class="bp-box active" />
                                    <text x="75" y="22" class="bp-box-text active" text-anchor="middle">Enforcement Mode</text>
                                    <text x="75" y="36" class="bp-box-sub" text-anchor="middle">mode = {{ enforcementMode() }}</text>
                                </g>
                            </g>

                            <!-- §4 EVIDENCE LEDGER & LEARNING LOOP (EVIDENCE PLANE) -->
                            <g class="band-group" transform="translate(0, 330)">
                                <rect x="10" y="10" width="1000" height="90" rx="8" class="band-bg" />
                                <text x="24" y="32" class="band-label">§4 EVIDENCE LEDGER &amp; LEARNING LOOP (EVIDENCE PLANE)</text>
                                <g transform="translate(30, 42)">
                                    <rect width="210" height="44" rx="6" class="bp-box active" />
                                    <text x="105" y="22" class="bp-box-text active" text-anchor="middle">Write Gate Guard</text>
                                    <text x="105" y="36" class="bp-box-sub" text-anchor="middle">{{ writeGateStatus() }}</text>
                                </g>
                                <path d="M 240 64 L 300 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(300, 42)">
                                    <rect width="200" height="44" rx="6" class="bp-box active" />
                                    <text x="100" y="22" class="bp-box-text active" text-anchor="middle">Event Store (Append-Only)</text>
                                    <text x="100" y="36" class="bp-box-sub" text-anchor="middle">{{ eventCount() }} events (ctx DB)</text>
                                </g>
                                <path d="M 500 64 L 560 64" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />
                                <g transform="translate(560, 42)">
                                    <rect width="200" height="44" rx="6" class="bp-box active" />
                                    <text x="100" y="22" class="bp-box-text active" text-anchor="middle">HMAC Receipt Seal</text>
                                    <text x="100" y="36" class="bp-box-sub" text-anchor="middle">{{ receiptStatus() }}</text>
                                </g>
                                <path d="M 760 64 L 820 64" stroke="#64748b" stroke-width="1.5" marker-end="url(#arrow)" />
                                <g transform="translate(820, 42)">
                                    <rect width="160" height="44" rx="6" class="bp-box" />
                                    <text x="80" y="22" class="bp-box-text" text-anchor="middle">P5 Learning Loop</text>
                                    <text x="80" y="36" class="bp-box-sub" text-anchor="middle">{{ learningStatus() }}</text>
                                </g>
                            </g>
                        </svg>
                    </div>
                </div>
            }

            <!-- CANVAS 3: ESO SYSTEM TOPOLOGY -->
            @if (activeCanvas() === 'eso') {
                <div class="canvas-host-box eso-canvas-wrap">
                    <div class="canvas-header-strip">
                        <span class="strip-title">ESO System Topology (§V1 Host &amp; Gateway · §V2 Knowledge &amp; Graph · §V3 Evidence &amp; Ledger)</span>
                        <div class="strip-legend">
                            <span class="legend-chip"><i class="chip-dot ok"></i>Active Subsystems</span>
                        </div>
                    </div>

                    <div class="svg-viewport">
                        <svg class="eso-svg" viewBox="0 0 1020 340" preserveAspectRatio="xMidYMid meet">
                            <!-- Three vertical columns: Host & Gateway -> Knowledge & Graph -> Evidence & Ledger -->
                            <g transform="translate(20, 20)">
                                <rect width="300" height="300" rx="10" class="eso-plane-box" />
                                <text x="150" y="36" class="eso-plane-title" text-anchor="middle">§V1 HOST &amp; GOVERNANCE GATEWAY</text>
                                <g transform="translate(30, 60)">
                                    <rect width="240" height="48" rx="6" class="eso-node active" />
                                    <text x="120" y="24" class="eso-node-text" text-anchor="middle">Host Connectors &amp; Placement</text>
                                    <text x="120" y="38" class="eso-node-sub" text-anchor="middle">Cursor · Antigravity · DSH · Claude</text>
                                </g>
                                <g transform="translate(30, 130)">
                                    <rect width="240" height="48" rx="6" class="eso-node active" />
                                    <text x="120" y="24" class="eso-node-text" text-anchor="middle">Agent IAM &amp; Scope Guard</text>
                                    <text x="120" y="38" class="eso-node-sub" text-anchor="middle">{{ writeGateStatus() }}</text>
                                </g>
                                <g transform="translate(30, 200)">
                                    <rect width="240" height="48" rx="6" class="eso-node active" />
                                    <text x="120" y="24" class="eso-node-text" text-anchor="middle">Request Orchestrator API</text>
                                    <text x="120" y="38" class="eso-node-sub" text-anchor="middle">Ingest &amp; Observatory (eso/cp)</text>
                                </g>
                            </g>

                            <!-- Arrows Host -> Knowledge -->
                            <path d="M 320 170 L 360 170" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />

                            <g transform="translate(360, 20)">
                                <rect width="300" height="300" rx="10" class="eso-plane-box" />
                                <text x="150" y="36" class="eso-plane-title" text-anchor="middle">§V2 KNOWLEDGE &amp; REASONING GRAPH</text>
                                <g transform="translate(30, 60)">
                                    <rect width="240" height="48" rx="6" class="eso-node active" />
                                    <text x="120" y="24" class="eso-node-text" text-anchor="middle">Three Worlds Store</text>
                                    <text x="120" y="38" class="eso-node-sub" text-anchor="middle">Architecture · Knowledge · Work</text>
                                </g>
                                <g transform="translate(30, 130)">
                                    <rect width="240" height="48" rx="6" class="eso-node active" />
                                    <text x="120" y="24" class="eso-node-text" text-anchor="middle">AST &amp; Graph Extractors</text>
                                    <text x="120" y="38" class="eso-node-sub" text-anchor="middle">codegraph · docgraph indexer</text>
                                </g>
                                <g transform="translate(30, 200)">
                                    <rect width="240" height="48" rx="6" class="eso-node active" />
                                    <text x="120" y="24" class="eso-node-text" text-anchor="middle">Judgement &amp; Adjudication</text>
                                    <text x="120" y="38" class="eso-node-sub" text-anchor="middle">Verdict: {{ verdictLevel() }} ({{ verdictScore() }}/100)</text>
                                </g>
                            </g>

                            <!-- Arrows Knowledge -> Evidence Plane -->
                            <path d="M 660 170 L 700 170" stroke="#34d399" stroke-width="2" marker-end="url(#arrow-active)" />

                            <g transform="translate(700, 20)">
                                <rect width="300" height="300" rx="10" class="eso-plane-box" />
                                <text x="150" y="36" class="eso-plane-title" text-anchor="middle">§V3 EVIDENCE &amp; LEDGER PLANE</text>
                                <g transform="translate(30, 60)">
                                    <rect width="240" height="48" rx="6" class="eso-node active" />
                                    <text x="120" y="24" class="eso-node-text" text-anchor="middle">Append-Only Event Store</text>
                                    <text x="120" y="38" class="eso-node-sub" text-anchor="middle">Postgres ctx DB ({{ eventCount() }} events)</text>
                                </g>
                                <g transform="translate(30, 130)">
                                    <rect width="240" height="48" rx="6" class="eso-node active" />
                                    <text x="120" y="24" class="eso-node-text" text-anchor="middle">HMAC Receipt Sealer</text>
                                    <text x="120" y="38" class="eso-node-sub" text-anchor="middle">{{ receiptStatus() }}</text>
                                </g>
                                <g transform="translate(30, 200)">
                                    <rect width="240" height="48" rx="6" class="eso-node active" />
                                    <text x="120" y="24" class="eso-node-text" text-anchor="middle">Learning &amp; Skill Promotion</text>
                                    <text x="120" y="38" class="eso-node-sub" text-anchor="middle">P5 Loop · {{ learningStatus() }}</text>
                                </g>
                            </g>
                        </svg>
                    </div>
                </div>
            }

            <!-- LEGACY FLOW-CHAIN (COMPATIBILITY) -->
            <header class="panel-head"><div><p class="eyebrow">Trace flow</p><h2>Worker handoff</h2></div><span class="muted">{{ eventCount() }} events</span></header>
            <div class="flow-chain">
                <div class="flow-node prompt"><strong>Prompt</strong><small>{{ workerId() || '—' }}</small></div>
                @for (stage of detail().pipeline; track stage.workerId) {
                    <span class="flow-arrow">→</span>
                    <div class="flow-node" [class.ok]="stage.status === 'PASS'" [class.bad]="stage.status === 'FAIL' || stage.status === 'BLOCKED'"><strong>{{ stage.label }}</strong><small>{{ stage.status }}</small></div>
                }
            </div>

            <!-- RUNTIME COMPARE (CONFIGURED VS OBSERVED) -->
            <div class="runtime-compare">
                <section class="runtime-column" aria-label="Configured pipeline">
                    <header class="runtime-column-head"><h3>Configured</h3><small>{{ configuredGraph().length }} step(s)</small></header>
                    @for (step of configuredGraph(); track step.workerId; let index = $index) {
                        <div class="runtime-row">
                            <span class="runtime-no">{{ index + 1 }}</span>
                            <span class="runtime-name"><strong>{{ step.label }}</strong><small><span class="role-chip">{{ workerRole(step.workerId) }}</span> · <code>{{ step.workerId }}</code></small></span>
                            <span class="badge" [class.ok]="step.status === 'PASS'" [class.warn]="step.status === 'FAIL' || step.status === 'BLOCKED'" [class.muted]="!step.status">{{ step.status || '—' }}</span>
                        </div>
                    } @empty {
                        <p class="hint">No configured pipeline steps (host did not return a pipeline).</p>
                    }
                </section>
                <section class="runtime-column" aria-label="Observed worker path">
                    <header class="runtime-column-head"><h3>Observed</h3><small>{{ observedGraph().length }} worker(s)</small></header>
                    @for (worker of observedGraph(); track worker.workerId; let index = $index) {
                        <div class="runtime-row">
                            <span class="runtime-no">{{ index + 1 }}</span>
                            <span class="runtime-name"><strong>{{ worker.label }}</strong><small><span class="role-chip">{{ workerRole(worker.workerId) }}</span> · {{ worker.event }} · {{ formatAt(worker.at) }}</small></span>
                            <span class="badge" [class.ok]="worker.outcome === 'PASS'" [class.warn]="worker.outcome === 'FAIL' || worker.outcome === 'BLOCKED'" [class.muted]="!worker.outcome || worker.outcome === '—'">{{ worker.outcome }}</span>
                        </div>
                    } @empty {
                        <p class="hint">No observed worker path (host did not report worker events)</p>
                    }
                </section>
            </div>

            <!-- DIVERGENCE ANALYSIS -->
            <div class="runtime-divergence" [attr.data-kind]="divergence().kind" aria-label="Configured vs observed divergence">
                <div class="divergence-head">
                    <span class="eyebrow">Divergence</span>
                    @switch (divergence().kind) {
                        @case ('matches') { <span class="badge ok">matches</span> }
                        @case ('missing') { <span class="badge warn">missing</span> }
                        @case ('extra') { <span class="badge bad">extra</span> }
                        @case ('reordered') { <span class="badge info">reordered</span> }
                        @default { <span class="badge muted">no data</span> }
                    }
                    <small class="hint">{{ divergence().configuredCount }} configured · {{ divergence().observedCount }} observed</small>
                </div>
                <div class="divergence-tone-cards">
                    <div class="tone-card" [class.active-tone]="divergence().kind === 'matches'"><span class="tone-dot ok"></span><span class="tone-label">Matches</span><strong class="font-mono">{{ divergence().kind === 'matches' ? 'YES' : '—' }}</strong></div>
                    <div class="tone-card" [class.active-tone]="divergence().missing.length > 0"><span class="tone-dot warn"></span><span class="tone-label">Missing</span><strong class="font-mono">{{ divergence().missing.length }}</strong></div>
                    <div class="tone-card" [class.active-tone]="divergence().extra.length > 0"><span class="tone-dot bad"></span><span class="tone-label">Extra</span><strong class="font-mono">{{ divergence().extra.length }}</strong></div>
                    <div class="tone-card" [class.active-tone]="divergence().kind === 'reordered'"><span class="tone-dot info"></span><span class="tone-label">Reordered</span><strong class="font-mono">{{ divergence().kind === 'reordered' ? 'YES' : '—' }}</strong></div>
                </div>
                @if (divergence().kind === 'matches') {
                    <p class="divergence-line">matches — configured order equals observed order.</p>
                } @else if (divergence().kind === 'empty') {
                    <p class="divergence-line">No configured or observed worker path to compare.</p>
                } @else {
                    @if (divergence().missing.length) {
                        <p class="divergence-line missing"><span class="divergence-key">missing</span> configured but never observed: {{ divergence().missing.join(', ') }}</p>
                    }
                    @if (divergence().extra.length) {
                        <p class="divergence-line extra"><span class="divergence-key">extra</span> observed but not configured: {{ divergence().extra.join(', ') }}</p>
                    }
                    @if (divergence().kind === 'reordered') {
                        <p class="divergence-line">Same workers, different order.</p>
                    }
                }
            </div>
        </section>
    `,
    styles: [`
        :host { display: block; --brand: #5aa9ff; --muted: #8b97ab; --dim: #64748b; --line: #253047; --line-soft: #1e2a3e; --surface: #131722; --surface-2: #0d1118; --surface-3: #0f1a2b; --ink: #e2e8f0; --warn-ink: #e0b341; --ok-ink: #4ec97a; --danger-ink: #ff6b6b; --fs-title: .875rem; --fs-body: .8125rem; --fs-secondary: var(--text-xs); --fs-badge: .6875rem; --lh: 1.35; }
        h2, h3, p { margin: 0; }
        h2 { font-size: var(--fs-title); font-weight: 650; color: #f1f5f9; }
        h3 { font-size: var(--fs-secondary); font-weight: 600; }
        .eyebrow { color: var(--dim); font-size: var(--fs-badge); font-weight: 600; letter-spacing: .08em; text-transform: uppercase; }
        .hint, .muted { color: var(--muted); font-size: var(--fs-secondary); }
        .panel { display: grid; align-content: start; gap: var(--space-3); padding: var(--space-3) var(--space-4); border: 1px solid var(--line); border-left: 3px solid var(--brand); border-radius: var(--radius-md); background: var(--surface); min-width: 0; box-shadow: 0 1px 2px rgba(0,0,0,.35); color: var(--ink); font-size: var(--fs-body); line-height: var(--lh); }

        /* CANVAS SWITCHER TOOLBAR */
        .canvas-switcher-bar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid var(--line-soft); border-radius: var(--radius-sm); background: var(--surface-2); }
        .switcher-left { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
        .switcher-label { color: var(--muted); font-size: var(--fs-badge); font-weight: 600; text-transform: uppercase; letter-spacing: .05em; }
        .canvas-btn { display: inline-flex; align-items: center; gap: var(--space-2); padding: 0.25rem 0.625rem; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-3); color: var(--muted); font: inherit; font-size: var(--fs-badge); font-weight: 600; cursor: pointer; transition: all 0.15s ease; }
        .canvas-btn:hover { border-color: var(--brand); color: #f8fafc; }
        .canvas-btn.active { border-color: var(--brand); background: rgba(90, 169, 255, 0.12); color: #7dd3fc; }
        .btn-dot { width: 0.4375rem; height: 0.4375rem; border-radius: 50%; }
        .btn-dot.flow-dot { background: #38bdf8; }
        .btn-dot.blueprint-dot { background: #c084fc; }
        .btn-dot.eso-dot { background: #34d399; }
        .canvas-badge { padding: 0.0625rem 0.375rem; border-radius: 999px; background: rgba(255,255,255,0.06); color: var(--dim); font-size: 0.6875rem; font-variant-numeric: tabular-nums; }
        .canvas-badge.ok { background: rgba(52, 211, 153, 0.15); color: #34d399; font-weight: 700; }
        .switcher-right { color: var(--dim); font-size: var(--fs-badge); }

        /* CANVAS HOST CONTAINER */
        .canvas-host-box { display: flex; flex-direction: column; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius-md); background: var(--surface-2); min-height: 20rem; margin-bottom: var(--space-3); }
        .canvas-header-strip { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--space-2); padding-bottom: var(--space-2); border-bottom: 1px solid var(--line-soft); }
        .strip-title { color: #f1f5f9; font-size: var(--fs-secondary); font-weight: 600; }
        .strip-legend { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); }
        .legend-chip { display: flex; align-items: center; gap: 0.25rem; font-size: var(--fs-badge); color: var(--muted); }
        .chip-dot { display: inline-block; width: 0.5rem; height: 0.5rem; border-radius: 50%; }
        .chip-dot.prompt { background: #38bdf8; }
        .chip-dot.rule { background: #a855f7; }
        .chip-dot.hub { background: #fbbf24; }
        .chip-dot.tool { background: #38bdf8; }
        .chip-dot.pass { background: #34d399; }

        /* G6 Canvas Host */
        .g6-canvas-wrapper { width: 100%; min-height: 28rem; background: #080b11; border: 1px solid var(--line-soft); border-radius: var(--radius-sm); position: relative; overflow: hidden; }
        .g6-graph-host { width: 100%; height: 28rem; }

        .svg-viewport { width: 100%; overflow-x: auto; overflow-y: hidden; background: #080b11; border: 1px solid var(--line-soft); border-radius: var(--radius-sm); padding: var(--space-2); }
        .flow-svg, .blueprint-svg, .eso-svg { width: 100%; height: auto; min-width: 45rem; display: block; }

        /* SVG Node Styling */
        .svg-node { cursor: pointer; transition: transform 0.1s ease; }
        .svg-node:hover rect { filter: brightness(1.2); }
        .svg-node.selected rect { stroke: #38bdf8; stroke-width: 2; }
        .node-rect { fill: #131722; stroke: #334155; stroke-width: 1; }
        .node-rect.prompt { fill: #0c4a6e; stroke: #38bdf8; }
        .node-rect.rule { fill: #3b0764; stroke: #c084fc; }
        .node-rect.hub { fill: #451a03; stroke: #fbbf24; }
        .node-rect.tool { fill: #0f172a; stroke: #38bdf8; }
        .node-rect.pass { fill: #064e3b; stroke: #34d399; }
        .node-title { fill: #f8fafc; font-size: 0.6875rem; font-weight: 650; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
        .node-sub { fill: #94a3b8; font-size: 0.6875rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }

        .node-detail-drawer { display: flex; align-items: center; gap: var(--space-4); padding: var(--space-2) var(--space-3); border: 1px solid var(--line-soft); border-radius: var(--radius-sm); background: var(--surface-3); font-size: var(--fs-badge); }
        .nd-item { display: flex; align-items: center; gap: 0.25rem; }
        .nd-label { color: var(--dim); }

        /* Blueprint SVG bands */
        .band-bg { fill: rgba(15, 23, 42, 0.6); stroke: #1e293b; stroke-width: 1; }
        .band-label { fill: #64748b; font-size: 0.6875rem; font-weight: 700; letter-spacing: 0.08em; font-family: ui-monospace, monospace; }
        .bp-box { fill: #0f172a; stroke: #334155; stroke-width: 1; }
        .bp-box.active { fill: rgba(6, 78, 59, 0.45); stroke: #34d399; stroke-width: 1.5; }
        .bp-box-text { fill: #94a3b8; font-size: 0.6875rem; font-weight: 600; font-family: ui-monospace, monospace; }
        .bp-box-text.active { fill: #f8fafc; font-weight: 700; }
        .bp-box-sub { fill: #64748b; font-size: 0.6875rem; font-family: ui-monospace, monospace; }

        /* ESO Topology SVG */
        .eso-plane-box { fill: rgba(15, 23, 42, 0.5); stroke: #253047; stroke-width: 1; }
        .eso-plane-title { fill: #38bdf8; font-size: 0.6875rem; font-weight: 700; letter-spacing: 0.06em; font-family: ui-monospace, monospace; }
        .eso-node { fill: #0f172a; stroke: #334155; stroke-width: 1; }
        .eso-node.active { fill: rgba(16, 185, 129, 0.1); stroke: #34d399; stroke-width: 1.5; }
        .eso-node-text { fill: #f1f5f9; font-size: 0.6875rem; font-weight: 600; font-family: ui-monospace, monospace; }
        .eso-node-sub { fill: #94a3b8; font-size: 0.6875rem; font-family: ui-monospace, monospace; }

        /* Flow Chain & Comparison (Tested Contract) */
        .panel-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-2); margin-top: var(--space-2); }
        .flow-chain { display: flex; align-items: center; gap: var(--space-2); padding-bottom: var(--space-1); overflow-x: auto; }
        .flow-node { display: grid; gap: var(--space-1); min-width: 5.625rem; padding: var(--space-2); border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); }
        .flow-node strong { font-size: var(--fs-secondary); }
        .flow-node small { color: var(--muted); font-size: var(--fs-badge); }
        .flow-node.ok { border-color: var(--ok-ink); }
        .flow-node.bad { border-color: var(--warn-ink); }
        .flow-node.prompt { border-color: var(--brand); }
        .flow-arrow { color: var(--muted); font-size: var(--fs-secondary); }
        .runtime-compare { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
        .runtime-column { display: grid; align-content: start; gap: var(--space-2); min-width: 0; padding: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius-md); background: var(--surface-2); box-shadow: 0 1px 2px rgba(0,0,0,.2); }
        .runtime-column-head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-2); padding-bottom: var(--space-2); border-bottom: 1px solid var(--line-soft); }
        .runtime-column-head h3 { margin: 0; font-size: var(--fs-secondary); }
        .runtime-column-head small { color: var(--muted); font-size: var(--fs-badge); }
        .runtime-row { display: grid; grid-template-columns: 1.5rem minmax(0, 1fr) auto; align-items: center; gap: var(--space-2); padding: var(--space-1) 0; border-bottom: 1px solid var(--line-soft); }
        .runtime-row:last-child { border-bottom: 0; }
        .runtime-no { width: 1.5rem; height: 1.5rem; display: inline-grid; place-items: center; border-radius: var(--radius-sm); background: var(--surface-3); border: 1px solid var(--line-soft); color: var(--muted); font-size: var(--fs-badge); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-numeric: tabular-nums; }
        .runtime-name { display: grid; gap: 0; min-width: 0; }
        .runtime-name strong { color: var(--ink); font-size: var(--fs-secondary); overflow-wrap: anywhere; }
        .runtime-name small { display: flex; align-items: center; gap: var(--space-1); flex-wrap: wrap; color: var(--muted); font-size: var(--fs-badge); overflow-wrap: anywhere; }
        .role-chip { display: inline-block; padding: 0 var(--space-1); border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-3); color: var(--brand); font-size: var(--fs-badge); }
        .badge { display: inline-flex; align-items: center; min-height: 1.25rem; padding: 0 var(--space-2); border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); color: #cbd5e1; font-size: var(--fs-badge); white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-variant-numeric: tabular-nums; }
        .badge.ok { color: #a7f3d0; border-color: rgba(78,201,122,.3); }
        .badge.warn { color: #fde68a; border-color: rgba(224,179,65,.45); }
        .badge.bad { color: #fecaca; border-color: rgba(255,107,107,.4); }
        .badge.muted { color: var(--muted); }
        .badge.info { color: #bae6fd; border-color: rgba(90,169,255,.4); }
        .runtime-divergence { display: grid; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--line); border-left: 3px solid var(--brand); border-radius: var(--radius-md); background: var(--surface-2); box-shadow: 0 1px 2px rgba(0,0,0,.2); }
        .runtime-divergence[data-kind='missing'] { border-left-color: var(--warn-ink); }
        .runtime-divergence[data-kind='extra'] { border-left-color: var(--danger-ink); }
        .runtime-divergence[data-kind='matches'] { border-left-color: var(--ok-ink); }
        .divergence-head { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
        .divergence-tone-cards { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-2); margin: var(--space-1) 0; }
        .tone-card { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-1) var(--space-2); border: 1px solid var(--line-soft); border-radius: var(--radius-sm); background: var(--surface-3); font-size: var(--fs-badge); }
        .tone-card.active-tone { border-color: var(--line); background: rgba(255,255,255,.04); }
        .tone-dot { width: .5rem; height: .5rem; border-radius: 62.44rem; }
        .tone-dot.ok { background: var(--ok-ink); }
        .tone-dot.warn { background: var(--warn-ink); }
        .tone-dot.bad { background: var(--danger-ink); }
        .tone-dot.info { background: var(--brand); }
        .tone-label { color: var(--muted); }
        .tone-card strong { margin-left: auto; color: var(--ink); font-variant-numeric: tabular-nums; }
        .divergence-line { color: #cbd5e1; font-size: var(--fs-secondary); overflow-wrap: anywhere; }
        .divergence-key { color: var(--warn-ink); font-weight: 700; }
        .divergence-line.extra .divergence-key { color: var(--danger-ink); }
        @media (max-width: 62.5rem) { .runtime-compare { grid-template-columns: 1fr; } .divergence-tone-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    `],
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
                padding: [24, 24, 24, 24],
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
