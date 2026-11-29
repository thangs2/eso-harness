import { derivedLevelOf, type DerivedLevel } from '../evidence-collector/collector-shadow.logic.js';
import type { ClaimPrimitive, CollectorRecord } from '../evidence-collector/evidence-collector.logic.js';
import type { TurnVerdictGap, TurnVerdictLevel } from '../../platform/registry/types.js';

/**
 * M2.2 (ESO-641) S1 — the HYBRID turn verdict.
 *
 * `adjudicate()` trusts one source: the host's own claim (`decision.recorded.evidence.jev` and the
 * contract observations that surround it). The evidence collector observes the same turn for
 * itself and can prove PRESENCE of evidence (`none | partial | verified`) — it can never prove the
 * ABSENCE of risk. The combination is therefore ASYMMETRIC and the policy is PINNED, not learned:
 *
 *   claim     primitives        verdict     decidedBy      gap
 *   deny      (any)             deny        claim/both     PRIMITIVES_REFUTE_DENY when contradicted
 *   allow     verified          allow       both           —
 *   allow     partial           partial     both           EVIDENCE_CLAIMED_UNPROVEN
 *   allow     none              partial     both           EVIDENCE_CLAIMED_UNPROVEN
 *   allow     window degraded   partial     both           VERDICT_CLAIM_UNCHECKABLE
 *   unknown   (any)             unknown     claim/both     — (never upgraded)
 *   partial   (any)             partial     claim/both     —
 *   (silent)  none              unknown     claim          HOST_SILENT (adjudicate's own behaviour)
 *   (silent)  partial/verified  partial     both           HOST_SILENT
 *
 * Invariants (each is proven by a named test in `test/verdict.test.ts`):
 *   INV-HY-1  no upgrade by silence — a missing claim is never turned into `allow`.
 *   INV-HY-2  no deny overturn — a contradicting primitive adds a GAP, the level stays `deny`.
 *   INV-HY-3  primitives may only DEMOTE an `allow`; nothing is ever promoted.
 *   INV-HY-4  the result names `decidedBy` when the caller consulted primitives.
 *   INV-HY-5  a degraded observation window never yields `allow`.
 *   INV-HY-6  identical input ⇒ identical output (total, no clock, no I/O, sorted gaps).
 *   INV-HY-8  `decidedBy` is written ONLY when primitives were actually consulted.
 *
 * This module is PURE: no fs, no crypto, no clock, no store, no imports beyond types and the pure
 * `derivedLevelOf` mapping. It re-decides nothing `adjudicate()` already decided — it reads the
 * claim verdict's `level`, reads the record's derived level, and applies the table above.
 */

/**
 * How the level was decided. `'claim'` means primitives were consulted and the claim won;
 * `'both'` means primitives were consulted and confirmed or altered it; ABSENT means primitives
 * were never consulted at all — a different fact from "the claim was consulted and agreed with".
 */
/**
 * The deciders the hybrid can actually name.
 *
 * `'primitives'` is deliberately ABSENT. Primitives can only DEMOTE (INV-HY-3) or confirm a claim that
 * already decided — they never decide a level on their own, so a verdict whose level was set by
 * primitives alone cannot occur. Listing it here would advertise a value the code can never emit;
 * if a future rule lets primitives decide, add it then, together with the rule and its test.
 */
export const HYBRID_DECIDERS = ['claim', 'both'] as const;
export type HybridDecidedBy = (typeof HYBRID_DECIDERS)[number];

/**
 * The three gaps the hybrid can add. They live in the VERDICT gap vocabulary (`code/what/
 * consequence`), which is deliberately a different list from the collector's disagreement
 * vocabulary: the collector's `CLAIM_UNCHECKABLE` says the comparison could not be made, this
 * `VERDICT_CLAIM_UNCHECKABLE` says the verdict could not be checked. One identifier must never
 * appear in both lists.
 */
export const HYBRID_VERDICT_GAPS: Readonly<Record<string, Readonly<TurnVerdictGap>>> = Object.freeze({
    PRIMITIVES_REFUTE_DENY: Object.freeze({
        code: 'PRIMITIVES_REFUTE_DENY',
        what: 'the host denies the turn while the observed primitives show evidence ESO could sustain',
        consequence: 'the denial is not supported by what ESO observed; the deny level is kept and the contradiction is named',
    }),
    EVIDENCE_CLAIMED_UNPROVEN: Object.freeze({
        code: 'EVIDENCE_CLAIMED_UNPROVEN',
        what: 'the host claims allow while the observed primitives do not reach a verified level',
        consequence: 'the allow cannot be sustained: absence of risk is unprovable, presence of proof was not observed',
    }),
    VERDICT_CLAIM_UNCHECKABLE: Object.freeze({
        code: 'VERDICT_CLAIM_UNCHECKABLE',
        what: 'the observation window was clipped (degraded), so absent primitives may be unseen rows',
        consequence: 'an allow cannot rest on a window that may have missed the proof',
    }),
});

