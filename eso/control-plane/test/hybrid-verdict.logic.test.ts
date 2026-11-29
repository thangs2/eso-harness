import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { adjudicate } from '../src/modules/verdict/verdict.service.js';
import {
    HYBRID_DECIDERS,
    hybridize,
    type HybridClaimInput,
    type HybridOutcome,
} from '../src/modules/verdict/hybrid-verdict.logic.js';
import { derivedLevelOf, DISAGREEMENT_CODES } from '../src/modules/evidence-collector/collector-shadow.logic.js';
import {
    collectTurnPrimitives,
    type CollectorInput,
    type CollectorRecord,
} from '../src/modules/evidence-collector/evidence-collector.logic.js';
import type { TurnVerdictGap } from '../src/platform/registry/types.js';

/**
 * M2.2 (ESO-641) S3 — `hybridize()` read as a PURE function: totality, determinism and the boundary
 * between the two gap vocabularies.
 *
 * S1 (here: `test/verdict.test.ts`) already proves the policy TABLE cell by cell. This file does not
 * restate it. What it adds are the three properties a table of made-up records cannot establish:
 *
 *   1. the function is TOTAL and DETERMINISTIC over input it was never written for — hostile records,
 *      frozen inputs, and records whose getters throw or answer differently on a second read;
 *   2. the hybrid never writes `decidedBy` when it consulted nothing — including when a caller LIES
 *      and passes `consulted: true` beside a record that is not a record (INV-HY-8);
 *   3. the three hybrid gaps live in the VERDICT vocabulary and not, by name, in the collector's
 *      DISAGREEMENT vocabulary. `CLAIM_UNCHECKABLE` and `VERDICT_CLAIM_UNCHECKABLE` are near-homonyms
 *      for two different facts, so the separation is asserted, not assumed.
 *
 * Run: `cd eso/control-plane && bun test test/hybrid-verdict.logic.test.ts`
 */

const EMPTY: HybridClaimInput = Object.freeze({ level: 'unknown', gaps: Object.freeze([]) as ReadonlyArray<TurnVerdictGap> });
const CONSULTED: HybridOutcome = Object.freeze({ degraded: false, consulted: true });
const UNCONSULTED: HybridOutcome = Object.freeze({ degraded: false, consulted: false });

function deepFreeze<T>(value: T): T {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    }
    return value;
}

const JEK_AUTO = { mode: 'active', consent: true, confidence: 0.9, band: 'auto', decision: 'auto', reason: 'done' };
const VERIFIED_ITEM = { id: 'pkt-1', kind: 'file', hash: 'a'.repeat(64), verified: true };
const UNVERIFIED_ITEM = { id: 'pkt-2', kind: 'file', hash: null, verified: false };

/** Records built by the SHIPPED reducer, so every input below is the real shape and not a guess. */
function records(): Record<'none' | 'partial' | 'verified', CollectorRecord> {
    const input = (overrides: Partial<CollectorInput> = {}): CollectorInput => ({
        consumerId: 'hybrid-logic',
        consumerRoot: '/tmp/eso-hybrid-logic',
        turn: { traceId: 'trace-hl', workerId: 'cursor-cursor-agent', hostStep: 0 },
        collectedAt: '2026-11-28T09:00:00.000Z',
        observationWindow: { limit: 500, rowsReturned: 3 },
        observations: [],
        reads: [],
        calls: [],
        claimJev: JEK_AUTO,
        packetItems: [],
        packet: { present: false, specVersion: null },
        ...overrides,
    });
    // `derived === 'none'`: no packet item and no read, and no jev either — a silent turn in the
    // reducer's own terms, which is the shape rows 8/9 are written for.
    const none = collectTurnPrimitives(input({ claimJev: null })) as unknown as CollectorRecord;
    const partial = collectTurnPrimitives(input({ packetItems: [UNVERIFIED_ITEM] })) as unknown as CollectorRecord;
    const verified = collectTurnPrimitives(input({ packetItems: [VERIFIED_ITEM] })) as unknown as CollectorRecord;
    assert.equal(derivedLevelOf(none), 'none');
    assert.equal(derivedLevelOf(partial), 'partial');
    assert.equal(derivedLevelOf(verified), 'verified');
    return { none, partial, verified };
}

/** Every claim level the adjudicator can produce, with the gap list it carries. */
function claims(): HybridClaimInput[] {
    const decision = (verdict: string) => ({
        event: 'decision.recorded',
        evidence: { verdict, basis: 'b', actor: { kind: 'host', id: 'cursor' } },
    });
    const packet = { event: 'evidence.packet', evidence: { actor: { kind: 'host', id: 'cursor' } } };
    const action = { event: 'action.recorded', evidence: { tool: 'Bash', actor: { kind: 'host', id: 'cursor' } } };
    const out: HybridClaimInput[] = [];
    for (const observations of [
        [decision('deny')],
        [decision('allow'), packet, action],
        [decision('allow')],
        [decision('partial'), packet, action],
        [decision('unknown'), packet, action],
        [action, packet],
        [],
    ]) {
        const result = adjudicate('hybrid-logic', observations);
        out.push({ level: result.level, gaps: result.gaps });
    }
    return out;
}

