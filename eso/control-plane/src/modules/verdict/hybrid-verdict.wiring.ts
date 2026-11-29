import type { CollectorRecord } from '../evidence-collector/evidence-collector.logic.js';
import type { HybridCollector, VerdictOptions } from './verdict.service.js';

/**
 * M2.2 (ESO-641) — S2, the hybrid INJECTION point.
 *
 * `VerdictService` takes a `HybridCollector` through its options; this module is the one place that
 * turns a concrete evidence collector into that structural interface, so a construction site
 * (`RequestService`, `ReceiptService`) can wire the hybrid without importing the collector module
 * or knowing its method surface.
 *
 *   off by default      — no collector ⇒ `hybridOptions()` returns `{}`, the verdict service keeps
 *                         its no-collector branch, and the stored row is byte-identical to the base
 *                         verdict (INV-HY-7). "Absent" is never spelled as a collector that saw
 *                         nothing: there is simply no key.
 *   structural, not a singleton — the collector is passed in. This file imports TYPES only, so it
 *                         adds no runtime edge (and no cycle) between the collector and the verdict.
 *   no default decidedBy — this file never supplies one. Whether primitives were consulted is
 *                         decided inside `VerdictService.compute()` and recorded only when they
 *                         actually were (INV-HY-8); defaulting here would forge a fact.
 *
 * A hosted site wires it as:
 *
 *   new VerdictService(store, hybridOptions({ collector: new EvidenceCollectorService(store, ingest) }))
 *
 * It IS called, from the one place that composes the server: `server.ts` builds a single
 * `verdictService` with a collector and passes that SAME instance to both `ReceiptService` and
 * `RequestService` (ESO-645). Passing `undefined` to either would let that service build its own
 * collector-less `VerdictService` — two answers to one question (G-37).
 */

/**
 * What this module needs from a collector to hand the verdict service a `HybridCollector`: exactly
 * the same one method, with `opts` optional. `EvidenceCollectorService.collectTurn` satisfies it
 * structurally (its `opts` defaults to `{}`), so no adapter or cast is required.
 */
export type HybridCollectorSource = {
    collectTurn(
        consumerId: string,
        traceId: string,
        opts?: { observations?: unknown[]; limit?: number },
    ): Promise<{ record: CollectorRecord; result?: unknown }>;
};

export interface HybridWiringInput {
    /** The collector to consult. `undefined`/`null` ⇒ the hybrid stays OFF. */
    collector?: HybridCollectorSource | null;
    /**
     * Reports a collector failure. The hybrid never rethrows one — a failed collection is a missing
     * observation and the claim verdict is persisted unchanged — so this is an observer, not a gate.
     */
    onHybridError?: (error: unknown) => void;
}

/** A collector is usable only if it actually offers `collectTurn` as a function. */
function isCollector(value: HybridCollectorSource | null | undefined): value is HybridCollectorSource {
    return !!value && typeof value.collectTurn === 'function';
}

/**
 * Turn a concrete collector into the structural `HybridCollector` the verdict service expects.
 *
 * Returns `null` when there is no usable collector, so the caller can decide what "off" means for
 * it (the verdict service treats `null` and "no option" identically).
 */
export function hybridCollector(
    collector: HybridCollectorSource | null | undefined,
): HybridCollector | null {
    if (!isCollector(collector)) return null;
    return {
        // Delegation, not re-implementation: the call is forwarded verbatim (same window, same
        // limit) so the hybrid reads exactly what the caller handed the collector.
        collectTurn: (consumerId, traceId, opts) => collector.collectTurn(consumerId, traceId, opts),
    };
}

/**
 * The `VerdictOptions` a construction site passes as the verdict service's second argument.
 *
 * No collector ⇒ `{}` — no `collector` key and no `onHybridError` key, i.e. the default the service
 * already had, so the request path is byte-identical (INV-HY-7). The error reporter is forwarded
 * only when one was supplied and a collector is actually wired; a reporter with nothing to report
 * from would be a key that did nothing.
 */
export function hybridOptions(input: HybridWiringInput | null | undefined): VerdictOptions {
    const collector = hybridCollector(input?.collector);
    if (!collector) return {};
    const options: VerdictOptions = { collector };
    if (typeof input?.onHybridError === 'function') options.onHybridError = input.onHybridError;
    return options;
}