/**
 * What the caller knows about the collector's run. Supplied, never inferred:
 *   `consulted` — primitives were actually consulted for this turn (a collector ran and produced a
 *                 record). `false` ⇒ the hybrid is a pass-through and `decidedBy` stays absent
 *                 (INV-HY-8).
 *   `degraded`  — the observation window was clipped (INV-EVCO-21 / INV-EVCO-04). A degraded window
 *                 never yields `allow` (INV-HY-5), even when a record somehow derived `verified`.
 */
export interface HybridOutcome {
    degraded: boolean;
    consulted: boolean;
}

/** The claim verdict `hybridize` reads. Only the fields the table needs — never re-adjudicated. */
export interface HybridClaimInput {
    level: TurnVerdictLevel;
    gaps: ReadonlyArray<TurnVerdictGap>;
}

/** Why the hybrid produced the level it produced — an audit string, never parsed by policy. */
export type HybridReason =
    | 'NO_PRIMITIVES_CONSULTED'
    | 'CLAIM_ALLOW_CONFIRMED'
    | 'CLAIM_ALLOW_UNPROVEN'
    | 'CLAIM_ALLOW_UNCHECKABLE'
    | 'CLAIM_DENY_CONFIRMED'
    | 'CLAIM_DENY_REFUTED'
    | 'CLAIM_SILENT_WITH_PRIMITIVES'
    | 'CLAIM_LEVEL_KEPT';

export interface HybridResult {
    level: TurnVerdictLevel;
    gaps: TurnVerdictGap[];
    /** Present ONLY when primitives were consulted (INV-HY-8). */
    decidedBy?: HybridDecidedBy;
    /**
     * True iff primitives were consulted and the hybrid itself moved something: the level differs
     * from the claim verdict's, or a hybrid gap was added. A pass-through is always `false`.
     */
    changed: boolean;
    reason: HybridReason;
}

/**
 * A real record, not an array or another exotic object.
 *
 * `typeof [] === 'object'`, so a guard written as `typeof record === 'object'` treats an array as a
 * consulted record and lets `[]` demote an `allow` and stamp `decidedBy: 'both'`. Safety held (it can
 * never promote), but a malformed input must not decide anything: an array is not a record.
 */