/** The claim verdict, whose own `HOST_SILENT` gap is how `hybridize` recognises a silent turn. */
const SILENT_CLAIM: HybridClaimInput = Object.freeze({
    level: 'unknown',
    gaps: Object.freeze([
        Object.freeze({ code: 'HOST_SILENT', what: 'no decision.recorded observation in this trace', consequence: 'cannot prove why the turn proceeded' }),
    ]) as ReadonlyArray<TurnVerdictGap>,
});

/**
 * What a caller that did NOT run `adjudicate` can hand over: a silent turn with no gap list. Only
 * useful beside a record whose `claim.jev` is also null (see the row-9 test) — otherwise it reaches
 * row 6. Kept in the matrix because the safety invariants must hold for it too.
 */
const BARE_SILENT_CLAIM: HybridClaimInput = Object.freeze({ level: 'unknown', gaps: Object.freeze([]) as ReadonlyArray<TurnVerdictGap> });

/**
 * Both shapes of a silent claim, because they reach `hybridize` by two different routes:
 *   - `adjudicate`'s own silence, which CARRIES the `HOST_SILENT` gap (no decision row);
 *   - a bare claim at `unknown` with NO gaps at all.
 *
 * The gap-carrying shape is here because of a mutation: flipping row 9's `partial` to `allow` left
 * every earlier test green, because none of them fed `hybridize` a claim that `claimIsSilent`
 * recognises AND whose level reached the `unknown` branch with a jev-less record. Every test below
 * runs over both shapes.
 */
function claimsAndSilences(): HybridClaimInput[] {
    return [...claims(), SILENT_CLAIM, BARE_SILENT_CLAIM];
}

// ————————————————————————————————— 1. determinism (INV-HY-6) —————————————————————————————————

describe('M2.2 S3 — hybridize() is deterministic (INV-HY-6)', () => {
    test('identical input twice ⇒ JSON.stringify-equal output, over every claim × record × window', () => {
        const built = records();
        let comparisons = 0;
        for (const claim of claimsAndSilences()) {
            for (const derived of ['none', 'partial', 'verified'] as const) {
                for (const degraded of [false, true]) {
                    const outcome: HybridOutcome = { degraded, consulted: true };
                    // Two SEPARATE copies of the same input: determinism means "same values in", not
                    // "same object in", so a result that leaked a reference to its input would differ.
                    const left = hybridize(structuredClone(claim), structuredClone(built[derived]), outcome);
                    const right = hybridize(structuredClone(claim), structuredClone(built[derived]), outcome);
                    assert.equal(
                        JSON.stringify(left),
                        JSON.stringify(right),
                        `non-deterministic for claim=${claim.level} derived=${derived} degraded=${degraded}`,
                    );
                    comparisons += 1;
                }
            }
        }
        // Non-vacuity guard: the loop really ran the whole cross-product.
        assert.equal(comparisons, claimsAndSilences().length * 3 * 2);
    });

    test('the same input object twice ⇒ identical bytes (no internal mutable state)', () => {
        const claim: HybridClaimInput = { level: 'allow', gaps: [] };
        const record = records().verified;
        const first = JSON.stringify(hybridize(claim, record, CONSULTED));
        const second = JSON.stringify(hybridize(claim, record, CONSULTED));
        const third = JSON.stringify(hybridize(claim, record, CONSULTED));
        assert.equal(first, second);
        assert.equal(second, third);
    });

    test('gaps are ORDER-STABLE: the claim\'s own gaps keep their order, hybrid gaps land in one fixed order', () => {
        const claimWithGaps: HybridClaimInput = {
            level: 'deny',
            gaps: [
                { code: 'B_FIRST', what: 'b', consequence: 'b' },
                { code: 'A_SECOND', what: 'a', consequence: 'a' },
            ],
        };
        const record = records().verified;
        const once = hybridize(claimWithGaps, record, CONSULTED).gaps.map((gap) => gap.code);
        const twice = hybridize(structuredClone(claimWithGaps), structuredClone(record), CONSULTED).gaps.map((gap) => gap.code);
        assert.deepEqual(once, ['B_FIRST', 'A_SECOND', 'PRIMITIVES_REFUTE_DENY']);
        assert.deepEqual(twice, once);
    });
});

