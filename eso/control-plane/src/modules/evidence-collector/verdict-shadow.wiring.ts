import type { CollectTurnOptions } from './evidence-collector.service.js';
import type { CollectorRecord } from './evidence-collector.logic.js';

/**
 * M2.1 (ESO-640) — S3, the SHADOW attach point.
 *
 * The collector observes the same turn the verdict was just computed from and records what it saw.
 * It is a shadow: it never contributes a field, an error or a re-read to the verdict path.
 *
 *   off by default      — with no collector the store is never read and no envelope can exist
 *                         (INV-EVCO-25). An absent dependency is a no-op, not a "collector that
 *                         saw nothing".
 *   once per turn       — one observation window per turn (INV-EVCO-24). The window the verdict
 *                         was computed from is handed to the collector as `opts.observations`
 *                         (`VerdictReport.rows`), so the attach point performs no second
 *                         `listObservations` for the same trace.
 *   verdict untouched   — the collector's record is persisted, and nothing else: it is not merged
 *                         into the verdict, and the verdict object handed in is never mutated
 *                         (INV-EVCO-22).
 *   failure is silent   — a throw, a rejection or a difference is logged through `onError` and
 *                         swallowed. The verdict already computed is returned unchanged and the
 *                         stored row is untouched (INV-EVCO-23).
 *
 * The record is NOT re-derived here: S2's `collectTurn` builds it (`collectTurnPrimitives` +
 * `compareToClaim`), and its envelope id is S2's UUID projection `envelopeEventId` — the same id
 * it ingests under — so the persisted record and the ledger entry name the same event (D-118).
 */

/** What the collector must offer the attach point — injected, never imported as a singleton. */
export interface VerdictShadowCollector {
    collectTurn(
        consumerId: string,
        traceId: string,
        opts?: CollectTurnOptions,
    ): Promise<{ record: CollectorRecord; result?: unknown }>;
}

/** How a shadow turn is reported. Every field is evidence for a human, never an input to a verdict. */
export interface ShadowReport {
    /** True iff the collector was asked to run at all (a collector is injected). */
    attempted: boolean;
    /** True iff the run finished and its record was persisted. */
    persisted: boolean;
    /** Disagreements between the collector's record and the host's claim — the record's own list. */
    disagreement: ReadonlyArray<string>;
    /** Set only when the run threw; the attach point never rethrows it. */
    error: string | null;
}

/** The result of attaching the collector: the verdict, byte-for-byte the one computed. */
export interface ShadowAttachResult {
    verdict: unknown;
    shadow: ShadowReport;
}

/**
 * The verdict's own read, handed over so the collector re-reads nothing (INV-EVCO-24).
 *
 * `rows` MUST be `VerdictReport.rows` — the window the verdict was COMPUTED from. It is typed
 * read-only and is never re-queried here: a second `listObservations` would shadow a window that
 * may differ from the adjudicated one (the store is newest-first, so a row written between the two
 * reads pushes the turn's own rows out).
 */
export interface ShadowObservations {
    rows: ReadonlyArray<unknown>;
    limit: number;
}

export interface VerdictShadowOptions {
    /** The injected collector. `undefined`/`null` ⇒ the attach point is a pure no-op. */
    collector?: VerdictShadowCollector | null;
    /**
     * The verdict's observation window (`VerdictReport.rows`), so the shadow does not query the
     * store a second time. Absent ⇒ the collector reads the store itself, which is NOT the
     * adjudicated window; a caller that computed a verdict should always pass it.
     */
    observations?: ShadowObservations;
    /** Stable clock reading for a byte-identical replay; defaults to "now" inside S2. */
    collectedAt?: string;
    /** Called with the report once the run settles. Defaults to a no-op. */
    onReport?: (report: ShadowReport) => void;
    /** Replaced in tests to assert that a failure is observable in logs only. */
    logger?: { warn: (message: string) => void };
}

function errorText(error: unknown): string {
    if (error instanceof Error) return `${error.name}: ${error.message}`;
    return String(error);
}

