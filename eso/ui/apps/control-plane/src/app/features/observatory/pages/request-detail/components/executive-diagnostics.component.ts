import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { SectionHintComponent } from '../../../../../shared/section-hint.component.js';
import { hintCost, hintEffectiveness, hintGate, hintVerdict } from '../request-detail.hints.js';
import { VerdictGuideComponent } from './verdict-guide.component.js';
import { parseJevReason, splitProofGaps } from '../request-detail.selectors.js';
import {
    relativeTime,
    writeGateActorOf,
    type EffectivenessView,
    type HostDistillSignal,
    type HostPreflightSignal,
    type HostReconCall,
    type JevView,
    type HostSignalsView,
    type TokenSummaryView,
    type TurnVerdictView,
    type WorkerTokenUsageView,
    type VerdictActor,
    type WriteGateView,
} from '../request-detail.models.js';

/**
 * Executive Summary & Diagnostics (4-Card Architecture)
 * High-level orchestration diagnostics: Adjudication, Runtime Health, Scope Guard & Resource Economics.
 */
@Component({
    selector: 'eso-executive-diagnostics',
    standalone: true,
    imports: [VerdictGuideComponent, SectionHintComponent ],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './executive-diagnostics.component.html',
    styleUrl: './executive-diagnostics.component.scss',
})
export class ExecutiveDiagnosticsComponent {
    readonly verdict = input<TurnVerdictView | null>(null);
    readonly effectiveness = input<EffectivenessView | null>(null);
    readonly signals = input<HostSignalsView | null>(null);
    readonly writeGate = input<WriteGateView | null>(null);
    readonly tokens = input<TokenSummaryView>({
        input: null,
        output: null,
        cacheRead: null,
        estimated: false,
    });
    readonly workers = input<WorkerTokenUsageView[]>([]);
    /** System 1 report for this turn; `null` when the host did not capture JEV. */
    readonly jev = input<JevView | null>(null);
    readonly hintVerdict = hintVerdict;
    readonly hintGate = hintGate;
    readonly hintEffectiveness = hintEffectiveness;
    readonly hintCost = hintCost;
    readonly jevReason = computed(() => parseJevReason(this.jev()?.reason));
    /** Proof checks vs extra judgment findings — the split the ledger must show (`20.request-detail.md:159`). */
    readonly proofSplit = computed(() => splitProofGaps(this.verdict()?.gaps ?? []));
    readonly llmCallCount = input<number>(0);
    readonly toolCount = input<number>(0);
    readonly fileCount = input<number>(0);

    readonly gateCopied = signal(false);
    readonly tokenCopied = signal(false);

    levelMeaning(v: TurnVerdictView): string {
        switch (v.level) {
            case 'allow': return 'Adjudicated: All canonical trace proofs verified. Output sustained as compliant.';
            case 'partial': return `Degraded: ${v.gaps.length} proof gap(s) recorded. Claim cannot be sustained as allow.`;
            case 'deny': return 'Rejected: Formal rule violation or explicit security denial recorded.';
            default: return 'Unproven: Host emitted no conclusive decision claim. Evaluated as advisory unknown.';
        }
    }

    stageCoveragePct(e: EffectivenessView): number {
        if (!e.stepsTotal) return 0;
        return Math.round((e.stepsWithEvidence / e.stepsTotal) * 100);
    }

    actorLine(actor: VerdictActor | null): string {
        if (!actor) return 'no actor recorded';
        const id = typeof actor['id'] === 'string' ? actor['id'] : '';
        const role = typeof actor['role'] === 'string' ? actor['role'] : '';
        if (id && role) return `${id} (${role})`;
        return id || role || 'unknown actor';
    }

    writeGateActor(actor: Record<string, unknown> | null): string {
        return writeGateActorOf(actor);
    }

    gateMeaning(gate: WriteGateView): string {
        if (gate.allowed) return `Scope authorized write access to ${gate.target}.`;
        return `Write gate blocked access to ${gate.target}. Rule failure: ${gate.code || 'BLOCKED_SCOPE'}.`;
    }