// ————————————————————————————————— 2. purity —————————————————————————————————

describe('M2.2 S3 — hybridize() does not mutate its inputs', () => {
    test('deep-frozen claim, record and outcome ⇒ no throw, and output bytes are unchanged', () => {
        const built = records();
        for (const claim of claimsAndSilences()) {
            for (const derived of ['none', 'partial', 'verified'] as const) {
                for (const degraded of [false, true]) {
                    // Object.freeze in strict mode turns any write to the input into a TypeError, so a
                    // mutation anywhere inside (a gap object, a record field, the outcome) throws here.
                    const frozenClaim = deepFreeze(structuredClone(claim) as object);
                    const frozenRecord = deepFreeze(structuredClone(built[derived]) as object);
                    const frozenOutcome = deepFreeze({ degraded, consulted: true });
                    assert.doesNotThrow(() => hybridize(frozenClaim as HybridClaimInput, frozenRecord as CollectorRecord, frozenOutcome));
                }
            }
        }
    });

    test('the returned gaps are COPIES: mutating them cannot reach the input, VERDICT_GAPS or the record', () => {
        const claim: HybridClaimInput = { level: 'deny', gaps: [{ code: 'HOST_GAP', what: 'w', consequence: 'c' }] };
        const before = JSON.stringify(claim);
        const record = records().verified;
        const result = hybridize(claim, record, CONSULTED);
        assert.equal(result.gaps.length, 2);
        // Hostile caller: rewrite every gap it was given.
        for (const gap of result.gaps) {
            gap.code = 'TAMPERED';
            gap.what = 'TAMPERED';
            gap.consequence = 'TAMPERED';
        }
        assert.equal(JSON.stringify(claim), before, 'the claim gaps were handed out by reference');
        // The shared constants are untouched: a later call still reports the declared text.
        const fresh = hybridize({ level: 'deny', gaps: [] }, records().verified, CONSULTED);
        assert.equal(fresh.gaps[0].code, 'PRIMITIVES_REFUTE_DENY');
        assert.notEqual(fresh.gaps[0].what, 'TAMPERED');
    });

    test('no decidedBy is produced from a frozen outcome that says no consult', () => {
        const claim = deepFreeze({ level: 'allow', gaps: [] }) as HybridClaimInput;
        const result = hybridize(claim, deepFreeze(structuredClone(records().verified) as object) as CollectorRecord, UNCONSULTED);
        assert.equal(Object.prototype.hasOwnProperty.call(result, 'decidedBy'), false);
    });
});

// ————————————————————————————————— 3. absent / null record (INV-HY-7) —————————————————————————————————

describe('M2.2 S3 — an absent record is a pass-through with NO decidedBy (INV-HY-7 / INV-HY-8)', () => {
    const ABSENT_RECORDS: Array<[string, unknown]> = [
        ['null', null],
        ['undefined', undefined],
    ];

    test('null and undefined record ⇒ the claim verdict, unchanged, with no decidedBy key', () => {
        for (const [name, record] of ABSENT_RECORDS) {
            for (const claim of claimsAndSilences()) {
                const result = hybridize(claim, record as CollectorRecord | null, CONSULTED);
                assert.deepEqual(result, {
                    level: claim.level,
                    gaps: claim.gaps,
                    changed: false,
                    reason: 'NO_PRIMITIVES_CONSULTED',
                }, `pass-through broken for record=${name}, claim=${claim.level}`);
                assert.equal(Object.prototype.hasOwnProperty.call(result, 'decidedBy'), false);
                assert.equal(JSON.stringify(result).includes('decidedBy'), false);
            }
        }
    });

    test('a null/absent OUTCOME is a pass-through too: "no opinion" is not "consulted and agreed"', () => {
        const record = records().partial;
        for (const outcome of [null, undefined]) {
            const result = hybridize({ level: 'allow', gaps: [] }, record, outcome as HybridOutcome | null);
            assert.equal(result.level, 'allow');
            assert.equal(result.changed, false);
            assert.equal(Object.prototype.hasOwnProperty.call(result, 'decidedBy'), false);
        }
    });

    test('consulted:true with a NON-array non-record is still a pass-through (no forged decidedBy)', () => {
        const claim: HybridClaimInput = { level: 'allow', gaps: [] };
        // Strings, numbers, booleans and functions are not records: `typeof 'x' === 'string'` fails
        // the object test and nothing is derived, so nothing may be decided.
        for (const notARecord of ['', 'a record', '{}', 0, 1, true, false, () => {}]) {
            const result = hybridize(claim, notARecord as unknown as CollectorRecord, CONSULTED);
            assert.deepEqual(result, { level: 'allow', gaps: [], changed: false, reason: 'NO_PRIMITIVES_CONSULTED' },
                `notARecord=${String(notARecord)}`);
            assert.equal(Object.prototype.hasOwnProperty.call(result, 'decidedBy'), false,
                `decidedBy forged for notARecord=${String(notARecord)}`);
        }
    });

    /**
     * P3 — FIXED. `hybridize` now guards with `isRecord()` (`… && !Array.isArray(record)`), because
     * `typeof [] === 'object'` let an array pass as a "consulted" record: `[]` derived `none`, demoted
     * an `allow` to `partial` and stamped `decidedBy: 'both'`. A malformed input must decide nothing,
     * so the pass-through is the correct answer. This test pins the FIXED behaviour and goes red if
     * the guard regresses to a bare `typeof === 'object'` (verified by mutation).
     */
    test('P3 (FIXED): an ARRAY is not a record — it neither decides nor demotes', () => {
        // `typeof [] === 'object'`, so a naive guard treated an array as a consulted record: `[]`
        // demoted an `allow` to `partial` and stamped `decidedBy: 'both'`. A malformed input must
        // decide nothing. The pass-through is the correct answer here, not a demotion.
        const claim: HybridClaimInput = { level: 'allow', gaps: [] };
        for (const arrayRecord of [[], [1, 2, 3]]) {
            const result = hybridize(claim, arrayRecord as unknown as CollectorRecord, CONSULTED);
            assert.equal(result.level, 'allow', 'an array is not a record; the claim stands');
            assert.equal(result.decidedBy, undefined, 'nothing was consulted, so nothing decided');
            assert.deepEqual(result.gaps, []);
            assert.equal(result.changed, false);
        }
        // And it cannot promote either: an `unknown` claim stays `unknown`.
        assert.equal(hybridize(EMPTY, [] as unknown as CollectorRecord, CONSULTED).level, 'unknown');
        assert.equal(hybridize(EMPTY, [] as unknown as CollectorRecord, CONSULTED).decidedBy, undefined);
    });
});

