import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import type { ReceiptEvidenceSourceDto } from '../../../../../../../../../libs/api-client/types.js';
import type { ExplicitUnknownItem } from '../evidence-effectiveness.selectors.js';
import { parseJevReason } from '../request-detail.selectors.js';
import {
    NEXT_STEP,
    relativeTime,
    type ActionEventView,
    type JevView,
    type PreTurnGateView,
    type ReceiptVerificationState,
    type RequestCheckView,
    type RequestDetailDto,
    type RequestReceiptSummaryDto,
    type SpecRefView,
    type TurnVerdictView,
    type UnifiedGapItem,
    type VerdictActor,
    type VerdictLevel,
    type VerdictRuleRef,
    type WriteGateView,
} from '../request-detail.models.js';
import { toPostTurnGaps } from '../request-detail.selectors.js';

/** Verdict & gaps — Q1–Q6, the JEV line, the canonical write-gate line and heuristic checks. */
@Component({
    selector: 'eso-verdict-panel',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './verdict-panel.component.html',
    styleUrl: './verdict-panel.component.scss',
})
export class VerdictPanelComponent {
    readonly verdict = input<TurnVerdictView | null>(null);
    readonly preTurnGate = input<PreTurnGateView | null>(null);
    readonly spec = input<SpecRefView | null>(null);
    readonly writeGate = input<WriteGateView | null>(null);
    readonly jev = input<JevView | null>(null);
    readonly receipt = input<RequestReceiptSummaryDto | null>(null);
    readonly receiptVerification = input<ReceiptVerificationState>('unavailable');
    readonly receiptSources = input<ReceiptEvidenceSourceDto[]>([]);
    readonly explicitUnknowns = input<ExplicitUnknownItem[]>([]);
    readonly checks = input<RequestCheckView[]>([]);
    readonly stages = input<RequestDetailDto['pipeline']>([]);
    readonly actionEvents = input<ActionEventView[]>([]);

    /**
     * `evidence.jev.reason` is the only free-text field the host may report, so the recon hint and
     * the advisory risk score ride inside it (`· recon=<tool> · risk=<p>`). The UI used to show
     * none of it, which meant the operator could not see which tool System 1 picked nor how risky
     * it judged the action. Parsed here rather than in the template so the logic is testable.
     */
    readonly jevReason = computed(() => parseJevReason(this.jev()?.reason));

    readonly postGaps = computed<UnifiedGapItem[]>(() => toPostTurnGaps(this.verdict()?.gaps ?? []));
    readonly groupedGapCodes = computed<Array<{ code: string; count: number; title: string }>>(() => {
        const gaps = this.verdict()?.gaps ?? [];
        const byCode = new Map<string, { count: number; whats: string[] }>();
        for (const gap of gaps) {
            const code = (gap.code || 'UNKNOWN').trim();
            const entry = byCode.get(code) ?? { count: 0, whats: [] };
            entry.count += 1;
            const what = (gap.what || '').trim();
            if (what && entry.whats.length < 5 && !entry.whats.includes(what)) {
                entry.whats.push(what);
            }
            byCode.set(code, entry);
        }
        return Array.from(byCode.entries()).map(([code, { count, whats }]) => ({
            code,
            count,
            title: whats.length
                ? `${code} (${count}): ${whats.join(' · ')}${count > whats.length ? ' …' : ''}`
                : `${code} (${count})`,
        }));
    });
    readonly specPathCopied = signal(false);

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

    /** Q2 write gate — the scope actor is free-form JSON; show only what it actually says. */
    writeGateActor(actor: Record<string, unknown> | null): string {
        if (!actor) return '';
        const id = typeof actor['id'] === 'string' ? actor['id'].trim() : '';
        const label = typeof actor['label'] === 'string' ? actor['label'].trim() : '';
        const kind = typeof actor['kind'] === 'string' ? actor['kind'].trim() : '';
        return [id || label, kind].filter(Boolean).join(' · ');
    }

    /** Q2 — `kind / path:line`, degrading honestly when path or line was not cited. */
    ruleRefLabel(ref: VerdictRuleRef): string {
        const kind = ref.kind || 'rule ref';
        if (!ref.path) return kind;
        return ref.line ? `${kind} / ${ref.path}:${ref.line}` : `${kind} / ${ref.path}`;
    }

    /** Q5 — a null receipt is a fact about P4, not a hash to invent. */
    receiptLabel(receiptId: string | null): string {
        return receiptId && receiptId.trim() ? receiptId : 'Not issued yet';
    }

    shortHash(hash: string | null): string {
        if (!hash || !hash.trim()) return '—';
        const clean = hash.trim();
        return clean.length > 12 ? `${clean.slice(0, 12)}…` : clean;
    }

    formatVerifiedAt(value: string | null | undefined): string {
        if (!value || !value.trim()) return '—';
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) return this.relative(value);
        return parsed.toISOString().slice(11, 19);
    }

    /** Q6 — the only mapping the page is allowed to make: level ⇒ next action. */
    nextStep(level: VerdictLevel): string {
        return NEXT_STEP[level];
    }

    /**
     * B0-9 — copy the normative doc path. A denied/unavailable clipboard produces no feedback:
     * the button never claims "copied" unless the clipboard accepted the write.
     */
    copySpecPath(path: string): void {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
        if (!clipboard || typeof clipboard.writeText !== 'function') return;
        void clipboard.writeText(path).then(
            () => this.specPathCopied.set(true),
            () => this.specPathCopied.set(false),
        );
    }
}
