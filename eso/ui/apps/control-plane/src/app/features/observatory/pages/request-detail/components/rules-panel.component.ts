import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { RequestDetailWithVerdict } from '../request-detail.models.js';

/** Rules & context — recon layer, worker context, routing and the raw envelope. */
@Component({
    selector: 'eso-rules-panel',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './rules-panel.component.html',
    styleUrl: './rules-panel.component.scss',
})
export class RulesPanelComponent {
    readonly detail = input.required<RequestDetailWithVerdict>();

    readonly envelope = computed(() => {
        const request = this.detail().request;
        return JSON.stringify({
            event_id: request.id,
            trace_id: request.traceId,
            span_id: `${request.traceId}:${request.workerId || 'unknown'}:1`,
            parent_span_id: null,
            worker_id: request.workerId,
            host_binding_id: request.runtimeKey,
            type: 'prompt.submitted',
            at: request.startedAt,
            decision: 'not recorded',
            payload: {
                userQuery: request.userQuery,
                requestHash: request.promptHash,
                requestLength: request.promptLength,
                taskType: request.taskType,
                flowId: request.flowId,
                model: request.model,
                adapter: request.adapter,
            },
        }, null, 2);
    });

    contextValue(key: string): string {
        const value = this.detail().context[key];
        return value === undefined || value === null || value === '' ? '—' : String(value);
    }

    contextList(key: string): string {
        const value = this.detail().context[key];
        return Array.isArray(value) ? value.map(String).join(', ') || 'none' : this.contextValue(key);
    }

    routingValue(key: string): string {
        const value = this.detail().routing[key];
        return value === undefined || value === null || value === '' ? '—' : String(value);
    }
}
