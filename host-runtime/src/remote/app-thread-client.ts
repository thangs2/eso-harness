/**
 * `AppThread` client (`P4`) — the host's side of the ESO thread ledger.
 *
 * Two jobs, both host-side:
 *   1. before a step: pull turns the provider has not seen (`?afterSeq=`) to rebuild context when a
 *      native session was lost;
 *   2. after a step: append the turn so the next host (or a later resume) can replay it.
 *
 * ESO only stores and returns these turns — it never reads them to decide anything. The `seq` is
 * host-issued (same rule as `dispatchId`), and the server dedupes on `(threadId, seq)`, so a
 * replayed step cannot append the same turn twice.
 *
 * Failure policy: a thread call failing must not fail the step. Context is an optimisation — the
 * user's request still runs with a plain prompt; the failure is reported as a warning.
 */

import type { FetchLike } from '../config-client';

/**
 * A stored turn. The server's `turnDto` has no `role`/`content`: what a turn carries is who ran it
 * (`workerId`, `model`), a digest of the prompt and a summary of the result. The client used to
 * assume `{ role, content }`, which is why real deltas rendered empty for `P4` — the fake ESO in
 * those tests returned the invented shape, so nothing caught it.
 */
export interface ThreadTurn {
    seq: number;
    runtimeKey?: string;
    workerId?: string | null;
    model?: string | null;
    promptDigest?: string | null;
    resultSummary?: string | null;
    outcome?: string | null;
    artifacts?: unknown[];
    createdAt?: string;
}

/** What a caller appends. Maps onto the server's fields, not onto an invented `content`. */
export interface TurnInput {
    seq: number;
    runtimeKey?: string;
    workerId?: string;
    model?: string;
    promptDigest?: string;
    resultSummary?: string;
    outcome?: string;
    artifacts?: unknown[];
}

export interface AppThreadClientOptions {
    baseUrl: string;
    consumer: string;
    /** Host bearer token — `app-threads` routes accept host or operator (P2.3). */
    authToken?: string;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
}

export class AppThreadError extends Error {
    readonly code: string;
    readonly status: number;

    constructor(code: string, message: string, status = 0) {
        super(message);
        this.name = 'AppThreadError';
        this.code = code;
        this.status = status;
    }
}

const DEFAULT_TIMEOUT_MS = 15_000;

/** Thread id for a trace. One trace = one thread (`P4` decision). */
export function threadIdForTrace(traceId: string): string {
    return String(traceId);
}

export class AppThreadClient {
    private readonly options: AppThreadClientOptions;
    /** runtimeKey for turn bodies (`hostId:runtimeId`); ESO requires it on every append. */
    private runtimeKey = '';
    private readonly fetchImpl: FetchLike;

    constructor(options: AppThreadClientOptions) {
        this.options = options;
        this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    }

    private url(threadId: string, suffix = ''): string {
        const base = this.options.baseUrl.replace(/\/+$/, '');
        return `${base}/api/v1/consumers/${encodeURIComponent(this.options.consumer)}/app-threads/${encodeURIComponent(threadId)}${suffix}`;
    }

    private headers(): Record<string, string> {
        return {
            'content-type': 'application/json',
            ...(this.options.authToken ? { authorization: `Bearer ${this.options.authToken}` } : {}),
        };
    }

