/**
 * Host-side judgment gate client.
 *
 * ESO computes the verdict; the host consumes it BEFORE the adapter runs. The host never computes
 * sufficiency itself and never turns cannot-judge into allow.
 */
import type { FetchLike } from './config-client';
import { fetchWithTimeout } from './http-timeout';

export interface JudgmentGateOptions {
    requirements?: unknown[];
    answers?: unknown[] | Record<string, unknown>;
    enforcement?: 'shadow' | 'enforce';
    mode?: string;
    flowId?: string;
    workerId?: string;
    intent?: string;
    /**
     * The trace the host is ALREADY inside (the turn's own trace). ESO attaches the sufficiency
     * judgement to it. Optional: when the host has no trace, the key is omitted rather than invented.
     */
    traceId?: string;
}

export interface JudgmentGateResult {
    level: string;
    decision: 'allow' | 'block';
    wouldBlock: boolean;
    mode: string;
    enforcement: 'shadow' | 'enforce';
    totalGaps: number;
    gaps: unknown[];
}

export class JudgmentClientError extends Error {
    readonly code = 'JUDGMENT_UNAVAILABLE';

    constructor(message: string) {
        super(message);
        this.name = 'JudgmentClientError';
    }
}

export async function evaluateJudgment(input: {
    baseUrl: string;
    consumer: string;
    token?: string;
    fetchImpl?: FetchLike;
    options: JudgmentGateOptions;
    /** G-52 — ceiling for this call in ms; `0` disables it. Defaults to the shared HTTP budget. */
    timeoutMs?: number;
}): Promise<JudgmentGateResult> {
    const fetcher = input.fetchImpl ?? fetch;
    // G-52 — a control plane that accepts the connection and never answers must not hang the turn:
    // the gate's fail-closed branch only runs if this call FAILS, and a hung fetch never fails.
    const response = await fetchWithTimeout(fetcher, `${input.baseUrl}/api/v1/consumers/${encodeURIComponent(input.consumer)}/sufficiency`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(input.token ? { authorization: `Bearer ${input.token}` } : {}),
        },
        body: JSON.stringify({
            ...(input.options.requirements !== undefined ? { requirements: input.options.requirements } : {}),
            answers: input.options.answers ?? [],
            enforcement: input.options.enforcement ?? 'shadow',
            ...(input.options.mode ? { mode: input.options.mode } : {}),
            ...(input.options.flowId ? { flowId: input.options.flowId } : {}),
            ...(input.options.workerId ? { workerId: input.options.workerId } : {}),
            ...(input.options.intent ? { intent: input.options.intent } : {}),
            ...(input.options.traceId !== undefined && input.options.traceId !== ''
                ? { traceId: input.options.traceId }
                : {}),
        }),
    }, 'judgment gate', input.timeoutMs);
    if (!response.ok) throw new JudgmentClientError(`judgment HTTP ${response.status}`);
    const body = await response.json() as any;
    if (!body?.verdict || typeof body.verdict.level !== 'string') throw new JudgmentClientError('judgment response missing verdict');
    const gaps = Array.isArray(body.gaps?.gap_items)
        ? body.gaps.gap_items
        : (Array.isArray(body.verdict?.gaps) ? body.verdict.gaps : []);
    return {
        level: body.verdict.level,
        decision: body.decision === 'block' ? 'block' : 'allow',
        wouldBlock: Boolean(body.wouldBlock),
        mode: String(body.verdict.mode ?? 'block'),
        enforcement: body.enforcement === 'enforce' ? 'enforce' : 'shadow',
        totalGaps: Number(body.gaps?.total_gaps ?? gaps.length),
        gaps,
    };
}