export function isRecord(value: unknown): value is CollectorRecord {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A defensive, order-stable copy of the claim's gaps: the hybrid never mutates its input.
 *
 * P4: entries that are not objects are DROPPED. A spread of `null`/`7` would produce `{}`, putting a
 * gap with no code into the verdict — a fabricated entry is worse than a missing one, and a gap with
 * no code cannot be explained to the reader.
 */
function copyGaps(gaps: ReadonlyArray<TurnVerdictGap> | undefined): TurnVerdictGap[] {
    return (Array.isArray(gaps) ? gaps : [])
        .filter((gap): gap is TurnVerdictGap => !!gap && typeof gap === 'object' && !Array.isArray(gap))
        .map((gap) => ({ ...gap }));
}

function hybridGap(code: keyof typeof HYBRID_VERDICT_GAPS): TurnVerdictGap {
    return { ...HYBRID_VERDICT_GAPS[code] };
}

/**
 * Append `extra` after `base`, dropping any entry whose `code` `base` already carries.
 *
 * Deterministic ordering (INV-HY-6) is what this buys: adjudicate's gaps keep the order the rules
 * produced them in, and every hybrid gap lands in ONE fixed order — the arguments are passed in
 * that order by the single call site below.
 */
function appendGaps(base: TurnVerdictGap[], extra: ReadonlyArray<TurnVerdictGap>): TurnVerdictGap[] {
    const seen = new Set(base.map((gap) => gap.code));
    const merged = [...base];
    for (const gap of extra) {
        if (seen.has(gap.code)) continue;
        seen.add(gap.code);
        merged.push({ ...gap });
    }
    return merged;
}

/**
 * The claim is ABSENT only when `adjudicate` itself says so, by carrying the `HOST_SILENT` gap.
 *
 * This used to also treat "the record has no settled `jev`" as silence. That was wrong, and it broke
 * INV-HY-3 in a way no test covered: a host that STATES `unknown` (a `decision.recorded` row with a
 * real basis but no `jev`) has said something clear, yet the missing `jev` made it look silent, and a
 * turn with observed primitives was promoted `unknown` → `partial`. "Not stated" and "stated as
 * unknown" are the two sides the whole table turns on (rows 6 vs 9), so silence must be read from the
 * one place that actually decides it — the claim verdict's own gap — never inferred from a missing
 * field. Primitives may confirm or demote; they may not promote (INV-HY-3).
 */
function claimIsSilent(claim: HybridClaimInput): boolean {
    return claim.gaps.some((gap) => gap?.code === 'HOST_SILENT');
}

/**
 * Apply the pinned asymmetry table to a claim verdict.
 *
 * Total: a `null` record, a malformed record or a missing outcome all fall back to the
 * pass-through — the claim verdict is returned unchanged, with NO `decidedBy`, which is EXACTLY
 * today's behaviour (INV-HY-7 / INV-HY-8). Nothing here can throw for host data.
 */
export function hybridize(
    claimVerdict: HybridClaimInput,
    record: CollectorRecord | null | undefined,
    outcome: HybridOutcome | null | undefined,
): HybridResult {
    const claim: HybridClaimInput = claimVerdict ?? { level: 'unknown', gaps: [] };
    const base = copyGaps(claim.gaps);
    const claimLevel: TurnVerdictLevel = claim.level;

    const consulted = outcome?.consulted === true && isRecord(record);
    if (!consulted) return { level: claimLevel, gaps: base, changed: false, reason: 'NO_PRIMITIVES_CONSULTED' };

    let derived: DerivedLevel;
    try {
        derived = derivedLevelOf(record as CollectorRecord);
    } catch {
        // A record whose shape defeats the mapping proves nothing: keep the claim, decide nothing.
        return { level: claimLevel, gaps: base, changed: false, reason: 'NO_PRIMITIVES_CONSULTED' };
    }
    const degraded = outcome?.degraded === true;

    switch (claimLevel) {
        // Row 1 — deny: never overturned. Only a contradiction is named (INV-HY-2).
        case 'deny': {
            const refuted = derived === 'verified' && !degraded;
            const gaps = refuted ? appendGaps(base, [hybridGap('PRIMITIVES_REFUTE_DENY')]) : base;
            return {
                level: 'deny',
                gaps,
                decidedBy: 'claim',
                changed: gaps.length !== base.length,
                reason: refuted ? 'CLAIM_DENY_REFUTED' : 'CLAIM_DENY_CONFIRMED',
            };
        }

        // Row 2–5 — allow: the only level primitives may DEMOTE (INV-HY-3).
        case 'allow': {
            // INV-HY-5: a clipped window never sustains an allow, whatever the record derived.
            if (degraded) {
                return {
                    level: 'partial',
                    gaps: appendGaps(base, [hybridGap('VERDICT_CLAIM_UNCHECKABLE')]),
                    decidedBy: 'both',
                    changed: true,
                    reason: 'CLAIM_ALLOW_UNCHECKABLE',
                };
            }
            if (derived === 'verified') {
                return { level: 'allow', gaps: base, decidedBy: 'both', changed: false, reason: 'CLAIM_ALLOW_CONFIRMED' };
            }
            // `partial` and `none` alike: the claim cites evidence the primitives did not prove.
            return {
                level: 'partial',
                gaps: appendGaps(base, [hybridGap('EVIDENCE_CLAIMED_UNPROVEN')]),
                decidedBy: 'both',
                changed: true,
                reason: 'CLAIM_ALLOW_UNPROVEN',
            };
        }

        // Row 7 — partial: its own level already; primitives cannot raise or lower it.
        case 'partial':
            return { level: 'partial', gaps: base, decidedBy: 'claim', changed: false, reason: 'CLAIM_LEVEL_KEPT' };

        // Rows 6, 8 and 9 — all three reach out as `unknown`, and which one it is turns on whether
        // the host stated anything at all: a silence (no decision.recorded, or a record with no
        // settled jev) is row 8/9 and is NEVER graded `allow` (INV-HY-1); a stated `unknown` is
        // row 6 and is never upgraded (INV-HY-3).
        case 'unknown': {
            const silent = claimIsSilent({ level: claimLevel, gaps: base });
            // `none` proves nothing about the risk: the claim verdict stands, exactly.
            if (derived === 'none') {
                return { level: 'unknown', gaps: base, decidedBy: 'claim', changed: false, reason: 'CLAIM_LEVEL_KEPT' };
            }
            if (!silent) {
                // Row 6: the host said `unknown`; observed primitives cannot upgrade a stated unknown.
                return { level: 'unknown', gaps: base, decidedBy: 'claim', changed: false, reason: 'CLAIM_LEVEL_KEPT' };
            }
            // Row 9: primitives exist, so the turn is provably partial — never allow.
            return { level: 'partial', gaps: base, decidedBy: 'both', changed: true, reason: 'CLAIM_SILENT_WITH_PRIMITIVES' };
        }
    }

    // Not one of the four claim levels: keep the claim verdict as it stands.
    return { level: claimLevel, gaps: base, changed: false, reason: 'NO_PRIMITIVES_CONSULTED' };
}