    private async call(url: string, init: Record<string, unknown>): Promise<any> {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS) : null;
        try {
            const response = await this.fetchImpl(url, {
                ...init,
                headers: this.headers(),
                ...(controller ? { signal: controller.signal } : {}),
            } as any);
            const body = await response.json().catch(() => null);
            if (!response.ok) {
                throw new AppThreadError(
                    String(body?.code ?? `HTTP_${response.status}`),
                    String(body?.message ?? 'app-thread request failed'),
                    response.status,
                );
            }
            return body;
        } catch (error) {
            if (error instanceof AppThreadError) throw error;
            throw new AppThreadError('THREAD_UNREACHABLE', error instanceof Error ? error.message : String(error));
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    /**
     * Bind the runtime key that turn bodies must carry. ESO validates `runtimeKey` on every append,
     * so a client without one can create a thread but never write a turn to it.
     */
    withRuntimeKey(runtimeKey: string): this {
        this.runtimeKey = String(runtimeKey ?? '').trim();
        return this;
    }

    /** Idempotent upsert: must run before the first turn or the post is a 404. */
    async upsertThread(threadId: string, meta: { traceId?: string; runtimeKey?: string } = {}): Promise<void> {
        await this.call(this.url(threadId), { method: 'PUT', body: JSON.stringify(meta) });
    }

    /** Turns with `seq > afterSeq`, ascending. */
    async listTurns(threadId: string, afterSeq = 0): Promise<ThreadTurn[]> {
        const body = await this.call(this.url(threadId, `/turns?afterSeq=${encodeURIComponent(String(afterSeq))}`), { method: 'GET' });
        // The route answers `{ threadId, turns }`. Reading `items` here worked only against the
        // fake used in P4 and returned [] against the real control plane — a delta that is always
        // empty looks exactly like "nothing new", so it failed silently until this E2E.
        const raw = Array.isArray(body?.turns) ? body.turns : Array.isArray(body?.items) ? body.items : [];
        return raw.map((item: any) => ({
            seq: Number(item.seq),
            ...(item.runtimeKey ? { runtimeKey: String(item.runtimeKey) } : {}),
            workerId: item.workerId ?? null,
            model: item.model ?? null,
            promptDigest: item.promptDigest ?? null,
            resultSummary: item.resultSummary ?? null,
            outcome: item.outcome ?? null,
            artifacts: Array.isArray(item.artifacts) ? item.artifacts : [],
            ...(item.createdAt ? { createdAt: String(item.createdAt) } : {}),
        }));
    }

    /**
     * Append a turn. `201` is a new turn; `200` means `(threadId, seq)` was already stored, which is
     * the normal outcome of a replayed step and is not an error.
     */
    async appendTurn(threadId: string, turn: TurnInput): Promise<{ created: boolean }> {
        const runtimeKey = String(turn.runtimeKey ?? this.runtimeKey ?? '').trim();
        if (!runtimeKey) {
            // Fail here with a clear message: the server's answer would be a 422 "runtimeKey is
            // required", which reads like a thread problem rather than a client misconfiguration.
            throw new AppThreadError('THREAD_INVALID', 'appendTurn requires a runtimeKey (hostId:runtimeId)');
        }
        const body = await this.call(this.url(threadId, '/turns'), {
            method: 'POST',
            body: JSON.stringify({
                seq: turn.seq,
                runtimeKey,
                ...(turn.workerId ? { workerId: turn.workerId } : {}),
                ...(turn.model ? { model: turn.model } : {}),
                ...(turn.promptDigest ? { promptDigest: turn.promptDigest } : {}),
                ...(turn.resultSummary ? { resultSummary: turn.resultSummary } : {}),
                ...(turn.outcome ? { outcome: turn.outcome } : {}),
                ...(turn.artifacts ? { artifacts: turn.artifacts } : {}),
            }),
        });
        return { created: body?.created !== false };
    }
}

/**
 * Render turns for the `## Prior turns (delta)` block. Deterministic: same turns ⇒ same text.
 *
 * A turn has no free-text body, so the line is composed from what the server actually stores:
 * who ran it, the outcome and the result summary. A turn with none of those still contributes its
 * seq, because "a step happened here" is itself the context the next hop is missing.
 */
export function renderDelta(turns: ThreadTurn[], maxChars = 8_000): string {
    const lines: string[] = [];
    for (const turn of turns) {
        const who = [turn.workerId, turn.model].filter(Boolean).join(' · ') || 'unknown worker';
        const parts = [who, turn.outcome, turn.resultSummary].filter((part) => part !== null && part !== undefined && String(part).trim() !== '');
        lines.push(`[${turn.seq}] ${parts.join(' — ')}`);
    }
    let text = lines.join('\n\n');
    // Bound the block: a long history must not crowd out the actual request.
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n… (truncated)`;
    return text;
}
