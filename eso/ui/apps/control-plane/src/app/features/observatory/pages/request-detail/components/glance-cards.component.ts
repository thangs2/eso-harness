import { ChangeDetectionStrategy, Component, input, signal } from '@angular/core';
import { SectionHintComponent, type SectionHintItem } from '../../../../../shared/section-hint.component.js';
import { VerdictGuideComponent } from './verdict-guide.component.js';
import {
    relativeTime,
    writeGateActorOf,
    type EffectivenessView,
    type HostDistillSignal,
    type HostPreflightSignal,
    type HostReconCall,
    type HostSignalsView,
    type TokenSummaryView,
    type TurnVerdictView,
    type WorkerTokenUsageView,
    type VerdictActor,
    type WriteGateView,
} from '../request-detail.models.js';

/**
 * The four at-a-glance cards: verdict, effectiveness (+ host signals), write gate, cost.
 * Verdict + effectiveness share the first row; gate + cost are the legacy two large cards —
 * 15px titles, a big state word, 28–32px token numerics, a proportion gauge and small actions.
 */
@Component({
    selector: 'eso-glance-cards',
    standalone: true,
    imports: [SectionHintComponent, VerdictGuideComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './glance-cards.component.html',
    styleUrl: './glance-cards.component.scss',
})
export class GlanceCardsComponent {
    readonly verdict = input<TurnVerdictView | null>(null);
    readonly effectiveness = input<EffectivenessView | null>(null);
    readonly signals = input<HostSignalsView | null>(null);
    readonly writeGate = input<WriteGateView | null>(null);
    readonly tokens = input<TokenSummaryView>({ input: null, output: null, cacheRead: null, estimated: false });
    /** One row per worker that joined the path; empty means the payload exposed no worker. */
    readonly workers = input<WorkerTokenUsageView[]>([]);
    readonly llmCallCount = input<number>(0);
    readonly toolCount = input<number>(0);
    readonly fileCount = input<number>(0);

    readonly gateCopied = signal(false);
    readonly tokenCopied = signal(false);

    readonly hintVerdict: { summary: string; items: SectionHintItem[] } = {
        summary: 'Q1 — does the trace prove this turn was justified? ESO adjudicates the host claim from observations; it does not rerun the host.',
        items: [
            { label: 'allow', text: 'The host claim is sustained: decision.recorded says allow, and evidence.packet, actor and action.recorded are all present. Score 100.' },
            { label: 'partial', text: 'A proof is missing (evidence packet, actor, or action). The turn may have run, but the claim cannot be sustained as allow.' },
            { label: 'deny', text: 'A recorded decision or rule rejected the turn; ESO does not need gaps to explain a denial.' },
            { label: 'unknown', text: 'No decision.recorded, or the host itself reported unknown. This is NOT deny: nothing rejected the turn. It is NOT allow: nothing sustains it. The turn is unproven.' },
            { label: 'score', text: 'max(0, 100 − 25 × gaps). It measures evidence completeness, not model quality. The value is sealed into the receipt as evidenceScore; it does not block writes by itself.' },
            { label: 'gaps', text: 'Each code names one missing proof. The ledger subtracts 25 per gap and prints that code\'s meaning, so the score is reproducible.' },
            { label: 'basis', text: 'The host\'s own claim string (claim=...: basis). ESO copies it; it never rewrites the host\'s reason.' },
        ],
    };

    readonly hintGate: { summary: string; items: SectionHintItem[] } = {
        summary: 'Scope guard — did ESO accept this write target before the host wrote? It is a separate decision from the turn verdict.',
        items: [
            { label: 'allowed', text: 'scope/check returned allowed for the target; decision id, target, actor and time are recorded.' },
            { label: 'blocked', text: 'A scope rule rejected the target. The code names the rule that failed.' },
            { label: 'not recorded', text: 'The host wrote (or could write) without calling scope/check with a traceId. Permission is unverified, not granted.' },
            { label: 'BLOCKED_SCOPE', text: 'The target is outside the consumer\'s allowed_files scope.' },
            { label: 'DANGLING_SCOPE', text: 'The target directory does not exist, so scope cannot be evaluated.' },
            { label: 'criteria', text: 'Three checks: target inside the consumer root, target listed in allowed_files, target directory exists.' },
        ],
    };

    readonly hintEffectiveness: { summary: string; items: SectionHintItem[] } = {
        summary: 'Backend tally of the eight-stage pipeline for this trace. Every number is a count of observed evidence, not a quality grade.',
        items: [
            { label: 'steps evidenced', text: 'Stages with an OK or WARN signal. A count of 8 means every stage has proof; a lower count names how many do not.' },
            { label: 'roles & workers', text: 'Distinct roles named by observations vs roles assigned; workers observed in the trace vs expected.' },
            { label: 'failures', text: 'Observations with a FAIL outcome. 0 can also mean no failure event was reported — absence is not proof of success.' },
            { label: 'duration', text: 'First-to-last observed event. It is not wall-clock runtime if the host sent no events.' },
            { label: 'write gate checked', text: 'True only when a scope decision was recorded with this traceId.' },
            { label: 'receipt sealed', text: 'True when the verdict/receipt hash chain exists for this turn.' },
            { label: 'gaps', text: 'Unproven checks; the same gap codes the verdict uses.' },
        ],
    };

    readonly hintCost: { summary: string; items: SectionHintItem[] } = {
        summary: 'Token and call accounting from worker observations only. "Not captured" means the host sent no usage data — it is not zero and it is not estimated.',
        items: [
            { label: 'input / output', text: 'Trace-wide sum of token usage across all worker events. A trailing ~ marks a host estimate.' },
            { label: 'per worker', text: 'Each worker that joined the path gets its own row: its model, input, output and call count. Workers burn independently, so the sum above can hide one expensive worker. A worker with no reported usage keeps its row and reads "not captured" — that is not zero.' },
            { label: 'worker calls', text: 'Host call records attributed to that worker. 0 means the host reported no call for it.' },
            { label: 'calls', text: 'Worker observations carrying model/usage. It is not the number of internal LLM retries.' },
            { label: 'tools', text: 'Distinct tool names reported in tool evidence. 0 means no tool call was recorded for this trace.' },
            { label: 'not captured', text: 'No usage evidence exists. ESO never guesses tokens or calls.' },
        ],
    };

    actorId(actor: VerdictActor | null): string {
        const id = actor && typeof actor['id'] === 'string' ? actor['id'].trim() : '';
        return id || 'unknown actor';
    }

    actorRole(actor: VerdictActor | null): string {
        const role = actor && typeof actor['role'] === 'string' ? actor['role'].trim() : '';
        return role || '';
    }

    relative(value: string): string {
        return relativeTime(value);
    }

    gateLabel(): string {
        const gate = this.writeGate();
        return gate ? (gate.allowed ? 'allowed' : 'blocked') : 'not recorded';
    }

    writeGateActor(actor: Record<string, unknown> | null): string {
        return writeGateActorOf(actor);
    }

    /** Big token numeric — a finite count, otherwise the honest dash. */
    tokenText(value: number | null): string {
        return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
    }

    /**
     * The prompt as actually presented to the model: uncached input plus cache reads. Null only when
     * the host reported neither, so a missing measurement never renders as 0.
     */
    promptTotal(): number | null {
        const t = this.tokens();
        if (t.input == null && t.cacheRead == null) return null;
        return (t.input ?? 0) + (t.cacheRead ?? 0);
    }

    /** One short line stating the arithmetic and scope, so nothing has to be inferred. */
    metricsLine(): string {
        // Only the definition lives here; call/tool/file counts are stated once, in the meta row below.
        return 'net input + cache read';
    }

    workerCount(): number {
        return this.workers().length;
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

    /**
     * The gauge splits the PROMPT (net input vs cache read). It only means something when the host
     * actually reported cache reads: with cacheRead null the bar would read "100% net input", which
     * states a ratio that was never measured.
     */
    hasTokenRatio(): boolean {
        const total = this.promptTotal();
        return total != null && total > 0 && this.tokens().cacheRead != null;
    }

    /** Gauge share; 0 when the denominator is unknown, so no ratio is ever invented. */
    gaugePercent(value: number | null): number {
        if (!this.hasTokenRatio()) return 0;
        const total = this.promptTotal() ?? 0;
        return total > 0 ? Math.round(((value ?? 0) / total) * 100) : 0;
    }

    copyGate(): void {
        const gate = this.writeGate();
        if (!gate) return;
        this.copy(gate.decisionId);
        this.gateCopied.set(true);
        setTimeout(() => this.gateCopied.set(false), 1500);
    }

    copyTokens(): void {
        const t = this.tokens();
        this.copy(`input ${this.tokenText(t.input)} · output ${this.tokenText(t.output)}${t.estimated ? ' (estimated)' : ''}`);
        this.tokenCopied.set(true);
        setTimeout(() => this.tokenCopied.set(false), 1500);
    }

    private copy(text: string): void {
        if (typeof navigator === 'undefined' || !navigator.clipboard) return;
        void navigator.clipboard.writeText(text).catch(() => undefined);
    }

    /** P6c — the preflight state the host reported; a missing signal is "not captured", not a default. */
    preflightLabel(preflight: HostPreflightSignal | null): string {
        const state = typeof preflight?.state === 'string' ? preflight.state.trim() : '';
        return state || 'not captured';
    }

    /** P6c — the fingerprint is a separate optional field; its absence never blocks the state line. */
    preflightFingerprint(preflight: HostPreflightSignal | null): string {
        const fingerprint = typeof preflight?.fingerprint === 'string' ? preflight.fingerprint.trim() : '';
        return fingerprint || 'fingerprint not captured';
    }

    /** P6c — calls per adapter, exactly as reported; no calls reported ⇒ "not captured". */
    reconLabel(recon: HostReconCall[] | null): string {
        if (!recon || !recon.length) return 'not captured';
        return recon.map((call) => `${call.adapter} ${call.calls}`).join(' · ');
    }

    /** P6c — the brain tier the host reported; this page has no fallback tier of its own. */
    brainTierLabel(tier: string | null): string {
        const value = typeof tier === 'string' ? tier.trim() : '';
        return value || 'not captured';
    }

    /** P6c — distill outcome from `memorySaved` plus optional lesson count; nothing is inferred. */
    distillLabel(distill: HostDistillSignal | null): string {
        if (!distill) return 'not captured';
        const saved = distill.memorySaved ? 'memory saved' : 'memory not saved';
        return typeof distill.lessons === 'number' ? `${saved} · ${distill.lessons} lesson(s)` : saved;
    }

    /** Plain-language reading of the level — the badge alone does not say what it means. */
    levelMeaning(v: TurnVerdictView): string {
        const gap = v.gaps[0]?.code;
        switch (v.level) {
            case 'allow': return 'Evidence supports this turn: the host claim was adjudicated and no gap was recorded.';
            case 'deny': return 'A recorded rule or decision blocked this turn.';
            case 'partial':
                if (v.gaps.length > 1) {
                    const coreMissing = this.PROOF_TOTAL - this.proofsPresent(v);
                    const extraCount = this.extraJudgmentGaps(v).length;
                    return extraCount > 0
                        ? `Evidence is incomplete: ${v.gaps.length} gap(s) recorded (${coreMissing} of ${this.PROOF_TOTAL} trace proofs missing; ${extraCount} judgment gap(s)), so the claim cannot be fully supported.`
                        : `Evidence is incomplete: ${coreMissing} of ${this.PROOF_TOTAL} trace proofs missing, so the claim cannot be fully supported.`;
                }
                return gap ? `Evidence is incomplete: ${gap} means the claim cannot be fully supported.` : 'Evidence is incomplete for this turn.';
            default: return gap === 'HOST_SILENT'
                ? 'Not allow: the host claim was never sustained. Not deny: no rule rejected it. The prompt ran, but no decision.recorded states why — the turn is unproven.'
                : 'Not allow and not deny: no decision evidence was recorded, so ESO cannot judge the turn either way.';
        }
    }

    /** The four trace proof checks named by the backend (HOST_SILENT, EVIDENCE_MISSING, ACTOR_MISSING, ACTION_MISSING). */
    readonly PROOF_TOTAL = 4;
    private readonly CORE_PROOF_CODES = new Set([
        'HOST_SILENT',
        'EVIDENCE_MISSING',
        'ACTOR_MISSING',
        'ACTION_MISSING',
    ]);

    coreProofGaps(v: TurnVerdictView) {
        return v.gaps.filter((g) => this.CORE_PROOF_CODES.has((g.code || '').trim().toUpperCase()));
    }

    extraJudgmentGaps(v: TurnVerdictView) {
        return v.gaps.filter((g) => !this.CORE_PROOF_CODES.has((g.code || '').trim().toUpperCase()));
    }

    proofsPresent(v: TurnVerdictView): number {
        const missingCore = new Set(this.coreProofGaps(v).map((g) => (g.code || '').trim().toUpperCase())).size;
        return Math.max(0, this.PROOF_TOTAL - missingCore);
    }

    /** What the number changes downstream: it is receipt content, not a write-gate verdict. */
    scoreImpact(v: TurnVerdictView): string {
        if (!v.gaps.length) return 'Every required proof is present, so this verdict is sustainable and the sealed receipt carries 100.';
        const coreMissing = this.PROOF_TOTAL - this.proofsPresent(v);
        const extraCount = this.extraJudgmentGaps(v).length;
        if (extraCount > 0) {
            return `${v.gaps.length} gap(s) recorded (${coreMissing} of ${this.PROOF_TOTAL} trace proofs missing; ${extraCount} judgment gap(s)), so the verdict is "${v.level}", not "allow". The score is written into the sealed receipt as evidenceScore; it does not by itself block a write.`;
        }
        return `${coreMissing} of ${this.PROOF_TOTAL} trace proof checks failed, so the verdict is "${v.level}", not "allow". The score is written into the sealed receipt as evidenceScore; it does not by itself block a write.`;
    }

    /** Score is a formula, not a vibe: 100 − 25 per gap, so a reader can reproduce it. */
    scoreFormula(v: TurnVerdictView): string {
        const gaps = v.gaps.length;
        return gaps ? `100 − 25 × ${gaps} gap${gaps === 1 ? '' : 's'}` : '100 − no gaps';
    }

    actorLine(actor: VerdictActor | null): string {
        const id = this.actorId(actor);
        if (!id || id === 'unknown actor') return 'unknown actor — no actor was recorded';
        const role = this.actorRole(actor);
        return role ? `${id} · ${role}` : id;
    }

    gateMeaning(gate: WriteGateView): string {
        return gate.allowed
            ? 'ESO scope rules accepted this target for the recorded write.'
            : 'ESO scope rules rejected this target; a write to it is not permitted.';
    }

    gateCodeMeaning(code: string | null): string {
        switch (code) {
            case 'BLOCKED_SCOPE': return 'target is outside the allowed_files scope';
            case 'DANGLING_SCOPE': return 'target directory does not exist';
            default: return code ? 'scope rule rejected the target' : '';
        }
    }

    /** Pipeline v2 — a counter is shown only when the API actually sent a finite number. */
    countOrDash(value: number | null | undefined): string {
        return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—';
    }

    /** Pipeline v2 — booleans read as plain words; an absent flag is "—", never a green badge. */
    yesNo(value: boolean | null | undefined): string {
        return value === true ? 'yes' : value === false ? 'no' : '—';
    }

    /** Pipeline v2 — `durationMs` humanised; nothing is invented when the backend sent no duration. */
    humanDuration(ms: number | null | undefined): string {
        if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
        const total = Math.max(0, ms);
        if (total < 1000) return `${total} ms`;
        const seconds = total / 1000;
        if (seconds < 60) return `${seconds.toFixed(1)} s`;
        const minutes = Math.floor(seconds / 60);
        const rest = Math.round(seconds % 60);
        return `${minutes}m ${rest}s`;
    }
}