    gateCodeMeaning(code: string | null): string {
        switch (code) {
            case 'BLOCKED_SCOPE': return 'target path is outside allowed_files scope';
            case 'DANGLING_SCOPE': return 'target parent directory does not exist';
            case 'EMPTY_SCOPE': return 'worker has no allowed_files declared';
            default: return 'scope policy violation';
        }
    }

    countOrDash(val: number | null | undefined): string {
        return typeof val === 'number' && Number.isFinite(val) ? String(val) : '—';
    }

    humanDuration(ms: number | null | undefined): string {
        if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
        if (ms < 1000) return `${ms}ms`;
        return `${(ms / 1000).toFixed(1)}s`;
    }

    tokenText(val: number | null | undefined): string {
        if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
        return val.toLocaleString('en-US');
    }

    promptTotal(): number | null {
        const inp = this.tokens().input;
        const cache = this.tokens().cacheRead;
        if (inp === null && cache === null) return null;
        return (inp || 0) + (cache || 0);
    }

    hasTokenRatio(): boolean {
        const inp = this.tokens().input;
        const cache = this.tokens().cacheRead;
        return typeof inp === 'number' && typeof cache === 'number' && (inp > 0 || cache > 0);
    }

    gaugePercent(val: number | null): number {
        const total = this.promptTotal();
        if (!total || typeof val !== 'number') return 0;
        return Math.min(100, Math.max(0, Math.round((val / total) * 100)));
    }

    uniqueModels(): string[] {
        const list = this.workers().map((w) => (w.model || '').trim()).filter((m) => m && m !== '—');
        return [...new Set(list)];
    }

    missingValue(val: string | null | undefined): boolean {
        if (!val) return true;
        const t = val.trim().toLowerCase();
        return !t || t === '—' || t === 'not captured' || t === 'not reported' || t === 'model not captured';
    }

    yesNo(value: boolean | null | undefined): string {
        if (value === true) return 'yes';
        if (value === false) return 'no';
        return '—';
    }

    preflightLabel(p: HostPreflightSignal | null | undefined): string {
        if (!p) return 'not reported';
        return p.state || 'not captured';
    }

    /** Fingerprint is evidence of what the host actually read; absence must say so, not be blank. */
    preflightFingerprint(preflight: HostPreflightSignal | null | undefined): string {
        const fingerprint = typeof preflight?.fingerprint === 'string' ? preflight.fingerprint.trim() : '';
        return fingerprint || 'fingerprint not captured';
    }

    reconLabel(r: HostReconCall[] | null | undefined): string {
        if (!r || !r.length) return 'not reported';
        return `${r.length} adapter(s) called`;
    }

    brainTierLabel(t: string | null | undefined): string {
        return t || 'not reported';
    }

    distillLabel(d: HostDistillSignal | null | undefined): string {
        if (!d) return 'not reported';
        if (d.memorySaved) return `Saved (${d.lessons ?? 0} lessons)`;
        return 'not saved';
    }

    relative(iso: string | null | undefined): string {
        if (!iso) return '—';
        return relativeTime(iso);
    }

    copyGate(): void {
        const gate = this.writeGate();
        if (!gate) return;
        const text = `${gate.allowed ? 'ALLOWED' : 'BLOCKED'}: ${gate.target} (${gate.decisionId})`;
        navigator.clipboard?.writeText(text).then(() => {
            this.gateCopied.set(true);
            setTimeout(() => this.gateCopied.set(false), 1500);
        });
    }

    copyTokens(): void {
        const t = this.tokens();
        const text = `Prompt Total: ${this.tokenText(this.promptTotal())} (Net Input: ${this.tokenText(t.input)}, Cache Read: ${this.tokenText(t.cacheRead)}, Output: ${this.tokenText(t.output)})`;
        navigator.clipboard?.writeText(text).then(() => {
            this.tokenCopied.set(true);
            setTimeout(() => this.tokenCopied.set(false), 1500);
        });
    }
}
