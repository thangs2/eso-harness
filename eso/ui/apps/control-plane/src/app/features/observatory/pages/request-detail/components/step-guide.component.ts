import { ChangeDetectionStrategy, Component, ElementRef, ViewChild, signal } from '@angular/core';
import type { PipelineStepView } from '../request-detail.models.js';

interface StepGuide {
    question: string;
    reads: string[];
    states: { label: string; text: string }[];
    limits: string[];
    change: string;
}

/** Per-step meaning. The card only has room for three values; this dialog explains the model. */
const GUIDES: Record<string, StepGuide> = {
    'intake-law': {
        question: 'Did the host consult the law before it acted?',
        reads: [
            'decision.recorded.evidence.refs[] — the host decision itself cites a law file (strong).',
            'law.loaded — the Stop hook saw a real read_file/view_file/cat of AGENTS.md or CLAUDE.md (weak: it proves a read, not that a decision relied on it).',
            'action.recorded / worker.completed.tools[] — shows whether the turn used a tool at all.',
        ],
        states: [
            { label: 'law refs (ok)', text: 'A decision cites AGENTS.md/CLAUDE.md. The turn is strong evidence that law was part of the decision.' },
            { label: 'law loaded (info)', text: 'The transcript proves the host read the law. Nothing claims a decision used it, so the stage stays neutral, not green.' },
            { label: 'law missing (warn)', text: 'A tool was used but no read/decision ref exists. The PreToolUse law gate should block this on new turns; a trace that predates the gate can still show it.' },
            { label: 'law not exercised (info)', text: 'No tool or action was recorded. The law gate runs before tools, so it had nothing to evaluate. A text-only answer does not read AGENTS.md — expected, but the law remains unproven.' },
        ],
        limits: [
            'The stage does not block the prompt; enforcement belongs to the PreToolUse law gate.',
            'It does not prove the host followed the law, only that a reference or read exists.',
            'A text-only answer can be correct and still show no law evidence; this is not automatically a violation.',
        ],
        change: 'Read AGENTS.md (read_file, or cat AGENTS.md) and the Stop hook emits law.loaded. For a decision-grade proof, record decision.recorded with refs.',
    },
    'decision-jev': {
        question: 'What did the host decide, and did its JEV band match the confidence?',
        reads: ['decision.recorded (verdict, winner, basis)', 'decision.recorded.evidence.jev (mode, consent, confidence, band, decision)'],
        states: [
            { label: 'JEV reported', text: 'The host sent a JEV block; ESO recomputes the expected band from the consumer thresholds and reports match/mismatch.' },
            { label: 'JEV not reported', text: 'No JEV block was sent. The decision may still exist; the band cannot be checked.' },
            { label: 'no decision', text: 'No decision.recorded at all; the verdict becomes unknown/HOST_SILENT.' },
        ],
        limits: ['JEV is host policy and an input to the verdict, never a replacement for it.', 'ESO never invents confidence or a band.'],
        change: 'Record decision.recorded with verdict + basis, and include evidence.jev when JEV is active.',
    },
    'evidence-recon': {
        question: 'Did the host retrieve evidence, and how many adapter calls did it make?',
        reads: [
            'Host-reported recon signals (adapter calls)',
            'evidence.packet observations',
            'Telemetry files and observed retrieval/recon tools',
        ],
        states: [
            { label: 'calls / tools observed (ok)', text: 'Adapter call counts, loaded telemetry files, or observed recon/read tools demonstrate active evidence retrieval.' },
            { label: 'not captured (muted)', text: 'No recon signal, loaded files, or retrieval tools observed; retrieval is unproven.' },
        ],
        limits: ['Counts describe host retrieval, not the quality of the evidence.', 'A missing signal is not proof that no retrieval happened.'],
        change: 'Have the host report recon calls and evidence packets for the turn, or execute observed retrieval tools.',
    },
    sufficiency: {
        question: 'Does the evidence sustain the host claim?',
        reads: ['decision.recorded', 'evidence.packet', 'actor', 'action.recorded'],
        states: [
            { label: 'allow / all proofs present (ok)', text: 'Claim sustained and all required proofs are present (score 100).' },
            { label: 'partial / proof gaps (warn)', text: 'A proof is missing; the claim is not fully proven (score below 100).' },
            { label: 'deny', text: 'A recorded decision or rule rejected the turn.' },
            { label: 'unknown', text: 'No decision or host unknown; not allow and not deny.' },
        ],
        limits: [
            'This is Q1/Q3 of the turn proof surface; it does not rerun the host.',
            'Score = max(0, 100 − 25 × gaps); it measures turn proof-gap completeness, not model quality.',
            'Turn proof score is distinct from knowledge sufficiency (which checks contradictions, near-duplicates, and missing artifact kinds in Knowledge settings).',
        ],
        change: 'Record the decision and its proofs; the Turn verdict card gives the full arithmetic.',
    },
    slp: {
        question: 'Which roles and workers did the host report for this turn?',
        reads: ['detail.pipeline roles', 'worker observations'],
        states: [
            { label: 'roles observed', text: 'Roles named by observations; not a claim that every assigned role ran.' },
            { label: 'not captured', text: 'No worker evidence; the orchestration is unproven.' },
        ],
        limits: ['ESO never assigns or runs a worker.', 'Role counts are reported facts, not a quality grade.'],
        change: 'Have the host report worker/role observations.',
    },
    execution: {
        question: 'What did the host actually do, and did the write gate allow it?',
        reads: ['action.recorded', 'scope decision (write gate)'],
        states: [
            { label: 'action recorded', text: 'The tool/action is evidence of what ran.' },
            { label: 'write gate', text: 'allowed/blocked/not recorded; not recorded means permission is unverified, not granted.' },
            { label: 'no action', text: 'No action event; the turn either did nothing or did not report it.' },
        ],
        limits: ['The verdict does not replace the write gate; they are independent decisions.', 'Absence of an action event is not proof that nothing happened.'],
        change: 'Record actions and call scope/check with the traceId before writing.',
    },
    seal: {
        question: 'Was the verdict/receipt sealed, and which spec does it point to?',
        reads: ['receipt hash chain', 'receipt sources[] with SHA-256 digests', 'REQUEST_SPEC_REF', 'distill signal'],
        states: [
            { label: 'sealed', text: 'A hash chain exists; verification can prove the bytes were not altered.' },
            { label: 'sources sealed', text: 'Sources are cryptographically fingerprinted in the receipt payload with SHA-256 digests.' },
            { label: 'not issued', text: 'No receipt yet; the turn has no sealed record.' },
        ],
        limits: ['A sealed receipt proves integrity, not correctness of the verdict.', 'Changing the spec version does not rewrite old receipts.'],
        change: 'Let ESO seal the verdict; no host action is required beyond observing.',
    },
    report: {
        question: 'Are the six audit questions answerable from this trace?',
        reads: ['Q1–Q6 readiness booleans'],
        states: [
            { label: 'answered', text: 'How many of the six readiness checks have data.' },
            { label: 'missing', text: 'The named questions have no data; this is a coverage gap, not a failure judgement.' },
        ],
        limits: ['Readiness is not a quality score.', 'A question can be answerable and still show a gap.'],
        change: 'Provide the missing observations named by the unanswered questions.',
    },
};

@Component({
    selector: 'eso-step-guide',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './step-guide.component.html',
    styleUrl: './step-guide.component.scss',
})
export class StepGuideComponent {
    readonly step = signal<PipelineStepView | null>(null);

    @ViewChild('dialog') private dialog?: ElementRef<HTMLDialogElement>;

    guide(): StepGuide {
        return GUIDES[this.step()?.id || ''] || {
            question: 'What does this pipeline step observe?',
            reads: ['The observations named by the stage values on the card.'],
            states: [{ label: 'status', text: 'Derived from the evidence reported for this stage.' }],
            limits: ['ESO observes; it does not execute.'],
            change: 'Provide the missing host evidence named on the card.',
        };
    }

    open(step: PipelineStepView): void {
        this.step.set(step);
        this.dialog?.nativeElement.showModal();
    }

    close(): void {
        this.dialog?.nativeElement.close();
    }

    onBackdrop(event: MouseEvent): void {
        if (event.target === this.dialog?.nativeElement) this.close();
    }
}