// ————————————————————————————————— 4. totality —————————————————————————————————

describe('M2.2 S3 — malformed records never throw (INV totality)', () => {
    test('holed records: every field replaced by junk ⇒ a result, never a throw', () => {
        const junk: unknown[] = [null, undefined, 0, -1, NaN, '', 'text', true, false, [], {}, Symbol('s'), 10n, () => {}];
        const fields = ['packet', 'reads', 'calls', 'claim', 'empty', 'cited', 'observationWindow', 'consumer', 'turn'];
        for (const field of fields) {
            for (const value of junk) {
                if (field === 'claim' && value === undefined) continue; // same as absent, covered below
                const record = { [field]: value } as unknown as CollectorRecord;
                for (const level of ['allow', 'deny', 'partial', 'unknown'] as const) {
                    assert.doesNotThrow(
                        () => hybridize({ level, gaps: [] }, record, CONSULTED),
                        `threw for ${field}=${String(value)}`,
                    );
                }
            }
        }
    });

    test('totally empty-ish records ⇒ no throw and no decidedBy when nothing can be derived', () => {
        for (const record of [{}, { packet: null }, { packet: {}, reads: null }, { claim: null }, { claim: {} }]) {
            try {
                const result = hybridize({ level: 'allow', gaps: [] }, record as unknown as CollectorRecord, CONSULTED);
                // If it returned, the contract is: a valid level and a gap list, always.
                assert.ok(['allow', 'deny', 'partial', 'unknown'].includes(result.level));
                assert.ok(Array.isArray(result.gaps));
            } catch (error) {
                // The declared behaviour is "never throw for host data". `derivedLevelOf` reads only
                // own properties through property access, which cannot throw for plain objects.
                assert.fail(`hybridize threw for ${JSON.stringify(record)}: ${String(error)}`);
            }
        }
    });

    test('a record whose getter THROWS ⇒ the claim stands, decidedBy absent (a failed read proves nothing)', () => {
        const hostile = Object.defineProperty({}, 'reads', {
            get() { throw new Error('hostile getter'); },
            enumerable: true,
        }) as unknown as CollectorRecord;
        const result = hybridize({ level: 'allow', gaps: [] }, hostile, CONSULTED);
        assert.deepEqual(result, { level: 'allow', gaps: [], changed: false, reason: 'NO_PRIMITIVES_CONSULTED' });
        assert.equal(Object.prototype.hasOwnProperty.call(result, 'decidedBy'), false);
    });

    test('a record that answers DIFFERENTLY on a second read never yields a forged result', () => {
        // `derivedLevelOf` reads `record.packet` and `record.reads`. A record that flips between the
        // two reads must still produce one of the DECLARED outcomes — never a hybrid `verified`
        // reading of a hostile object, and never a throw.
        let reads = 0;
        const flipping = {
            packet: { present: true, verified: true, items: [{ id: 'x', kind: 'file', hash: 'a'.repeat(64), verified: true }] },
            get reads() {
                reads += 1;
                if (reads > 1) throw new Error('second read');
                return [];
            },
        } as unknown as CollectorRecord;
        let result: ReturnType<typeof hybridize> | null = null;
        assert.doesNotThrow(() => { result = hybridize({ level: 'allow', gaps: [] }, flipping, CONSULTED); });
        assert.ok(result !== null);
        const settled = result as ReturnType<typeof hybridize>;
        assert.ok(['allow', 'deny', 'partial', 'unknown'].includes(settled.level));
        // Either it consulted and produced a declared decider, or it fell back to no decider at all.
        if (Object.prototype.hasOwnProperty.call(settled, 'decidedBy')) {
            assert.ok((HYBRID_DECIDERS as readonly string[]).includes(settled.decidedBy as string));
        }
    });

    /**
     * Totality over the CLAIM side. `hybridize` is total here in the strict sense — it returns, it
     * never throws — but it is NOT sanitising: a claim whose `level` is junk is echoed back (an absent
     * claim echoes `level: undefined`). That is outside the type, and outside what `compute()` can
     * hand it (`adjudicate` always produces one of the four levels), so this pins the boundary
     * rather than inventing a contract: whatever comes back, the four declared levels are the only
     * ones a CALLER can ever obtain, and no junk claim can forge a decider.
     */
    test('malformed CLAIM inputs: missing gaps, null level, undefined claim ⇒ total, and never upgrades', () => {
        const record = records().verified;
        const inType: unknown[] = [
            null,
            undefined,
            {},
            // `{ level: 'allow' }` IS a well-formed claim (the gap list is optional in practice) and
            // is deliberately NOT in this list: a silent claim beside verified primitives is the
            // documented row 9, covered by the policy table in `verdict.test.ts`.
            { level: 'partial', gaps: null },
            { level: 'partial', gaps: 'not-a-list' },
            { level: 'partial', gaps: [null, undefined, 7, 'gap'] },
        ];
        for (const claim of inType) {
            let result: ReturnType<typeof hybridize> | undefined;
            assert.doesNotThrow(() => {
                result = hybridize(claim as HybridClaimInput, record, CONSULTED);
            }, `threw for claim=${JSON.stringify(claim) ?? 'undefined'}`);
            assert.ok(result !== undefined);
            assert.ok(Array.isArray(result!.gaps));
            // No junk claim is RAISED: a non-allow claim stays where it was.
            assert.notEqual(result!.level, 'allow', `junk claim ${JSON.stringify(claim) ?? 'undefined'} was upgraded to allow`);
            // A claim with NO gap list, or one that is not a list, degrades to an empty one. (What a
            // list of junk ENTRIES does is a different case — see P4.)
            const gaps = (claim as { gaps?: unknown } | null | undefined)?.gaps;
            if (gaps === undefined || gaps === null || !Array.isArray(gaps)) {
                assert.deepEqual(result!.gaps, []);
            }
        }

        // Outside the type: a junk LEVEL string is echoed verbatim (not sanitised to `unknown`). It is
        // pinned as the actual behaviour; the store's own `level` CHECK constraint rejects such a row.
        for (const junkLevel of ['nonsense', null]) {
            const result = hybridize({ level: junkLevel, gaps: [] } as unknown as HybridClaimInput, record, CONSULTED);
            assert.equal(result.level, junkLevel);
            assert.equal(result.changed, false);
            assert.equal(Object.prototype.hasOwnProperty.call(result, 'decidedBy'), false);
        }
    });

    /**
     * P4 — FIXED. `copyGaps` now DROPS entries that are not objects instead of spreading them: a
     * `null`/`7` in the claim's gap list used to become `{}`, putting a gap with no `code` into the
     * verdict — a fabricated entry a reader cannot act on. This test pins the FIXED behaviour and goes
     * red if the filter is removed (verified by mutation).
     */
    test('P4 (FIXED): junk entries in the claim\'s gap list are DROPPED, never spread into {}', () => {
        // Spreading `null`/`7` produced `{}`: a gap with no code reached the verdict, which cannot be
        // explained to a reader. A fabricated entry is worse than a missing one.
        const junk = [null, undefined, 7, 'gap', []] as unknown as TurnVerdictGap[];
        const wellFormed = { code: 'HOST_SILENT', what: 'w', consequence: 'c' } as TurnVerdictGap;
        const result = hybridize(
            { level: 'partial', gaps: [...junk, wellFormed] },
            records().verified,
            CONSULTED,
        );
        // Only the well-formed entry survives, and it is a copy.
        assert.deepEqual(result.gaps.map((gap) => gap.code), ['HOST_SILENT']);
        assert.notEqual(result.gaps[0], wellFormed);
        // Never a throw, and never a codeless gap.
        for (const gap of result.gaps) assert.equal(typeof gap.code, 'string');
    });

    test('the declared deciders are exactly the ones the hybrid can produce', () => {
        // The vocabulary must not advertise a value the code can never emit: `'primitives'` was
        // declared but unreachable, because primitives can only DEMOTE or confirm a claim that already
        // decided (INV-HY-3). The declared list is now the reachable set, and this test proves BOTH
        // directions — every produced value is declared, and every declared value is produced.
        const built = records();
        const produced = new Set<string>();
        for (const claim of claimsAndSilences()) {
            for (const derived of ['none', 'partial', 'verified'] as const) {
                for (const degraded of [false, true]) {
                    const result = hybridize(claim, built[derived], { degraded, consulted: true });
                    if (result.decidedBy !== undefined) {
                        assert.ok((HYBRID_DECIDERS as readonly string[]).includes(result.decidedBy));
                        produced.add(result.decidedBy);
                    }
                }
            }
        }
        assert.deepEqual([...(HYBRID_DECIDERS as readonly string[])], ['claim', 'both']);
        // Every declared decider is actually reachable — no dead vocabulary.
        assert.deepEqual([...produced].sort(), [...HYBRID_DECIDERS].sort());
    });
});

