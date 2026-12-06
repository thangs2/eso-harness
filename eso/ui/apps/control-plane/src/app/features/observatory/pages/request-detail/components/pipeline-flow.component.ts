import { ChangeDetectionStrategy, Component, ViewChild, computed, input, output, signal } from '@angular/core';
import { StepGuideComponent } from './step-guide.component.js';
import { SectionHintComponent, type SectionHintItem } from '../../../../../shared/section-hint.component.js';
import type { PipelineStepView, SpecRefView, TabKey } from '../request-detail.models.js';

type FlowTone = 'ok' | 'decision' | 'recon' | 'warn' | 'muted';

interface NormativeSpecInfo {
    readonly normativeAnchor: string;
    readonly mandate: string;
    readonly auditContract: string;
    readonly requiredProofs: string;
}

const NORMATIVE_SPECS: Record<string, NormativeSpecInfo> = {
    'intake-law': {
        normativeAnchor: '16.master-standard.md · §LawGate · 28.eso-pipeline-v2.md',
        mandate: 'Prompt Intake & Pre-turn Law Consultation Gate. Validates prompt hash integrity and enforces AGENTS.md reading prior to tool/action execution.',
        auditContract: 'Zero tool/action execution permitted without verified pre-turn law consultation (AGENTS.md / core.law-gate.mdc).',
        requiredProofs: 'prompt.submitted · request.promptHash · verdict.ruleRefs[kind=law] · decision.recorded.evidence.refs[]',
    },
    'decision-jev': {
        normativeAnchor: '16.master-standard.md · §DecisionJEV · 28.eso-pipeline-v2.md',
        mandate: 'Dual-threshold decision engine adjudicating allow/deny/partial/unknown against consumer JEV confidence boundaries.',
        auditContract: 'JEV band must be strictly derived from consumer thresholds without inference; winner must be recorded with traceable basis.',
        requiredProofs: 'decision.recorded (verdict, winner, basis) · evidence.jev (mode, band, confidence, match)',
    },
    'evidence-recon': {
        normativeAnchor: '16.master-standard.md · §EvidenceRecon · 28.eso-pipeline-v2.md',
        mandate: 'Multi-source reconnaissance tracking adapter calls, loaded files, and observed retrieval tools.',
        auditContract: 'Honest capture of host retrieval telemetry with no false-muted state when files or tools were accessed.',
        requiredProofs: 'signals.recon · telemetry.files · observedTools · reconAdapters[]',
    },
    sufficiency: {
        normativeAnchor: '16.master-standard.md · §ProofGate',
        mandate: 'Turn proof-gap completeness adjudication. Arithmetically scores turn proof (score = max(0, 100 - 25 * gaps)).',
        auditContract: 'Score 100 requires zero proof gaps; missing proofs mandate explicit consequence recording.',
        requiredProofs: 'verdict.gaps[] · turn proof completeness · knowledge proof completeness',
    },
    slp: {
        normativeAnchor: '16.master-standard.md · §SLPOrchestration',
        mandate: 'Structured Lifecycle Pipeline role orchestration contract across scout, plan, build, verify, audit, and qc.',
        auditContract: 'Worker divergence (matches, missing, extra, reordered) must be explicitly flagged.',
        requiredProofs: 'detail.pipeline roles · worker observation events',
    },
    execution: {
        normativeAnchor: '16.master-standard.md · §ExecutionScope',
        mandate: 'Action execution auditing and write gate authorization with read-before-edit discipline.',
        auditContract: 'Zero disk mutations permitted without write gate authorization and diff reference.',
        requiredProofs: 'action.recorded (tool, files, diffRef) · scope decision',
    },
    seal: {
        normativeAnchor: '16.master-standard.md · §SealDistill',
        mandate: 'Cryptographic SHA-256 hash chaining of turn verdict, receipt payload sources fingerprinting, and durable memory distillation.',
        auditContract: 'Sealed receipts are immutable; hash chain verifies byte-level integrity.',
        requiredProofs: 'receipt hash chain · receipt sources[] SHA-256 · distill signal',
    },
    report: {
        normativeAnchor: '16.master-standard.md · §AuditReport',
        mandate: 'Comprehensive Q1-Q6 readiness audit answering verdict, norm reference, proof gaps, action record, receipt seal, and rule conformance.',
        auditContract: 'Unanswered audit questions represent governance coverage gaps.',
        requiredProofs: 'Q1-Q6 readiness booleans · audit evidence bindings',
    },
};

