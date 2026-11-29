/**
 * G-52 — every HTTP call the host makes passes through here, so none of them can hang.
 *
 * The host talks to the control plane in three places (config snapshot, observation ingest,
 * judgment gate) plus one CLI command. None of them had a timeout: `grep AbortSignal` across
 * `host-runtime/src` returned zero. That is worse than it sounds, because the judgment gate is
 * FAIL-CLOSED — it blocks the turn with `JUDGMENT_UNAVAILABLE` when the call fails. A control plane
 * that ACCEPTS the connection and never answers produces no failure at all: `fetch` waits forever,
 * the catch never runs, and the turn is a zombie. Measured before the fix: an injected fetch that
 * never settles left `evaluateJudgment` pending with no bound.
 *
 * The adapter path already worked this way (`--timeout-ms`, `adapters/types.ts:126` kills the child
 * on a timer); the network path simply never got the same treatment.
 *
 * Two things this module deliberately does NOT do:
 *   - it does not retry. A retry policy belongs to the caller, and the observation client already
 *     has its own buffer-and-retry for the offline case.
 *   - it does not swallow the abort. A timed-out call must surface as an error, so the gate's
 *     fail-closed branch can act on it. `AbortError` is converted to a typed error naming the
 *     subsystem and the budget, because "The operation was aborted" tells an operator nothing.
 */

/**
 * Default budget for one HTTP round trip, in milliseconds.
 *
 * Five seconds is chosen against what these calls actually do: read a config snapshot, append a small
 * observation, ask for a sufficiency verdict. All are local-sidecar work; a healthy control plane
 * answers in single-digit milliseconds. A call that has not answered in five seconds is not slow, it
 * is stuck — and waiting longer only extends the zombie window. Callers may override per client.
 */
export const DEFAULT_HTTP_TIMEOUT_MS = 5_000;

/** What a timed-out call throws. Typed so a caller can tell it from a network or HTTP failure. */
export class HttpTimeoutError extends Error {
    readonly code = 'HTTP_TIMEOUT';

    constructor(
        readonly subsystem: string,
        readonly timeoutMs: number,
    ) {
        super(`${subsystem} did not answer within ${timeoutMs} ms`);
        this.name = 'HttpTimeoutError';
    }
}

/** True when the value is an abort caused by our own timeout (as opposed to a caller's abort). */
function isAbortError(error: unknown): boolean {
    return Boolean(error) && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError';
}

/**
 * Run one fetch with a hard ceiling.
 *
 * `timeoutMs` at or below zero disables the ceiling — used only by tests that need to model a hung
 * server, and by any future caller that genuinely wants to wait. Everything else gets a timer.
 */
export async function fetchWithTimeout(
    fetcher: (url: string, init?: RequestInit) => Promise<Response>,
    url: string,
    init: RequestInit | undefined,
    subsystem: string,
    timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS,
): Promise<Response> {
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : 0;
    if (budget === 0) return fetcher(url, init);

    const signal = AbortSignal.timeout(budget);
    try {
        return await fetcher(url, { ...(init ?? {}), signal });
    } catch (error) {
        // An abort we caused becomes a typed timeout; anything else (DNS, refused, reset) passes
        // through untouched so the caller's own handling is unchanged.
        if (isAbortError(error) && signal.aborted) throw new HttpTimeoutError(subsystem, budget);
        throw error;
    }
}
