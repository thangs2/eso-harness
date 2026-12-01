/**
 * One parser for `worker.bar` — G-35.
 *
 * The same field carries two different things, and nothing read it that way:
 *
 *   evidence bar  `{ evidence_kind, min_basis }`  (or `{ kind }` alone)
 *     Something the host can collect and verify before the turn runs — a file, an artifact.
 *     → a pre-execution requirement.
 *
 *   metric bar    `{ kind, metric, op, value }`   e.g. { kind: audit, metric: rubric, op: '>=', value: 85 }
 *     A QUALITY threshold measured on the turn's outcome. It cannot exist before the worker runs,
 *     and nothing on disk proves it — only ESO's own score can.
 *     → NOT a pre-execution requirement. Grading it before the turn made a real `fineso` turn
 *       report `cannot-judge` for a rubric it had no way to satisfy yet.
 *
 * Both the snapshot and `deriveDefaultRequirements` read bars through here, so the server and the
 * host cannot disagree about what a worker's bar means.
 */

export type BarKind = 'evidence' | 'metric';

export interface ParsedBarEntry {
    kind: BarKind;
    /** For evidence bars: what to collect. For metric bars: the metric that must be measured. */
    subject: string;
    min_basis: string;
    /** Metric bars only. */
    metric?: string;
    op?: string;
    value?: unknown;
}

/**
 * Basis values a role bar may carry. This is the union of the two vocabularies in play, and taking
 * only one of them silently re-ranked values: `IAM.BASIS_RANK` ranks `strict` (3) above
 * `deterministic`/`full` (2), while requirement bases use `present|retrieved|verified|executed`.
 * A whitelist that omitted `strict` rewrote a `strict` bar into `verified` and changed the verdict.
 */
const BASIS_VALUES = [
    'present', 'retrieved', 'verified', 'executed',
    'strict', 'deterministic', 'full', 'heuristic', 'partial', 'assumption', 'unverified', 'none',
];

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function normalizeBasis(value: unknown, fallback: string): string {
    const candidate = text(value);
    return BASIS_VALUES.includes(candidate) ? candidate : fallback;
}

/**
 * Parse a `worker.bar` value (array, or its JSON string form) into typed entries.
 *
 * A metric bar is recognised by the presence of `metric`; everything else is an evidence bar, with
 * `evidence_kind` preferred over `kind` as the subject. Entries with no usable subject are dropped —
 * an unreadable entry must not become a requirement nobody can satisfy.
 */
export function parseWorkerBar(rawBar: unknown): ParsedBarEntry[] {
    let parsed: unknown = rawBar;
    if (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            return [];
        }
    }
    if (!Array.isArray(parsed)) return [];

    const entries: ParsedBarEntry[] = [];
    for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        const metric = text(entry.metric);
        if (metric) {
            // A quality threshold: the subject is the worker kind it applies to (audit/qc/verify).
            const kindSubject = text(entry.kind) || metric;
            entries.push({
                kind: 'metric',
                subject: kindSubject,
                metric,
                op: text(entry.op) || '>=',
                value: entry.value,
                // Metric bars are judged on ESO's own score, which is a verified basis or nothing.
                min_basis: normalizeBasis(entry.min_basis ?? entry.minBasis, 'verified'),
            });
            continue;
        }
        const subject = text(entry.evidence_kind) || text(entry.kind);
        if (!subject) continue;
        entries.push({
            kind: 'evidence',
            subject,
            min_basis: normalizeBasis(entry.min_basis ?? entry.minBasis, 'verified'),
        });
    }
    return entries;
}