/**
 * R1 (QC-2): the window is handed over as COPIES, not the caller's live rows.
 *
 * A shallow `.map((row) => row)` shares the row objects, so a collector that mutates what it receives
 * rewrites `VerdictReport.rows` in place — no verdict impact (the verdict is computed and persisted
 * first), but any later reader of the report would see collector-mutated data. `structuredClone` is a
 * runtime builtin with no import, so this file still adds no dependency. Rows that cannot be cloned
 * (functions, exotic host objects) fall back to the original, because losing the window would be worse
 * than sharing it.
 */
function defensiveRows<T>(rows: ReadonlyArray<T>): T[] {
    return rows.map((row) => {
        try {
            return structuredClone(row);
        } catch {
            return row;
        }
    });
}

function disagreementCodes(record: CollectorRecord | null | undefined): string[] {
    const list = Array.isArray(record?.disagreement) ? record.disagreement : [];
    return list
        .map((item) => (item && typeof item === 'object' ? String((item as { code?: unknown }).code ?? '') : ''))
        .filter((code) => code.length > 0);
}

/**
 * Attach the collector to a verdict that has already been computed and persisted.
 *
 * Returns the verdict it was given — the same reference, unmodified. Everything the collector
 * does happens beside it and inside a `try`: a failed shadow is a missing observation, never a
 * failed request.
 */
export async function attachVerdictShadow(
    consumerId: string,
    traceId: string,
    verdict: unknown,
    options: VerdictShadowOptions = {},
): Promise<ShadowAttachResult> {
    const collector = options.collector ?? null;
    // INV-EVCO-25: no collector ⇒ nothing is read, nothing is ingested, nothing is logged.
    if (!collector) return { verdict, shadow: { attempted: false, persisted: false, disagreement: [], error: null } };

    const logger = options.logger ?? { warn: () => {} };
    let report: ShadowReport = { attempted: true, persisted: false, disagreement: [], error: null };
    try {
        // N-1: an EMPTY window is not a window. `VerdictReport.rows` is `[]` on the stored-verdict
        // short-circuit (a retried/repeated request), and handing that to the collector would
        // produce an honest-looking record saying "this turn had no primitives" — silence read as
        // evidence, the exact failure INV-EVCO-26 exists to prevent. Refuse it: no window, no claim.
        if (options.observations && options.observations.rows.length === 0) {
            report = { attempted: false, persisted: false, disagreement: [], error: 'NO_OBSERVATION_WINDOW' };
        } else if (options.observations && options.observations.rows.length > options.observations.limit) {
            // N-2: `limit` and `rows` describe ONE read. A caller that hands over more rows than the
            // limit they claim cannot be right about either, and a wrong pair fabricates `degraded`.
            report = { attempted: false, persisted: false, disagreement: [], error: 'INCONSISTENT_OBSERVATION_WINDOW' };
        } else {
            // The window travels by value: the attach point cannot hand the collector a live reference
            // into the report, and a collector that mutates what it was given cannot reach the verdict.
            const opts: CollectTurnOptions = {
                observations: options.observations ? defensiveRows(options.observations.rows) : undefined,
            };
            if (options.observations) opts.limit = options.observations.limit;
            if (typeof options.collectedAt === 'string') opts.collectedAt = options.collectedAt;

            const collected = await collector.collectTurn(consumerId, traceId, opts);
            report = {
                attempted: true,
                persisted: true,
                disagreement: disagreementCodes(collected?.record),
                error: null,
            };
        }
    } catch (error) {
        // INV-EVCO-23: a shadow failure is observable in logs and vanishes from the response. The
        // log call itself is guarded too — a logger that throws must not become the shadow's error.
        report = { attempted: true, persisted: false, disagreement: [], error: errorText(error) };
        try {
            logger.warn(`evidence-collector shadow failed for ${consumerId}/${traceId}: ${errorText(error)}`);
        } catch {
            // Nothing left to report to; the verdict is already computed and persisted.
        }
    }

    try {
        options.onReport?.(report);
    } catch (error) {
        try {
            logger.warn(`evidence-collector shadow report hook failed: ${errorText(error)}`);
        } catch {
            // Same: the report hook is an observer, never a gate on the verdict.
        }
    }
    return { verdict, shadow: report };
}
