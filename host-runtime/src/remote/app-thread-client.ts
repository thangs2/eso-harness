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

export interface ThreadTurn {
    seq: number;
    role: string;
    content: string;
    createdAt?: string;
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

    /** Idempotent upsert: must run before the first turn or the post is a 404. */
    async upsertThread(threadId: string, meta: { traceId?: string; runtimeKey?: string } = {}): Promise<void> {
        await this.call(this.url(threadId), { method: 'PUT', body: JSON.stringify(meta) });
    }

    /** Turns with `seq > afterSeq`, ascending. */
    async listTurns(threadId: string, afterSeq = 0): Promise<ThreadTurn[]> {
        const body = await this.call(this.url(threadId, `/turns?afterSeq=${encodeURIComponent(String(afterSeq))}`), { method: 'GET' });
        const items = Array.isArray(body?.items) ? body.items : [];
        return items.map((item: any) => ({
            seq: Number(item.seq),
            role: String(item.role ?? 'unknown'),
            content: String(item.content ?? ''),
            ...(item.createdAt ? { createdAt: String(item.createdAt) } : {}),
        }));
    }

    /**
     * Append a turn. `201` is a new turn; `200` means `(threadId, seq)` was already stored, which is
     * the normal outcome of a replayed step and is not an error.
     */
    async appendTurn(threadId: string, turn: { seq: number; role: string; content: string }): Promise<{ created: boolean }> {
        const body = await this.call(this.url(threadId, '/turns'), { method: 'POST', body: JSON.stringify(turn) });
        return { created: body?.created !== false };
    }
}

/** Render turns for the `## Prior turns (delta)` block. Deterministic: same turns ⇒ same text. */
export function renderDelta(turns: ThreadTurn[], maxChars = 8_000): string {
    const lines: string[] = [];
    for (const turn of turns) {
        const content = String(turn.content ?? '').trim();
        if (!content) continue;
        lines.push(`[${turn.seq}] ${turn.role}: ${content}`);
    }
    let text = lines.join('\n\n');
    // Bound the block: a long history must not crowd out the actual request.
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n… (truncated)`;
    return text;
}