/**
 * End-to-end flow — one card per system stage, elevated with timeline rail,
 * active path highlighting, and normative spec visualization.
 */
@Component({
    selector: 'eso-pipeline-flow',
    standalone: true,
    imports: [SectionHintComponent, StepGuideComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './pipeline-flow.component.html',
    styleUrl: './pipeline-flow.component.scss',
})
export class PipelineFlowComponent {
    @ViewChild('stepGuide') private stepGuide?: StepGuideComponent;

    readonly hint: { summary: string; items: SectionHintItem[] } = {
        summary: 'One card per handoff. An empty step collapses to one row; MISSING is a missing proof, not a UI error.',
        items: [
            { label: 'STEP n', text: 'Pipeline order (1→8), the same order as the stepper above.' },
            { label: 'missing', text: 'No observation for this handoff in the trace. Expand it to see what evidence would be required.' },
            { label: 'OK / WARN', text: 'OK: evidence present. WARN: evidence present but a required field or proof is absent.' },
            { label: 'Open …', text: 'Opens the related tab (waterfall, verdict, rules, telemetry). It does not select the stepper step.' },
            { label: 'row', text: 'Click the row to toggle its evidence details; the sub-cards show what the host actually reported.' },
        ],
    };
    /** Normative page spec the backend reports for this turn; `null` when it did not. */
    readonly spec = input<SpecRefView | null>(null);
    /** Chip text from the reported spec; never a hardcoded doc/version. */
    readonly specChip = computed(() => {
        const ref = this.spec();
        if (!ref) return 'Normative spec not reported';
        const base = ref.doc.split('/').pop() ?? ref.doc;
        return `${base} · v${ref.version}`;
    });
    readonly steps = input<PipelineStepView[]>([]);
    readonly selectedStepId = input<string | null>(null);
    readonly expandedIds = input<ReadonlySet<string>>(new Set<string>());

    readonly stepToggled = output<PipelineStepView>();
    readonly openTab = output<TabKey>();

    readonly flowExpanded = signal(true);
    readonly viewMode = signal<'trace' | 'spec'>('trace');

    private readonly TONE_COLORS: Record<FlowTone, string> = {
        ok: '#34d399',
        decision: '#c084fc',
        recon: '#38bdf8',
        warn: '#fbbf24',
        muted: '#64748b',
    };

    /**
     * Colour law: the stage's own evidence decides, `status` only raises attention. A stage that
     * carries no proof is muted no matter what its presentation status says, so this card can never
     * read greener than the stepper and the coverage axis for the same stage.
     */
    tone(step: PipelineStepView): FlowTone {
        const warns = step.status === 'warn' || step.status === 'bad' || step.status === 'missing' || step.status === 'fail';
        if (step.empty) return warns ? 'warn' : 'muted';
        if (warns) return 'warn';
        if (step.id === 'decision-jev') return 'decision';
        if (step.status === 'info') return 'recon';
        if (step.status === 'ok') return 'ok';
        if (step.evidenced === true) return 'ok';
        return 'recon';
    }

    /** Sub-panel dots cycle emerald → sky → amber, or respect semantic label/value. */
    subTone(index: number, sub?: { label?: string; value?: string; detail?: string }): FlowTone {
        if (sub) {
            const lbl = (sub.label || '').toLowerCase();
            const val = (sub.value || '').toLowerCase();
            if (lbl.includes('law')) {
                return (val === 'not captured' || (sub.detail || '').includes('missing') || (sub.detail || '').includes('violation')) ? 'warn' : 'ok';
            }
            if (lbl.includes('band')) {
                if (val.includes('match') && !val.includes('mismatch')) return 'ok';
                if (val.includes('mismatch')) return 'warn';
                return 'muted';
            }
            if (lbl.includes('decision')) {
                return val === 'not captured' ? 'muted' : 'decision';
            }
            if (lbl.includes('jev')) {
                return val.includes('not reported') ? 'muted' : 'decision';
            }
            if (lbl.includes('files') || lbl.includes('loaded')) return 'recon';
            if (lbl.includes('recon tool') || lbl.includes('tools')) return 'recon';
            if (lbl.includes('adapter')) return 'decision';
            if (lbl.includes('actor') || lbl.includes('role')) return 'decision';
            if (lbl.includes('prompt') || lbl.includes('chars')) return 'recon';
            if (lbl.includes('score')) {
                if (val.startsWith('100')) return 'ok';
                if (val.startsWith('0')) return 'warn';
                return 'warn';
            }
            if (lbl.includes('disposition')) {
                if (val.toLowerCase().includes('sufficient') || val.toLowerCase().includes('eligible')) return 'ok';
                if (val.toLowerCase().includes('advisory') || val.toLowerCase().includes('degraded')) return 'warn';
                return 'warn';
            }
            if (lbl.includes('gap')) {
                return (val === 'none' || val === '0') ? 'ok' : 'warn';
            }
            if (lbl.includes('execution shape') || lbl.includes('shape')) {
                return 'decision';
            }
            if (lbl.includes('worker')) {
                if (val.startsWith('0')) return 'muted';
                return 'ok';
            }
            if (lbl.includes('write gate')) {
                if (val.toLowerCase().includes('authorized') || val.toLowerCase().includes('clean')) return 'ok';
                if (val.toLowerCase().includes('blocked')) return 'warn';
                return 'ok';
            }
            if (lbl.includes('action')) {
                if (val.toLowerCase().includes('0 mutation') || val.toLowerCase().includes('not captured')) return 'muted';
                return 'ok';
            }
            if (lbl.includes('receipt')) {
                return val.includes('not captured') ? 'muted' : 'ok';
            }
            if (lbl.includes('spec')) {
                return 'recon';
            }
            if (lbl.includes('source')) {
                return 'ok';
            }
            if (lbl.includes('distill')) {
                if (val.toLowerCase().includes('saved') && !val.toLowerCase().includes('not saved')) return 'ok';
                return 'muted';
            }
            if (lbl.includes('audit questions') || lbl.includes('audit')) {
                if (val.startsWith('6/6')) return 'ok';
                return 'warn';
            }
            if (lbl.includes('verdict · receipt')) {
                return 'ok';
            }
        }
        return (['ok', 'recon', 'warn'] as const)[index % 3];
    }

    reportPill(step: PipelineStepView): { label: string; tone: FlowTone; title: string } | null {
        if (step.id !== 'report') return null;
        const sub = (step.sub || '').toLowerCase();
        const auditCard = step.subcards.find((s) => (s.label || '').toLowerCase().includes('audit'))?.value;
        const auditDetail = step.subcards.find((s) => (s.label || '').toLowerCase().includes('audit'))?.detail || '';

        if (sub.includes('6/6') || (auditCard && auditCard.startsWith('6/6'))) {
            return { label: '6/6 Audit Clear · Ready', tone: 'ok', title: 'All six V3 audit questions fully answerable by third-party auditor' };
        }
        if (auditDetail.includes('missing')) {
            const missingPart = auditDetail.replace('missing ', '').toUpperCase();
            return { label: `${auditCard || '5/6'} Audit · Missing ${missingPart}`, tone: 'warn', title: `Audit readiness gap: ${auditDetail}` };
        }
        if (step.status === 'ok') {
            return { label: 'Audit Ready', tone: 'ok', title: 'Audit readiness verified' };
        }
        return { label: 'Audit Degraded', tone: 'warn', title: `Audit readiness: ${step.sub}` };
    }

    sealPill(step: PipelineStepView): { label: string; tone: FlowTone; title: string } | null {
        if (step.id !== 'seal') return null;
        const sub = (step.sub || '').toLowerCase();
        const receiptCard = step.subcards.find((s) => (s.label || '').toLowerCase() === 'receipt')?.value;
        const distillCard = step.subcards.find((s) => (s.label || '').toLowerCase() === 'distill')?.value;
        const sourcesCard = step.subcards.find((s) => (s.label || '').toLowerCase().includes('source'))?.value;

        if (distillCard && distillCard.toLowerCase().includes('saved') && !distillCard.toLowerCase().includes('not saved')) {
            return { label: 'Distilled & Sealed', tone: 'ok', title: `Durable memory distilled with cryptographic seal: ${distillCard}` };
        }
        if (sub.includes('chained') || (receiptCard && receiptCard.toLowerCase().includes('chained'))) {
            return { label: 'HMAC Sealed · Chained', tone: 'ok', title: 'Receipt hash linked to previous turn in immutable hash chain' };
        }
        if (receiptCard && !receiptCard.toLowerCase().includes('not captured')) {
            const prefix = receiptCard.split(' ')[0];
            return { label: `HMAC Sealed · ${prefix}`, tone: 'ok', title: 'Cryptographic receipt minted for turn integrity' };
        }
        if (sourcesCard) {
            return { label: 'Sources Fingerprinted', tone: 'ok', title: 'Source files verified and sealed in receipt payload' };
        }
        if (step.status === 'warn' || !step.evidenced) {
            return { label: 'Receipt Pending', tone: 'warn', title: 'No sealed cryptographic receipt issued for this trace' };
        }
        return { label: 'Seal Verified', tone: 'ok', title: 'Cryptographic seal verified' };
    }

    executionPill(step: PipelineStepView): { label: string; tone: FlowTone; title: string } | null {
        if (step.id !== 'execution') return null;
        const sub = (step.sub || '').toLowerCase();
        const actionsCard = step.subcards.find((s) => (s.label || '').toLowerCase().includes('action'))?.value;
        const gateCard = step.subcards.find((s) => (s.label || '').toLowerCase().includes('write gate'))?.value;

        if (gateCard && gateCard.toLowerCase().includes('blocked')) {
            return { label: 'Write Gate Blocked', tone: 'warn', title: 'Write gate rejected mutation outside allowed scope' };
        }
        if (gateCard && gateCard.toLowerCase().includes('authorized')) {
            return { label: 'Write Gate Authorized', tone: 'ok', title: 'Scope-guarded workspace writes authorized' };
        }
        if (actionsCard && !actionsCard.toLowerCase().includes('0 mutation') && !actionsCard.toLowerCase().includes('not captured')) {
            return { label: `${actionsCard} Executed`, tone: 'ok', title: `Actions executed: ${step.sub}` };
        }
        if (sub.includes('0 action') || (actionsCard && actionsCard.toLowerCase().includes('read-only'))) {
            return { label: 'Read-Only · Zero Mutations', tone: 'muted', title: 'Turn executed in read-only mode, no workspace files modified' };
        }
        if (step.evidenced) {
            return { label: 'Execution Evidenced', tone: 'ok', title: 'Workspace action or scope gate recorded' };
        }
        return { label: 'Scope Protected', tone: 'ok', title: 'Execution boundary monitored' };
    }

    slpPill(step: PipelineStepView): { label: string; tone: FlowTone; title: string } | null {
        if (step.id !== 'slp') return null;
        const sub = (step.sub || '').toLowerCase();
        const rolesCard = step.subcards.find((s) => (s.label || '').toLowerCase() === 'roles')?.value;
        const workersCard = step.subcards.find((s) => (s.label || '').toLowerCase() === 'workers')?.value;
        const shapeCard = step.subcards.find((s) => (s.label || '').toLowerCase().includes('shape'))?.value;

        if (sub.includes('swarm') || (shapeCard && shapeCard.toLowerCase().includes('swarm'))) {
            return { label: 'Swarm Mesh Active', tone: 'ok', title: 'Workers coordinated over shared blackboard swarm' };
        }
        if (workersCard && !workersCard.startsWith('0/')) {
            return { label: `${workersCard} Executed`, tone: 'ok', title: 'SLP lifecycle peer workers observed' };
        }
        if (rolesCard && rolesCard !== 'not captured') {
            const count = (rolesCard.match(/,/g) || []).length + 1;
            return { label: `${count}+ SLP Roles Defined`, tone: 'decision', title: `SLP role contract configured: ${rolesCard}` };
        }
        if (step.evidenced) {
            return { label: 'SLP Configured', tone: 'decision', title: 'Structured Lifecycle Pipeline configured' };
        }
        return { label: 'SLP Unexercised', tone: 'muted', title: 'No SLP roles or workers active' };
    }

    sufficiencyPill(step: PipelineStepView): { label: string; tone: FlowTone; title: string } | null {
        if (step.id !== 'sufficiency') return null;
        const scoreCard = step.subcards.find((s) => (s.label || '').toLowerCase().includes('score'))?.value;
        const gapsCard = step.subcards.find((s) => (s.label || '').toLowerCase().includes('gap'))?.value;
        const dispositionCard = step.subcards.find((s) => (s.label || '').toLowerCase().includes('disposition'))?.value;

        if (gapsCard === 'none' || gapsCard === '0' || (scoreCard && scoreCard.startsWith('100'))) {
            return { label: 'Sufficient · Gate Pass', tone: 'ok', title: 'Turn proof score is 100 with zero evidence gaps' };
        }
        if (dispositionCard && dispositionCard.toLowerCase().includes('advisory')) {
            const gapSummary = gapsCard && gapsCard !== 'none' ? gapsCard : 'Gaps Flagged';
            return { label: `Advisory · ${gapSummary}`, tone: 'warn', title: `Turn proof evaluated with gaps: ${step.sub}` };
        }
        if (step.status === 'warn' || step.status === 'bad') {
            const gapSummary = gapsCard && gapsCard !== 'none' ? gapsCard : 'Gaps Present';
            return { label: `Degraded · ${gapSummary}`, tone: 'warn', title: `Proof gaps detected: ${step.sub}` };
        }
        return { label: 'Turn Proof Evaluated', tone: 'ok', title: 'Turn proof gate evaluated' };
    }

    reconPill(step: PipelineStepView): { label: string; tone: FlowTone; title: string } | null {
        if (step.id !== 'evidence-recon') return null;
        const sub = (step.sub || '').toLowerCase();
        const filesCard = step.subcards.find((s) => (s.label || '').toLowerCase().includes('files'))?.value;
        const adaptersCard = step.subcards.find((s) => (s.label || '').toLowerCase().includes('adapter'))?.value;

        if (step.status === 'ok' || step.evidenced) {
            if (filesCard && filesCard !== 'not captured') {
                return { label: `${filesCard} Loaded`, tone: 'ok', title: 'Observed retrieval files captured from host telemetry' };
            }
            if (sub.includes('adapter')) {
                return { label: 'Recon Observed', tone: 'ok', title: 'Recon adapters actively executed and recorded' };
            }
            return { label: 'Recon Verified', tone: 'ok', title: 'Recon evidence verified' };
        }
        if (adaptersCard && adaptersCard !== 'not captured') {
            return { label: `${adaptersCard}`, tone: 'recon', title: 'Configured recon integrations' };
        }
        return { label: 'Recon Unexercised', tone: 'muted', title: 'No retrieval operations or signals captured' };
    }

    decisionJevPill(step: PipelineStepView): { label: string; tone: FlowTone; title: string } | null {
        if (step.id !== 'decision-jev') return null;
        const bandCheck = step.subcards.find((s) => (s.label || '').toLowerCase().includes('band'))?.value?.toLowerCase();
        const winnerCard = step.subcards.find((s) => (s.label || '').toLowerCase() === 'decision')?.value;

        if (bandCheck === 'match') {
            return { label: 'JEV Band Match', tone: 'ok', title: 'Adjudicated decision strictly matches consumer JEV confidence band' };
        }
        if (bandCheck === 'mismatch') {
            return { label: 'JEV Band Mismatch', tone: 'warn', title: 'Observed confidence diverged from expected consumer JEV band' };
        }
        if (winnerCard && winnerCard !== 'not captured') {
            return { label: `Winner: ${winnerCard}`, tone: 'decision', title: `Decision resolved by ${winnerCard}` };
        }
        if (step.evidenced) {
            return { label: 'Decision Recorded', tone: 'decision', title: 'Decision evidence recorded' };
        }
        return { label: 'JEV Unreported', tone: 'muted', title: 'No JEV evidence captured in decision telemetry' };
    }

    lawGatePill(step: PipelineStepView): { label: string; tone: FlowTone; title: string } | null {
        if (step.id !== 'intake-law') return null;
        const sub = step.sub.toLowerCase();
        if (step.status === 'ok' || sub.includes('law ref')) {
            return { label: 'AGENTS.md Verified', tone: 'ok', title: 'Authoritative law referenced and verified' };
        }
        if (sub.includes('law missing') || step.status === 'warn') {
            return { label: 'Law Missing', tone: 'warn', title: 'Action recorded without prior law consultation' };
        }
        if (sub.includes('law loaded')) {
            return { label: 'Law Loaded', tone: 'recon', title: 'Law file read, no decision claim attached' };
        }
        if (sub.includes('not exercised')) {
            return { label: 'Text-Only · Law Unexercised', tone: 'muted', title: 'Text-only turn, PreToolUse gate not required' };
        }
        return null;
    }

    private readonly STAGE_GRADIENTS: string[] = [
        'linear-gradient(180deg, rgba(16, 185, 129, 0.7) 0%, rgba(168, 85, 247, 0.5) 100%)', // 1 -> 2 (emerald -> purple)
        'linear-gradient(180deg, rgba(168, 85, 247, 0.5) 0%, rgba(14, 165, 233, 0.5) 100%)',  // 2 -> 3 (purple -> sky)
        'linear-gradient(180deg, rgba(14, 165, 233, 0.5) 0%, rgba(245, 158, 11, 0.5) 100%)',  // 3 -> 4 (sky -> amber)
        'linear-gradient(180deg, rgba(245, 158, 11, 0.5) 0%, rgba(99, 102, 241, 0.5) 100%)',  // 4 -> 5 (amber -> indigo)
        'linear-gradient(180deg, rgba(99, 102, 241, 0.5) 0%, rgba(20, 184, 166, 0.5) 100%)',  // 5 -> 6 (indigo -> teal)
        'linear-gradient(180deg, rgba(20, 184, 166, 0.5) 0%, rgba(20, 184, 166, 0.5) 100%)',  // 6 -> 7 (teal -> teal)
        'linear-gradient(180deg, rgba(20, 184, 166, 0.5) 0%, rgba(16, 185, 129, 0.5) 100%)',  // 7 -> 8 (teal -> emerald)
    ];

    connectorGradient(index: number): string {
        return this.STAGE_GRADIENTS[index] ?? 'var(--line)';
    }

    normativeSpec(stepId: string): NormativeSpecInfo {
        return NORMATIVE_SPECS[stepId] ?? {
            normativeAnchor: '16.master-standard.md · §Pipeline',
            mandate: 'Normative pipeline execution stage.',
            auditContract: 'Audit proof evidence must be recorded by the host.',
            requiredProofs: 'Stage observation events',
        };
    }

    stageSubtitle(stepId: string): string {
        switch (stepId) {
            case 'intake-law': return '(Cognitive Preflight · Fingerprint & Law Gate)';
            case 'decision-jev': return '(Decision Facade · L0 vs JEV Machine Band)';
            case 'evidence-recon': return '(Reconnaissance via Adapters · Delta Scoped)';
            case 'sufficiency': return '(Turn Proof Evaluation · HMAC Evidence Gate)';
            case 'slp': return '(SLP Orchestration · Peer Work Slicing & Roles)';
            case 'execution': return '(Safe Scope Execution · Range-Read & Write Gate)';
            case 'seal': return '(Cryptographic Integrity · HMAC SHA-256 Chain)';
            case 'report': return '(Normative Readiness Audit · 5-Axis Telemetry)';
            default: return '';
        }
    }

    subRefChip(stepId: string, label: string): string {
        const lbl = (label || '').toLowerCase();
        if (lbl.includes('prompt')) return 'prompt.hash';
        if (lbl.includes('actor')) return 'worker.role';
        if (lbl.includes('law')) return 'core.law-gate';
        if (lbl.includes('decision')) return 'decision.recorded';
        if (lbl.includes('jev')) return 'evidence.jev';
        if (lbl.includes('band')) return 'confidence.band';
        if (lbl.includes('files')) return 'telemetry.files';
        if (lbl.includes('recon tool') || lbl.includes('tools')) return 'observedTools';
        if (lbl.includes('adapter')) return 'reconAdapters[]';
        if (lbl.includes('level')) return 'verdict.level';
        if (lbl.includes('score')) return 'verdict.score';
        if (lbl.includes('gap')) return 'verdict.gaps[]';
        if (lbl.includes('disposition')) return 'gate.disposition';
        if (lbl.includes('shape')) return 'pipeline.shape';
        if (lbl.includes('role')) return 'pipeline.roles';
        if (lbl.includes('worker')) return 'worker.completed';
        if (lbl.includes('action')) return 'action.recorded';
        if (lbl.includes('write gate')) return 'scope_decision';
        if (lbl.includes('receipt')) return 'receipt.sha256';
        if (lbl.includes('spec')) return 'specRef v3.0';
        if (lbl.includes('source')) return 'sources[].sha256';
        if (lbl.includes('distill')) return 'signals.distill';
        if (lbl.includes('audit')) return 'Q1–Q6 audit';
        return 'telemetry';
    }

    isMonospaceVal(val?: string): boolean {
        if (!val) return false;
        return /^sha256:|[0-9a-f]{8,}|^\/[a-zA-Z0-9_\-./]+/.test(val) || /^[0-9]+(\.[0-9]+)?$/.test(val) || val.includes('/') || val.includes('_');
    }

    isMonospace(val: string): boolean {
        return /^sha256:|[0-9a-f]{8,}|^\/[a-zA-Z0-9_\-./]+/.test(val);
    }

    isStepOpen(step: PipelineStepView): boolean {
        return this.expandedIds().has(step.id);
    }

    toggleStep(step: PipelineStepView): void {
        this.stepToggled.emit(step);
    }

    openRelatedTab(step: PipelineStepView): void {
        this.openTab.emit(step.tab);
    }
}