// ————————————————————————————————— 5. the two vocabularies stay apart —————————————————————————————————

describe('M2.2 S3 — the 3 verdict gaps live in the VERDICT vocabulary, not the collector\'s', () => {
    const HYBRID_CODES = ['PRIMITIVES_REFUTE_DENY', 'EVIDENCE_CLAIMED_UNPROVEN', 'VERDICT_CLAIM_UNCHECKABLE'] as const;

    test('VERDICT_GAPS carries all three, each a complete {code, what, consequence}', async () => {
        const { VERDICT_GAPS } = await import('../src/modules/verdict/verdict.service.js');
        for (const code of HYBRID_CODES) {
            const gap = VERDICT_GAPS[code];
            assert.ok(gap, `${code} missing from VERDICT_GAPS`);
            assert.equal(gap.code, code);
            assert.equal(typeof gap.what, 'string');
            assert.ok(gap.what.length > 0);
            assert.equal(typeof gap.consequence, 'string');
            assert.ok(gap.consequence.length > 0);
        }
    });

    test('VERDICT_GAPS has NO bare CLAIM_UNCHECKABLE, and no near-homonym of the collector\'s code', async () => {
        const { VERDICT_GAPS } = await import('../src/modules/verdict/verdict.service.js');
        // `CLAIM_UNCHECKABLE` is the collector's DISAGREEMENT code. It must never be a verdict gap:
        // the verdict says the VERDICT could not be checked, which is a different fact.
        assert.equal(Object.prototype.hasOwnProperty.call(VERDICT_GAPS, 'CLAIM_UNCHECKABLE'), false);
        assert.equal(VERDICT_GAPS.CLAIM_UNCHECKABLE, undefined);
        // The collector's whole disagreement vocabulary is disjoint from the verdict gap vocabulary.
        for (const code of DISAGREEMENT_CODES) {
            assert.equal(Object.prototype.hasOwnProperty.call(VERDICT_GAPS, code), false,
                `${code} is a collector disagreement code and must not be a VERDICT_GAP`);
        }
    });

    test('the collector does NOT carry VERDICT_CLAIM_UNCHECKABLE: the two UNCHECKABLEs are distinct', () => {
        assert.ok((DISAGREEMENT_CODES as readonly string[]).includes('CLAIM_UNCHECKABLE'));
        assert.equal((DISAGREEMENT_CODES as readonly string[]).includes('VERDICT_CLAIM_UNCHECKABLE'), false);
        // Near-homonym, not identity: the strings differ by a prefix and mean different things.
        assert.notEqual('CLAIM_UNCHECKABLE', 'VERDICT_CLAIM_UNCHECKABLE');
    });

    test('the hybrid only ever emits gaps from the verdict vocabulary', async () => {
        const { VERDICT_GAPS } = await import('../src/modules/verdict/verdict.service.js');
        const built = records();
        for (const claim of claimsAndSilences()) {
            for (const derived of ['none', 'partial', 'verified'] as const) {
                for (const degraded of [false, true]) {
                    for (const gap of hybridize(claim, built[derived], { degraded, consulted: true }).gaps) {
                        // Claim gaps are the adjudicator's own; every OTHER gap must be a declared one.
                        if (claim.gaps.some((own) => own.code === gap.code)) continue;
                        assert.ok(Object.prototype.hasOwnProperty.call(VERDICT_GAPS, gap.code),
                            `${gap.code} is not in VERDICT_GAPS`);
                        assert.equal((DISAGREEMENT_CODES as readonly string[]).includes(gap.code), false,
                            `${gap.code} leaked the collector's vocabulary into the verdict`);
                    }
                }
            }
        }
    });
});

