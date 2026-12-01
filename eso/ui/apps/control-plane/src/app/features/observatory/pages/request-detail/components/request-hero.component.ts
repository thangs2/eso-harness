import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { SectionHintComponent, type SectionHintItem } from '../../../../../shared/section-hint.component.js';
import { statusTone, verdictTone, type Tone } from '../../../../../shared/status-tone.js';
import { actorIdOf, formatAt, shortIdOf, type RequestDetailWithVerdict, type TurnVerdictView } from '../request-detail.models.js';

/** One header chip: what it is (`label`), what it says (`value`), and how to read it (`tone`). */
interface HeroChip {
    label: string;
    value: string;
    tone: Tone;
    title: string;
}

/**
 * Request hero — prompt identity only. It never owns page state beyond the copy affordance:
 * status/verdict badges, one meta line, and the collapsible identity grid.
 */
@Component({
    selector: 'eso-request-hero',
    standalone: true,
    imports: [SectionHintComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './request-hero.component.html',
    styleUrl: './request-hero.component.scss',
})
export class RequestHeroComponent {
    /** Shared with the template so the "actor was not reported" test is written once. */
    readonly UNKNOWN_ACTOR = 'unknown actor';

    readonly hint: { summary: string; items: SectionHintItem[] } = {
        summary: 'One immutable request/trace: the prompt, its host facts, and the badges that summarise what ESO could observe.',
        items: [
            { label: 'Status', text: 'submitted: only the prompt exists. in progress: worker events without an outcome yet. completed: a PASS outcome exists. failed/blocked: the host reported FAIL or BLOCKED.' },
            { label: 'Verdict', text: 'The Q1 verdict level: allow (green), partial (amber), deny (red), unknown (grey). It is explained in Turn verdict below; the chip is a shortcut, not a second rule.' },
            { label: 'Task', text: 'The host-reported task type. "not captured" means the host sent no value — ESO does not guess one.' },
            { label: 'Events', text: 'How many observations belong to this trace. More events usually means richer evidence.' },
            { label: 'Failure', text: 'Only shown when a failure was observed: the kind the host classified (e.g. INFRA).' },
            { label: 'meta line', text: 'Started / duration / host / runtime / model / actor come from observations. Items shown in italics marked "not captured" were not sent by the host; ESO does not estimate.' },
            { label: 'identity', text: 'Observation id, request hash and length prove which bytes were observed. The prompt body is shown read-only and may be sensitive.' },
        ],
    };
    readonly detail = input.required<RequestDetailWithVerdict>();
    readonly verdict = input<TurnVerdictView | null>(null);

    readonly requestIdCopied = signal(false);
    readonly request = computed(() => {
        const request = this.detail().request;
        return {
            observationId: request.id,
            at: request.startedAt,
            hostId: request.hostId,
            runtimeKey: request.runtimeKey,
            workerId: request.workerId,
        };
    });

    readonly status = computed(() => this.detail().request.status || 'unknown');
    /**
     * The header chips, in reading order: status, verdict, task, events, failure.
     * A missing observation renders "not captured" rather than "—", so a chip never shows a dash whose
     * meaning the reader has to infer; the tooltip repeats what the value was derived from.
     */
    readonly chips = computed<HeroChip[]>(() => {
        const status = this.status();
        const verdict = this.verdict();
        const taskType = this.value('taskType');
        const failureKind = this.failureKind();
        const chips: HeroChip[] = [
            { label: 'status', value: status, tone: statusTone(status), title: `Host-reported request status: ${status}` },
            verdict
                ? { label: 'verdict', value: verdict.level, tone: verdictTone(verdict.level), title: `Q1 verdict: ${verdict.level} — ${verdict.basis || 'no basis recorded'}` }
                : { label: 'verdict', value: 'unknown', tone: 'muted', title: 'No turn verdict was sealed for this trace' },
            taskType === '—'
                ? { label: 'task', value: 'not captured', tone: 'muted', title: 'The host sent no task type for this request' }
                : { label: 'task', value: taskType, tone: 'muted', title: `Host-reported task type: ${taskType}` },
            { label: 'events', value: String(this.eventCount()), tone: 'muted', title: 'Observations belonging to this trace' },
        ];
        if (failureKind) {
            chips.push({ label: 'failure', value: failureKind, tone: 'bad', title: `Failure kind reported by the host: ${failureKind}` });
        }
        return chips;
    });

    readonly queryText = computed(() => {
        const value = this.detail().request.userQuery;
        return value && value.trim() ? value.trim() : 'Prompt body was not captured for this legacy request.';
    });
    readonly eventCount = computed(() => this.detail().events.length);
    readonly duration = computed(() => {
        const request = this.detail().request;
        const ms = Math.max(0, new Date(request.endedAt).getTime() - new Date(request.startedAt).getTime());
        return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 60000 ? 1 : 0)} s`;
    });
    readonly failureKind = computed(() => {
        for (const event of this.detail().events) {
            const value = (event.evidence as Record<string, unknown> | null)?.['failureKind'];
            if (value) return String(value);
        }
        return '';
    });
    readonly actor = computed(() => actorIdOf(this.verdict()?.actor ?? null));

    value(key: string): string {
        const request = this.detail().request as unknown as Record<string, unknown>;
        const item = request[key];
        return item === undefined || item === null || item === '' ? '—' : String(item);
    }

    formatAt(value: string): string {
        return formatAt(value);
    }

    shortId(value: string | null | undefined): string {
        return shortIdOf(value);
    }

    /** Header — copies the full request id; a rejected clipboard leaves the button at "copy". */
    copyRequestId(id: string): void {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
        if (!clipboard || typeof clipboard.writeText !== 'function') return;
        void clipboard.writeText(id).then(
            () => this.requestIdCopied.set(true),
            () => this.requestIdCopied.set(false),
        );
    }
}
