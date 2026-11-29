import { describe, expect, it } from 'bun:test';
import { DEFAULT_HTTP_TIMEOUT_MS, HttpTimeoutError, fetchWithTimeout } from '../src/http-timeout';
import { evaluateJudgment } from '../src/judgment-client';

/**
 * G-52 — no HTTP call the host makes may hang.
 *
 * Before this, `grep -c AbortSignal host-runtime/src` was 0: the config read, the observation
 * ingest and the judgment gate all waited forever on a control plane that accepted the connection
 * and never answered. That defeated the gate's fail-closed design — it blocks the turn when the call
 * FAILS, and a hang never fails.
 */

/** A fetch that never answers, but honours an abort signal the way a real fetch does. */
function hungFetch(): (url: string, init?: RequestInit) => Promise<Response> {
    return (_url, init) => new Promise<Response>((_resolve, reject) => {
        const signal = (init as { signal?: AbortSignal } | undefined)?.signal;
        if (!signal) return; // no signal ⇒ would hang forever, which is the defect being pinned
        signal.addEventListener('abort', () => {
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            reject(error);
        });
    });
}

describe('G-52 — a hung control plane fails the call instead of hanging the turn', () => {
    it('passes a signal and turns the abort into a typed timeout naming the subsystem', async () => {
        const started = Date.now();
        let caught: unknown = null;
        try {
            await fetchWithTimeout(hungFetch(), 'http://cp.test/x', undefined, 'judgment gate', 40);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(HttpTimeoutError);
        const typed = caught as HttpTimeoutError;
        expect(typed.code).toBe('HTTP_TIMEOUT');
        expect(typed.subsystem).toBe('judgment gate');
        expect(typed.timeoutMs).toBe(40);
        // It returned because of the budget, not because the fetch happened to settle.
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('lets a non-abort failure through untouched, so callers keep their own handling', async () => {
        const refused = () => Promise.reject(new Error('ECONNREFUSED'));
        await expect(fetchWithTimeout(refused as never, 'http://cp.test/x', undefined, 'probe', 1_000))
            .rejects.toThrow('ECONNREFUSED');
    });

    it('a budget of zero disables the ceiling (test-only escape hatch)', async () => {
        let sawSignal: unknown = 'unset';
        const plain = (async (_url: string, init?: RequestInit) => {
            sawSignal = (init as { signal?: unknown } | undefined)?.signal;
            return new Response('{}', { status: 200 });
        }) as never;
        await fetchWithTimeout(plain, 'http://cp.test/x', undefined, 'probe', 0);
        expect(sawSignal).toBeUndefined();
    });

    it('the judgment gate fails closed when the control plane hangs', async () => {
        let caught: unknown = null;
        try {
            await evaluateJudgment({
                baseUrl: 'http://cp.test',
                consumer: 'c',
                fetchImpl: hungFetch(),
                options: { enforcement: 'enforce' },
                // A short budget so the test is fast; the production default is exercised by the
                // first case, which asserts the ceiling exists and is finite.
                timeoutMs: 40,
            });
        } catch (error) {
            caught = error;
        }
        // The gate's caller treats any throw as JUDGMENT_UNAVAILABLE under `enforce`; what matters
        // here is that the call FAILS rather than never returning.
        expect(caught).toBeInstanceOf(HttpTimeoutError);
    });

    it('the default budget is set and finite', () => {
        expect(Number.isFinite(DEFAULT_HTTP_TIMEOUT_MS)).toBe(true);
        expect(DEFAULT_HTTP_TIMEOUT_MS).toBeGreaterThan(0);
    });
});