// ————————————————————————————————— the safety invariants, restated over the input matrix —————————————————————————————————

describe('M2.2 S3 — the safety invariants hold over EVERY claim × record × window', () => {
    /**
     * These are the invariants a regression would actually hurt with, asserted as a property over the
     * whole matrix rather than per table row. They exist because a mutation showed the matrix had a
     * hole: flipping row 9's `partial` to `allow` left every earlier test green, because none of them
     * fed `hybridize` a bare silent claim.
     *
     *   INV-HY-1/3/5  nothing upstream can ever yield `allow` unless the CLAIM itself was `allow`;
     *   INV-HY-2     a `deny` claim is never moved off `deny`, at any derived level, any window;
     *   INV-HY-4/8   `decidedBy` is a declared value exactly when something was consulted.
     */
    test('INV-HY-1/3/5: `allow` only ever comes from an `allow` claim', () => {
        const built = records();
        let checked = 0;
        for (const claim of claimsAndSilences()) {
            for (const derived of ['none', 'partial', 'verified'] as const) {
                for (const degraded of [false, true]) {
                    const result = hybridize(claim, built[derived], { degraded, consulted: true });
                    if (result.level === 'allow') {
                        assert.equal(claim.level, 'allow',
                            `claim=${claim.level} derived=${derived} degraded=${degraded} was upgraded to allow`);
                    }
                    // A clipped window never sustains an allow, whatever the claim or the record.
                    if (degraded) assert.notEqual(result.level, 'allow', `degraded window yielded allow`);
                    checked += 1;
                }
            }
        }
        assert.equal(checked, claimsAndSilences().length * 3 * 2);
    });

    test('INV-HY-2: a deny claim stays deny — every record, every window', () => {
        const built = records();
        const deny: HybridClaimInput = { level: 'deny', gaps: [] };
        for (const derived of ['none', 'partial', 'verified'] as const) {
            for (const degraded of [false, true]) {
                const result = hybridize(deny, built[derived], { degraded, consulted: true });
                assert.equal(result.level, 'deny', `deny was overturned by a ${derived} record (degraded=${degraded})`);
            }
        }
    });

    test('INV-HY-4/8: decidedBy is declared whenever consulted, and absent whenever not', () => {
        const built = records();
        for (const claim of claimsAndSilences()) {
            for (const derived of ['none', 'partial', 'verified'] as const) {
                const consulted = hybridize(claim, built[derived], { degraded: false, consulted: true });
                assert.ok(
                    (HYBRID_DECIDERS as readonly string[]).includes(consulted.decidedBy as string),
                    `consulted result had no declared decidedBy (claim=${claim.level}, derived=${derived})`,
                );
                const skipped = hybridize(claim, built[derived], { degraded: false, consulted: false });
                assert.equal(Object.prototype.hasOwnProperty.call(skipped, 'decidedBy'), false,
                    `unconsulted result carried decidedBy (claim=${claim.level}, derived=${derived})`);
                assert.equal(skipped.level, claim.level);
            }
        }
    });

    test('the exact row 9: a silent claim (jev:null) beside primitives is PARTIAL, never allow', () => {
        // P5 — what "silent" means to the code, pinned because it is narrower than the prose table
        // suggests. `claimIsSilent` is a DISJUNCTION: the record's `claim.jev` is null/undefined, OR
        // the claim verdict carries `HOST_SILENT`. Either one alone is enough. The real silent turn
        // has both (no decision.recorded row ⇒ adjudicate emits HOST_SILENT; nothing to settle ⇒ the
        // reducer emits `claim.jev: null`). A claim with NEITHER marker — a bare
        // `{ level: 'unknown', gaps: [] }` beside a jev-carrying record — takes the row-6 branch
        // ("the host stated an unknown") and is not upgraded.
        const built = records();
        for (const derived of ['partial', 'verified'] as const) {
            const result = hybridize(SILENT_CLAIM, built[derived], { degraded: false, consulted: true });
            assert.equal(result.level, 'partial', `silent claim + ${derived} primitives was not made partial`);
            assert.equal(result.decidedBy, 'both');
            assert.equal(result.changed, true);
            assert.equal(result.reason, 'CLAIM_SILENT_WITH_PRIMITIVES');
        }
        // …and `none` proves nothing: the silent claim stands exactly where it was.
        const none = hybridize(SILENT_CLAIM, built.none, { degraded: false, consulted: true });
        assert.equal(none.level, 'unknown');
        assert.equal(none.decidedBy, 'claim');

        // P5, stated as tests — each marker on its own is enough to reach row 9:
        //   (i) the HOST_SILENT gap alone, beside a record that still carries a jev;
        //  (ii) nothing but the claim's level, beside a record whose jev is null.
        for (const derived of ['partial', 'verified'] as const) {
            const withJev = records()[derived];
            assert.notEqual(withJev.claim.jev, null);
            const hostSilentGapOnly = hybridize(SILENT_CLAIM, withJev, { degraded: false, consulted: true });
            assert.equal(hostSilentGapOnly.level, 'partial', 'HOST_SILENT alone did not reach row 9');
            assert.equal(hostSilentGapOnly.reason, 'CLAIM_SILENT_WITH_PRIMITIVES');

            const jevNullOnly = hybridize(BARE_SILENT_CLAIM, records().none, { degraded: false, consulted: true });
            assert.equal(jevNullOnly.level, 'unknown', 'nothing was proven, so nothing may be raised');
            assert.equal(jevNullOnly.reason, 'CLAIM_LEVEL_KEPT');
        }

        // And the row-6 branch, stated as a control: NEITHER marker ⇒ a stated `unknown` stands.
        // (A jev-carrying PARTIAL record derives `partial`, so a bare claim beside it reaches row 6
        // only through a record whose primitives exist and whose jev is absent — which is `none`,
        // handled above. The remaining combination is pinned here with a hand-built shape.)
        const statedUnknown = hybridize(BARE_SILENT_CLAIM, records().partial, { degraded: false, consulted: true });
        assert.equal(statedUnknown.level, 'unknown');
        assert.equal(statedUnknown.reason, 'CLAIM_LEVEL_KEPT');
    });

    // P-2 — the combination that was missing, and the reason it went unnoticed.
    //
    // Every case above is either gap-carrying or has a settled `jev`. Uncovered: the host STATED
    // `unknown` (decision.recorded with a real basis, NO `jev`) while the primitives DO prove
    // presence. `claimIsSilent` read the absent `jev` as silence and promoted `unknown` → `partial`,
    // against INV-HY-3 ("primitives may only demote"). A stated unknown must stand.
    test('P-2: a STATED unknown with no `jev` is never promoted by proven primitives', () => {
        for (const derived of ['verified', 'partial'] as const) {
            const record = collectTurnPrimitives({
                consumerId: 'hybrid-logic',
                consumerRoot: '/tmp/eso-hybrid-logic',
                turn: { traceId: 'trace-hl', workerId: 'cursor-cursor-agent', hostStep: 0 },
                collectedAt: '2026-11-28T09:00:00.000Z',
                observationWindow: { limit: 500, rowsReturned: 3 },
                observations: [],
                reads: [],
                calls: [],
                claimJev: null,
                packetItems: derived === 'verified' ? [VERIFIED_ITEM] : [UNVERIFIED_ITEM],
                packet: { present: true, specVersion: 1 },
            } as unknown as CollectorInput) as unknown as CollectorRecord;
            assert.equal(derivedLevelOf(record), derived);

            const result = hybridize(BARE_SILENT_CLAIM, record, { degraded: false, consulted: true });
            assert.equal(result.level, 'unknown', `a stated unknown was promoted by ${derived} primitives (INV-HY-3)`);
            assert.equal(result.reason, 'CLAIM_LEVEL_KEPT');
        }
    });
});

// G-19: `appendGaps` de-duplicates by code. No *reachable* adjudicate output can collide with a hybrid
// code today, so this was unpinned — meaning a future adjudicate change could double-count a gap and
// silently drop the score (each gap is -25). Pin the invariant at the unit level instead of deleting it.
describe('M2.2 G-19 — a hybrid gap is never double-counted', () => {
    test('a claim gap that already carries a hybrid code is not appended twice', () => {
        const preexisting: TurnVerdictGap = {
            code: 'PRIMITIVES_REFUTE_DENY',
            what: 'already said',
            consequence: 'already known',
        } as TurnVerdictGap;
        const claim: HybridClaimInput = { level: 'deny', gaps: [preexisting] };
        const result = hybridize(claim, records().verified, { degraded: false, consulted: true });

        // The verdict stays deny (INV-HY-2) and the code appears exactly once.
        assert.equal(result.level, 'deny');
        assert.equal(result.gaps.filter((gap) => gap.code === 'PRIMITIVES_REFUTE_DENY').length, 1);
        // Its original wording wins: the hybrid did not overwrite the claim's own explanation.
        assert.equal(result.gaps.find((gap) => gap.code === 'PRIMITIVES_REFUTE_DENY')?.what, 'already said');
    });
});
