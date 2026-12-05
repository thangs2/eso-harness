/**
 * W-JEV-6b — `buildJevState()`: what the host hands System 1, in two modes (`38` v2.1.0 §5).
 *
 * `INV-JEV-4` is the whole design:
 *
 *   state.fast     0 CLI spawn, 0 network I/O of its own — the default, because a System-1 call
 *                  that has to run `codegraph` first costs MORE than the recon it is supposed to
 *                  save. `host-runtime/src` has no graph client at all (grep = 0 hits), so any
 *                  "enriched" data must be something this turn already paid for.
 *
 *   state.enriched reads only what the turn already holds: `retrieved` (knowledge-retrieve),
 *   `collected` (answer-collector) and the requirements (`RequirementTarget`). It never re-reads.
 *
 * No `empirical_history`: pass rates and past latencies belong to the observatory, and feeding them
 * back into the decision would be the `28:33` "derive one step from another" error.
 */
import type { JevPackInput } from './packs';
import type { ReconTool } from './packs';

export type JevStateMode = 'fast' | 'enriched';

/** Truncation budget for `state.enriched`. ~6–8 KB before JSON escaping. */
export const STATE_ENRICHED_CHARS = 6_000;

export interface JevStateInput {
    mode?: JevStateMode;
    /** The user's request, ALREADY redacted (the caller owns redaction). */
    query: string;
    /** Law files the host loaded this turn, e.g. `['AGENTS.md']`. */
    lawRefs?: string[];
    /** Recon tools this host actually has; `recon_plan` may name nothing else. */
    tools?: readonly ReconTool[];
    /** Contents of the law files, for `risk_guard` boundary context (fast can carry this). */
    boundaries?: string[];
    /** What the host is about to let System 2 do — the honest description available at Step 2. */
    action?: string;
    /** Already-retrieved knowledge block text (from `retrieveKnowledge`). */
    retrievedBlock?: string;
    /** Subjects/paths collected for the judgment gate this turn. */
    collectedSubjects?: string[];
}

export interface JevState {
    mode: JevStateMode;
    /** Exactly what is handed to `evaluateJev({ pack })`. */
    pack: JevPackInput;
    /** Diagnostics only — never sent. */
    chars: number;
    truncated: boolean;
}

function clip(values: readonly string[], budget: number): string[] {
    const out: string[] = [];
    let used = 0;
    for (const value of values) {
        const text = String(value ?? '').trim();
        if (!text) continue;
        if (used + text.length + 1 > budget) {
            const room = budget - used - 1;
            if (room > 40) out.push(`${text.slice(0, room)}…`);
            break;
        }
        out.push(text);
        used += text.length + 1;
    }
    return out;
}

/**
 * Build the System-1 request state.
 *
 * `fast` carries the query and the law refs and nothing else — that is the whole point: the call
 * stays a single small round trip. `enriched` additionally folds in the already-paid-for context,
 * cut to a budget so the request cannot grow unbounded.
 */
export function buildJevState(input: JevStateInput): JevState {
    const mode: JevStateMode = input.mode === 'enriched' ? 'enriched' : 'fast';
    const base: JevPackInput = {
        query: input.query,
        lawRefs: input.lawRefs ?? [],
        ...(input.tools ? { tools: input.tools } : {}),
        ...(input.boundaries && input.boundaries.length > 0 ? { boundaries: input.boundaries } : {}),
        ...(input.action && input.action.trim() ? { action: input.action.trim() } : {}),
    };

    if (mode === 'fast') {
        const pack: JevPackInput = { ...base };
        return { mode, pack, chars: JSON.stringify(pack).length, truncated: false };
    }

    // Enriched: only data this turn already produced. No fetch, no spawn.
    const subjects = input.collectedSubjects ?? [];
    const retrieved = (input.retrievedBlock ?? '').trim();
    const known = [...subjects, ...(retrieved ? [retrieved] : [])];
    const budget = STATE_ENRICHED_CHARS - JSON.stringify(base).length;
    const kept = clip(known, Math.max(0, budget));
    const truncated = kept.length < known.filter((v) => String(v ?? '').trim()).length;

    const pack: JevPackInput = {
        ...base,
        // The pack has no free "context" field on purpose: context belongs in `instructions`, and
        // the client composes it from `query`. Enrichment therefore rides on the query itself,
        // which keeps the API contract at two fields (`instructions`, `criteria`).
        query: kept.length > 0
            ? `${input.query}\n\nContext already gathered this turn (do not ask for it again):\n${kept.join('\n')}`
            : input.query,
    };
    return { mode, pack, chars: JSON.stringify(pack).length, truncated };
}
