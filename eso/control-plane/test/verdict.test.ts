/**
 * P2 — verdict & sufficiency core.
 *
 * Run: `cd eso/control-plane && bun test test/verdict.test.ts`
 */
import assert from 'node:assert/strict';
import { InMemoryVerdictObsRepo } from './helpers/in-memory-verdict-obs.repo.js';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';

import {  RegistryService, type Actor } from '../src/platform/registry/index.js';
import {
    TRACE_OBSERVATION_LIMIT,
    VERDICT_GAPS,
    VerdictService,
    adjudicate,
    type HybridCollector,
    type VerdictOptions,
} from '../src/modules/verdict/verdict.service.js';
import {
    HYBRID_DECIDERS,
    HYBRID_VERDICT_GAPS,
    hybridize,
    type HybridOutcome,
    type HybridResult,
} from '../src/modules/verdict/hybrid-verdict.logic.js';
import { derivedLevelOf, type DerivedLevel } from '../src/modules/evidence-collector/collector-shadow.logic.js';
import {
    EvidenceCollectorService,
    collectTurnPrimitives,
    compareToClaim,
    type CollectorInput,
    type CollectorRecord,
} from '../src/modules/evidence-collector/index.js';
import { EvidenceIngestService, type EvidenceLedger, type EvidenceRecord } from '../src/modules/ingest/ingest.service.js';

const actor: Actor = { kind: 'operator', label: 'operator@test' };

type Obs = { event: string; evidence: Record<string, unknown> };

function decision(overrides: Record<string, unknown> = {}, withActor = true): Obs {
    return {
        event: 'decision.recorded',
        evidence: {
            winner: 'plan',
            verdict: 'allow',
            basis: 'rule core.slp says build then verify',
            refs: [{ kind: 'rule', path: 'agents/rules/core.slp.mdc', line: 42 }],
            ...(withActor ? { actor: { kind: 'host', id: 'cursor', role: 'builder' } } : {}),
            schemaVersion: 1,
            ...overrides,
        },
    };
}

function packet(withActor = true): Obs {
    return {
        event: 'evidence.packet',
        evidence: { hash: 'sha256:abc123', ...(withActor ? { actor: { kind: 'host', id: 'cursor' } } : {}) },
    };
}

function action(withActor = true): Obs {
    return {
        event: 'action.recorded',
        evidence: {
            tool: 'apply_patch',
            outcome: 'PASS',
            files: ['src/example.ts'],
            ...(withActor ? { actor: { kind: 'host', id: 'cursor' } } : {}),
        },
    };
}

async function setup(consumerId: string): Promise<InMemoryVerdictObsRepo> {
    const store = new InMemoryVerdictObsRepo();
    const registry = new RegistryService(store);
    await registry.initialize();
    await registry.createConsumer({ id: consumerId, name: consumerId, root: `/tmp/eso-${consumerId}`, actor });
    return store;
}

async function observe(store: InMemoryVerdictObsRepo, consumerId: string, traceId: string, items: Obs[]): Promise<void> {
    for (const [index, item] of items.entries()) {
        await store.insertObservation(consumerId, {
            observationId: `${traceId}-obs-${index}`,
            traceId,
            hostId: 'cursor',
            runtimeKey: 'cursor:cursor-agent',
            workerId: null,
            event: item.event,
            outcome: null,
            evidence: item.evidence,
            at: new Date(Date.UTC(2026, 10, 24, 10, 0, index)).toISOString(),
            idempotencyKey: randomUUID(),
        });
    }
}

describe('P2 — adjudicate (pure)', () => {
    test('deny claim ⇒ deny', () => {
        const result = adjudicate('verdict-unit', [decision({ verdict: 'deny' })]);
        assert.equal(result.level, 'deny');
        assert.deepEqual(result.gaps, []);
        assert.equal(result.score, 100);
        assert.match(result.basis, /^claim=deny:/);
        assert.equal(result.actor?.id, 'cursor');
    });

    test('no decision.recorded with packet + actor + action ⇒ unknown + HOST_SILENT only, score 75', () => {
        const result = adjudicate('verdict-unit', [action(), packet()]);
        assert.equal(result.level, 'unknown');
        assert.deepEqual(result.gaps.map((gap) => gap.code), ['HOST_SILENT']);
        assert.match(result.gaps[0].consequence, /cannot prove why/);
        assert.equal(result.score, 75);
        assert.match(result.basis, /^claim=none:/);
    });

    test('completely silent trace (no decision, packet, actor, action) ⇒ unknown + HOST_SILENT + proof gaps, score 0', () => {
        const result = adjudicate('verdict-unit', [{ event: 'prompt.submitted', evidence: { userQuery: 'hello' } }]);
        assert.equal(result.level, 'unknown');
        assert.deepEqual(result.gaps.map((gap) => gap.code), [
            'HOST_SILENT',
            'EVIDENCE_MISSING',
            'ACTOR_MISSING',
            'ACTION_MISSING',
        ]);
        assert.match(result.gaps[0].consequence, /cannot prove why/);
        assert.equal(result.score, 0);
        assert.match(result.basis, /^claim=none:/);
    });

    test('host verdict unknown with all proofs and no host gaps ⇒ unknown + UNSPECIFIED_UNKNOWN, score 75', () => {
        const result = adjudicate('verdict-unit', [decision({ verdict: 'unknown' }), packet(), action()]);
        assert.equal(result.level, 'unknown');
        assert.deepEqual(result.gaps.map((gap) => gap.code), ['UNSPECIFIED_UNKNOWN']);
        assert.equal(result.score, 75);
        assert.match(result.gaps[0].what, /decision\.recorded\.verdict/);
        assert.ok(result.gaps[0].consequence.length > 0);
    });

    test('host verdict partial with all proofs and no host gaps ⇒ partial + UNSPECIFIED_PARTIAL, score 75', () => {
        const result = adjudicate('verdict-unit', [decision({ verdict: 'partial' }), packet(), action()]);
        assert.equal(result.level, 'partial');
        assert.deepEqual(result.gaps.map((gap) => gap.code), ['UNSPECIFIED_PARTIAL']);
        assert.equal(result.score, 75);
        assert.match(result.gaps[0].what, /decision\.recorded\.verdict/);
        assert.ok(result.gaps[0].consequence.length > 0);
    });

    test('host verdict partial missing proof packets ⇒ includes proof gaps and UNSPECIFIED_PARTIAL', () => {
        const result = adjudicate('verdict-unit', [decision({ verdict: 'partial' })]);
        assert.equal(result.level, 'partial');
        assert.deepEqual(result.gaps.map((gap) => gap.code), [
            'EVIDENCE_MISSING',
            'ACTION_MISSING',
            'UNSPECIFIED_PARTIAL',
        ]);
        assert.equal(result.score, 25);
    });

    test('host verdict partial/unknown with explicit host gaps ⇒ preserves host gaps instead of UNSPECIFIED_*', () => {
        const hostGap = {
            code: 'TEST_COVERAGE_GAP',
            what: 'integration suite was skipped',
            consequence: 'runtime wiring is unverified',
        };
        const partial = adjudicate('verdict-unit', [
            decision({ verdict: 'partial', gaps: [hostGap, { code: 'INVALID_ONLY_CODE' }] }),
            packet(),
            action(),
        ]);
        assert.equal(partial.level, 'partial');
        assert.deepEqual(partial.gaps, [hostGap]);
        assert.equal(partial.score, 75);

        const unknown = adjudicate('verdict-unit', [
            decision({ verdict: 'unknown', gaps: [hostGap] }),
            action(),
        ]);
        assert.equal(unknown.level, 'unknown');
        assert.deepEqual(unknown.gaps.map((gap) => gap.code), ['EVIDENCE_MISSING', 'TEST_COVERAGE_GAP']);
        assert.equal(unknown.score, 50);
    });

    test('allow without evidence.packet ⇒ partial + EVIDENCE_MISSING', () => {
        const result = adjudicate('verdict-unit', [decision(), action()]);
        assert.equal(result.level, 'partial');
        assert.deepEqual(result.gaps.map((gap) => gap.code), ['EVIDENCE_MISSING']);
        assert.equal(result.score, 75);
    });

    test('allow without actor ⇒ partial + ACTOR_MISSING', () => {
        const result = adjudicate('verdict-unit', [decision({}, false), packet(false), action(false)]);
        assert.equal(result.level, 'partial');
        assert.deepEqual(result.gaps.map((gap) => gap.code), ['ACTOR_MISSING']);
        assert.equal(result.actor, null);
    });

    test('allow without action.recorded tool ⇒ partial + ACTION_MISSING', () => {
        const result = adjudicate('verdict-unit', [decision(), packet()]);
        assert.equal(result.level, 'partial');
        assert.deepEqual(result.gaps.map((gap) => gap.code), ['ACTION_MISSING']);
        assert.ok(result.gaps[0].what.includes('action.recorded'));
        assert.ok(result.gaps[0].consequence.length > 0);
    });

    test('full allow ⇒ allow, score 100, refs + actor carried', () => {
        const result = adjudicate('verdict-unit', [decision(), packet(), action()]);
        assert.equal(result.level, 'allow');
        assert.deepEqual(result.gaps, []);
        assert.equal(result.score, 100);
        assert.equal(result.actor?.role, 'builder');
        assert.deepEqual(result.ruleRefs, [{ kind: 'rule', path: 'agents/rules/core.slp.mdc', line: 42 }]);
        assert.match(result.basis, /build then verify/);
    });

    test('score = max(0, 100 - 25 per gap)', () => {
        const allMissing = adjudicate('verdict-unit', [decision({}, false)]);
        assert.equal(allMissing.level, 'partial');
        assert.equal(allMissing.gaps.length, 3);
        assert.equal(allMissing.score, 25);
    });

    test('allow + evidence.verified(allVerified=false) ⇒ partial + EVIDENCE_UNVERIFIED', () => {
        const unverified: Obs = {
            event: 'evidence.verified',
            evidence: {
                actor: { kind: 'eso', id: 'predicate-verifier' },
                allVerified: false,
                sources: [{ requirementId: 'req-1', id: 'missing-doc', kind: 'knowledge', where: 'missing-doc', hash: null, verified: false }],
            },
        };
        const result = adjudicate('verdict-unit', [decision(), packet(), unverified, action()]);
        assert.equal(result.level, 'partial');
        assert.deepEqual(result.gaps.map((gap) => gap.code), ['EVIDENCE_UNVERIFIED']);
        assert.equal(result.score, 75);
    });

    test('allow + evidence.verified(allVerified=true) ⇒ allow, score 100', () => {
        const verified: Obs = {
            event: 'evidence.verified',
            evidence: {
                actor: { kind: 'eso', id: 'predicate-verifier' },
                allVerified: true,
                sources: [{ requirementId: 'req-1', id: 'docs/spec.md', kind: 'knowledge', where: 'docs/spec.md', hash: 'abc', verified: true }],
            },
        };
        const result = adjudicate('verdict-unit', [decision(), packet(), verified, action()]);
        assert.equal(result.level, 'allow');
        assert.deepEqual(result.gaps, []);
        assert.equal(result.score, 100);
    });
});

describe('P2 — ensureVerdict (idempotent append)', () => {
    test('computes once, stores once, returns the same computedAt', async () => {
        const consumerId = 'verdict-unit';
        const store = await setup(consumerId);
        await observe(store, consumerId, 'trace-idem', [decision(), packet(), action()]);

        const service = new VerdictService(store);
        const first = await service.ensureVerdict(consumerId, 'trace-idem');
        const second = await service.ensureVerdict(consumerId, 'trace-idem');

        assert.equal(first.level, 'allow');
        assert.equal(first.score, 100);
        assert.equal(first.traceId, 'trace-idem');
        assert.equal(first.consumerId, consumerId);
        assert.equal(first.receiptId, null);
        assert.equal(second.computedAt, first.computedAt);
        assert.equal(second.basis, first.basis);
        assert.equal((store as any).turnVerdicts.size, 1);
        const stored = await store.getTurnVerdict(consumerId, 'trace-idem');
        assert.deepEqual(stored, first);
    });

    test('unknown request id is a 404, not a fabricated verdict', async () => {
        const consumerId = 'verdict-unit';
        const store = await setup(consumerId);
        const service = new VerdictService(store);
        await assert.rejects(
            () => service.ensureVerdict(consumerId, 'trace-never-seen'),
            (error: any) => error?.code === 'NOT_FOUND' && error?.status === 404
        );
        assert.equal((store as any).turnVerdicts.size, 0);
    });
});

// ————————————————————————————————————————————————————————————————————————————————
// M2.2 (ESO-641) S1 — the HYBRID turn verdict.
//
// The claim verdict is computed by `adjudicate()` from the SAME observations the collector reduces,
// so a claim verdict and its primitives can never disagree on this fixture set. Each test below
// therefore splits the two on purpose: the claim comes from `adjudicate()` over `decision(...)`,
// the record comes from the real reducer over the primitives the test wants ESO to have SEEN. That
// is exactly the situation the hybrid exists for — the host says one thing, ESO observed another.
// ————————————————————————————————————————————————————————————————————————————————

const OBSERVED_AT = '2026-11-28T09:00:00.000Z';

/** The reducer's own input, so every record below is built by the shipped code, not by hand. */
function collectorInput(overrides: Partial<CollectorInput> = {}): CollectorInput {
    return {
        consumerId: 'verdict-hybrid',
        consumerRoot: '/tmp/eso-hybrid-root',
        turn: { traceId: 'trace-hy', workerId: 'cursor-cursor-agent', hostStep: 0 },
        collectedAt: OBSERVED_AT,
        observationWindow: { limit: TRACE_OBSERVATION_LIMIT, rowsReturned: 3 },
        observations: [],
        reads: [],
        calls: [],
        claimJev: { mode: 'active', consent: true, confidence: 0.9, band: 'auto', decision: 'auto', reason: 'done' },
        packetItems: [],
        packet: { present: false, specVersion: null },
        ...overrides,
    };
}

const JEK_AUTO = { mode: 'active', consent: true, confidence: 0.9, band: 'auto', decision: 'auto', reason: 'done' };

/** A verified packet item: `verified: true` + a 64-hex hash ⇒ the reducer derives `verified`. */
const VERIFIED_ITEM = { id: 'pkt-1', kind: 'file', hash: 'a'.repeat(64), verified: true };
/** A packet item the host cites but never verified ⇒ the reducer derives `partial`. */
const UNVERIFIED_ITEM = { id: 'pkt-2', kind: 'file', hash: null, verified: false };

/**
 * A record at the declared derived level, built by the real reducer: no packet item and no read
 * (`none`), a cited-but-unverified packet item (`partial`), a verified item (`verified`).
 */
function recordOf(derived: DerivedLevel, overrides: Partial<CollectorInput> = {}): CollectorRecord {
    const input = derived === 'none'
        ? collectorInput({ claimJev: null, ...overrides })
        : derived === 'partial'
            ? collectorInput({ packetItems: [UNVERIFIED_ITEM], ...overrides })
            : collectorInput({ packetItems: [VERIFIED_ITEM], ...overrides });
    const record = collectTurnPrimitives(input);
    // The premise of every hybrid expectation: the record really derives what the cell names.
    assert.equal(derivedLevelOf(record), derived, `fixture must derive ${derived}`);
    return record as unknown as CollectorRecord;
}

/** The claim verdict, whole — `hybridize` reads `level` and `gaps`; INV-HY-7 compares the rest. */
function claimLevelOf(observations: Obs[]) {
    const result = adjudicate('verdict-hybrid', observations);
    return { level: result.level, basis: result.basis, actor: result.actor, gaps: result.gaps, score: result.score, ruleRefs: result.ruleRefs };
}

const CONSULTED = (degraded = false): HybridOutcome => ({ degraded, consulted: true });
const UNCONSULTED = (degraded = false): HybridOutcome => ({ degraded, consulted: false });

/** The nine pinned rows, as data — each row names its own proof test below. */
interface PolicyCell {
    name: string;
    claim: Obs[];
    primitives: DerivedLevel;
    degraded?: boolean;
    verdict: string;
    gaps: string[];
    decidedBy?: string;
    test: string;
}

const POLICY_TABLE: ReadonlyArray<PolicyCell> = [
    { name: 'deny + verified (contradicted)', claim: [decision({ verdict: 'deny' })], primitives: 'verified', verdict: 'deny', gaps: ['PRIMITIVES_REFUTE_DENY'], decidedBy: 'claim', test: 'INV-HY-2' },
    { name: 'allow + verified', claim: [decision(), packet(), action()], primitives: 'verified', verdict: 'allow', gaps: [], decidedBy: 'both', test: 'cell 2' },
    { name: 'allow + partial', claim: [decision(), packet(), action()], primitives: 'partial', verdict: 'partial', gaps: ['EVIDENCE_CLAIMED_UNPROVEN'], decidedBy: 'both', test: 'cell 3' },
    { name: 'allow + none', claim: [decision(), packet(), action()], primitives: 'none', verdict: 'partial', gaps: ['EVIDENCE_CLAIMED_UNPROVEN'], decidedBy: 'both', test: 'cell 4' },
    { name: 'allow + degraded window', claim: [decision(), packet(), action()], primitives: 'verified', degraded: true, verdict: 'partial', gaps: ['VERDICT_CLAIM_UNCHECKABLE'], decidedBy: 'both', test: 'INV-HY-5' },
    { name: 'unknown + verified', claim: [decision({ verdict: 'unknown' }), packet(), action()], primitives: 'verified', verdict: 'unknown', gaps: ['UNSPECIFIED_UNKNOWN'], decidedBy: 'claim', test: 'cell 6' },
    { name: 'partial + verified', claim: [decision({ verdict: 'partial' }), packet(), action()], primitives: 'verified', verdict: 'partial', gaps: ['UNSPECIFIED_PARTIAL'], decidedBy: 'claim', test: 'cell 7' },
    { name: '(silent) + none', claim: [action(), packet()], primitives: 'none', verdict: 'unknown', gaps: ['HOST_SILENT'], decidedBy: 'claim', test: 'INV-HY-1' },
    { name: '(silent) + verified', claim: [action(), packet()], primitives: 'verified', verdict: 'partial', gaps: ['HOST_SILENT'], decidedBy: 'both', test: 'INV-HY-1' },
];

describe('M2.2 S1 — hybridize() policy table (9 pinned rows)', () => {
    for (const cell of POLICY_TABLE) {
        test(`${cell.test}: ${cell.name} ⇒ ${cell.verdict}${cell.gaps.length ? ` + ${cell.gaps.join(', + ')}` : ''}`, () => {
            const claim = claimLevelOf(cell.claim);
            const record = recordOf(cell.primitives);
            const result = hybridize(claim, record, CONSULTED(cell.degraded === true));

            assert.equal(result.level, cell.verdict);
            assert.deepEqual(result.gaps.map((gap) => gap.code), cell.gaps);
            assert.equal(result.decidedBy, cell.decidedBy);
            // Every hybrid gap carries what AND consequence, never a bare code.
            for (const gap of result.gaps) {
                if (!Object.prototype.hasOwnProperty.call(HYBRID_VERDICT_GAPS, gap.code)) continue;
                assert.ok(gap.what.length > 0, `${gap.code}.what`);
                assert.ok(gap.consequence.length > 0, `${gap.code}.consequence`);
            }
        });
    }

    test('every row is covered: the table has the 9 pinned cells and each names a proof test', () => {
        assert.equal(POLICY_TABLE.length, 9);
        assert.equal(new Set(POLICY_TABLE.map((cell) => cell.name)).size, 9);
        for (const cell of POLICY_TABLE) assert.ok(cell.test.length > 0);
    });

    test('deny + partial / none is not a contradiction: level deny, no gap (asymmetry)', () => {
        for (const primitives of ['partial', 'none'] as const) {
            const result = hybridize(claimLevelOf([decision({ verdict: 'deny' })]), recordOf(primitives), CONSULTED());
            assert.equal(result.level, 'deny');
            assert.deepEqual(result.gaps, []);
        }
    });
});

describe('M2.2 S1 — invariants', () => {
    // INV-HY-1 — a missing claim is never turned into an allow, at ANY derived level.
    test('INV-HY-1: no upgrade by silence — silent claim NEVER yields allow (all 3 derived levels)', () => {
        const silent = claimLevelOf([action(), packet()]);
        assert.equal(silent.level, 'unknown');
        for (const primitives of ['none', 'partial', 'verified'] as const) {
            const result = hybridize(silent, recordOf(primitives), CONSULTED());
            assert.notEqual(result.level, 'allow', `silent + ${primitives} must never be allow`);
            assert.ok(result.level === 'partial' || result.level === 'unknown');
        }
    });

    // INV-HY-1 (adversarial): a record with NO settled jev can never make silence read as allowed.
    test('INV-HY-1: an absent jev in the record is silence too — verified primitives still cannot allow', () => {
        const result = hybridize(claimLevelOf([action(), packet()]), recordOf('verified'), CONSULTED());
        assert.equal(result.level, 'partial');
    });

    // INV-HY-2 — a contradiction is a GAP; the level stays deny.
    test('INV-HY-2: no deny overturn — contradiction adds PRIMITIVES_REFUTE_DENY and keeps level deny', () => {
        const claim = claimLevelOf([decision({ verdict: 'deny' })]);
        for (const degraded of [false, true]) {
            const result = hybridize(claim, recordOf('verified'), CONSULTED(degraded));
            assert.equal(result.level, 'deny');
        }
        const plain = hybridize(claim, recordOf('verified'), CONSULTED());
        assert.deepEqual(plain.gaps.map((gap) => gap.code), ['PRIMITIVES_REFUTE_DENY']);
        assert.match(plain.gaps[0].consequence, /deny level is kept/);
        // The claim's OWN gaps survive the append, in their order, with the hybrid gap last. The
        // claim is for a `partial` (adjudicate only reads host gaps for unknown/partial claims), so
        // the two `HOST_*` gaps are adjudicate's own output; the deny-under-test is then supplied
        // as the claim verdict with those same gaps, proving the append is not a re-sort.
        const partialWithGaps = adjudicate('verdict-hybrid', [decision({ verdict: 'partial', gaps: [
            { code: 'HOST_A', what: 'a', consequence: 'a' },
            { code: 'HOST_B', what: 'b', consequence: 'b' },
        ] }), packet(), action()]);
        assert.deepEqual(partialWithGaps.gaps.map((gap) => gap.code), ['HOST_A', 'HOST_B']);
        const appended = hybridize({ level: 'deny', gaps: partialWithGaps.gaps }, recordOf('verified'), CONSULTED());
        assert.deepEqual(appended.gaps.map((gap) => gap.code), ['HOST_A', 'HOST_B', 'PRIMITIVES_REFUTE_DENY']);
    });

    // INV-HY-3 — across the WHOLE table, no primitive ever promotes a level.
    test('INV-HY-3: primitives only DEMOTE an allow — exhaustive over 4 claims × 3 levels × 2 windows', () => {
        const rank: Record<string, number> = { deny: 3, allow: 2, partial: 1, unknown: 0 };
        const claims: Array<[string, Obs[]]> = [
            ['deny', [decision({ verdict: 'deny' })]],
            ['allow', [decision(), packet(), action()]],
            ['partial', [decision({ verdict: 'partial' }), packet(), action()]],
            ['unknown', [decision({ verdict: 'unknown' }), packet(), action()]],
            ['(silent)', [action(), packet()]],
        ];
        for (const [label, observations] of claims) {
            const claim = claimLevelOf(observations);
            for (const primitives of ['none', 'partial', 'verified'] as const) {
                for (const degraded of [false, true]) {
                    const result = hybridize(claim, recordOf(primitives), CONSULTED(degraded));
                    const promoted = rank[result.level] > rank[claim.level];
                    // `unknown` → `partial` is the ONE documented exception (row 9: primitives exist,
                    // so the turn is provably partial) and it is never a promotion to `allow`.
                    if (claim.level === 'unknown' && label === '(silent)') {
                        assert.ok(result.level !== 'allow', `${label}/${primitives} promoted to allow`);
                    } else {
                        assert.equal(promoted, false, `${label} + ${primitives} (degraded=${degraded}) promoted ${claim.level} → ${result.level}`);
                    }
                }
            }
        }
    });

    // INV-HY-4 — decidedBy is one of the three declared values, or absent.
    test('INV-HY-4: decidedBy is a declared value whenever primitives were consulted, absent otherwise', () => {
        for (const cell of POLICY_TABLE) {
            const consulted = hybridize(claimLevelOf(cell.claim), recordOf(cell.primitives), CONSULTED(cell.degraded === true));
            assert.ok((HYBRID_DECIDERS as readonly string[]).includes(consulted.decidedBy as string));
            const skipped = hybridize(claimLevelOf(cell.claim), null, UNCONSULTED());
            assert.equal(Object.prototype.hasOwnProperty.call(skipped, 'decidedBy'), false);
        }
    });

    // INV-HY-5 — a degraded window never yields allow.
    test('INV-HY-5: a degraded window never yields allow (every claim × every level)', () => {
        const claims: Obs[][] = [
            [decision({ verdict: 'deny' })],
            [decision(), packet(), action()],
            [decision({ verdict: 'partial' }), packet(), action()],
            [decision({ verdict: 'unknown' }), packet(), action()],
            [action(), packet()],
        ];
        for (const observations of claims) {
            const claim = claimLevelOf(observations);
            for (const primitives of ['none', 'partial', 'verified'] as const) {
                const result = hybridize(claim, recordOf(primitives), CONSULTED(true));
                assert.notEqual(result.level, 'allow', `degraded window yielded allow for claim=${claim.level}`);
            }
        }
    });

    // INV-HY-6 — identical input ⇒ identical output, including key order.
    test('INV-HY-6: determinism — identical input yields JSON.stringify-equal output (and inputs are untouched)', () => {
        for (const cell of POLICY_TABLE) {
            const stripped = () => ({
                claim: claimLevelOf(structuredClone(cell.claim)),
                record: recordOf(structuredClone(cell.primitives)),
            });
            const left = stripped();
            const right = stripped();
            const before = JSON.stringify([left.claim, left.record]);
            const a = JSON.stringify(hybridize(left.claim, left.record, CONSULTED(cell.degraded === true)));
            const b = JSON.stringify(hybridize(right.claim, right.record, CONSULTED(cell.degraded === true)));
            assert.equal(a, b, `non-deterministic output for ${cell.name}`);
            assert.equal(JSON.stringify([left.claim, left.record]), before, 'hybridize mutated its input');
        }
    });

    // INV-HY-8 — decidedBy absent when primitives were not consulted; present when they were.
    test('INV-HY-8: no consult ⇒ NO decidedBy key at all (absent ≠ "claim")', () => {
        const claim = claimLevelOf([decision(), packet(), action()]);
        for (const record of [null, undefined, recordOf('verified')]) {
            const result = hybridize(claim, record, UNCONSULTED());
            assert.equal(Object.keys(result).includes('decidedBy'), false);
            assert.equal(JSON.stringify(result).includes('decidedBy'), false);
            assert.equal(result.level, 'allow');
        }
        // A record that cannot derive (defensive) also consults nothing and decides nothing.
        const broken = { ...recordOf('verified') } as unknown as CollectorRecord;
        Object.defineProperty(broken, 'reads', { get() { throw new Error('hostile record'); } });
        const hostile = hybridize(claim, broken, CONSULTED());
        assert.equal(Object.keys(hostile).includes('decidedBy'), false);
        assert.equal(hostile.level, 'allow');
    });

    // INV-HY-7 — the pass-through is the claim verdict, exactly.
    test('INV-HY-7: hybridize is a byte-identical pass-through without a consulted record', () => {
        const observations: Obs[][] = [
            [decision({ verdict: 'deny' })],
            [decision()],
            [decision(), packet()],
            [decision(), packet(), action()],
            [decision({ verdict: 'unknown' })],
            [decision({ verdict: 'partial' })],
            [action(), packet()],
            [{ event: 'prompt.submitted', evidence: { userQuery: 'hi' } }],
        ];
        for (const items of observations) {
            const claim = claimLevelOf(items);
            const result = hybridize(claim, null, UNCONSULTED());
            // hybridize returns the claim's own level and gaps, value for value, plus its two
            // bookkeeping fields — and nothing else.
            assert.deepEqual(result, {
                level: claim.level,
                gaps: claim.gaps,
                changed: false,
                reason: 'NO_PRIMITIVES_CONSULTED',
            });
            assert.equal(Object.keys(result).includes('decidedBy'), false);
        }
    });
});

// ————————————————————————————————— the service: hybridize is wired between adjudicate and insert ——

class HybridLedger implements EvidenceLedger {
    private readonly byId = new Map<string, EvidenceRecord>();
    async appendBatch(records: ReadonlyArray<EvidenceRecord>) {
        return records.map((record) => {
            const seen = this.byId.get(record.eventId);
            if (seen) return { record: seen, created: false };
            this.byId.set(record.eventId, record);
            return { record, created: true };
        });
    }
    async list(consumerId: string): Promise<EvidenceRecord[]> {
        return [...this.byId.values()].filter((record) => record.consumerId === consumerId);
    }
    async get(_consumerId: string, eventId: string): Promise<EvidenceRecord | null> {
        return this.byId.get(eventId) ?? null;
    }
}

/** The real S2 collector, over a temp root, reading the window the verdict hands it. */
function realCollector(store: InMemoryVerdictObsRepo): HybridCollector {
    return new EvidenceCollectorService(store, new EvidenceIngestService(new HybridLedger()));
}

/** A collector whose output the test dictates, and which records that it was called at all. */
function stubCollector(record: CollectorRecord | Record<string, unknown> | null, calls: { n: number } = { n: 0 }): HybridCollector {
    return {
        async collectTurn(_consumerId: string, _traceId: string, opts: { observations: unknown[]; limit: number }) {
            calls.n += 1;
            assert.equal(opts.limit, TRACE_OBSERVATION_LIMIT);
            return { record: record as CollectorRecord };
        },
    };
}

describe('M2.2 S1 — VerdictService: hybrid wiring', () => {
    // INV-HY-7 (service level): no collector ⇒ the stored row is byte-identical to today's.
    test('INV-HY-7: no collector ⇒ stored verdict byte-identical to the pre-hybrid row, decidedBy ABSENT', async () => {
        const consumerId = 'verdict-hybrid';
        const store = await setup(consumerId);
        await observe(store, consumerId, 'trace-nohy', [decision(), packet(), action()]);

        const stored = await new VerdictService(store).ensureVerdict(consumerId, 'trace-nohy');
        const expected = adjudicate(consumerId, [decision(), packet(), action()]);

        assert.equal(stored.level, expected.level);
        assert.equal(stored.score, expected.score);
        assert.equal(stored.basis, expected.basis);
        assert.deepEqual(stored.gaps, expected.gaps);
        assert.equal(Object.keys(stored).includes('decidedBy'), false);
        assert.deepEqual(Object.keys(stored).sort(), [
            'actor', 'basis', 'computedAt', 'consumerId', 'gaps', 'level', 'receiptId', 'ruleRefs', 'score', 'traceId',
        ]);
        // Every field, value for value, against adjudicate's own result plus the row's metadata. The
        // clock is the one field this slice does not own; insertion ORDER is the store's, not a field.
        const { computedAt: _a, ...actual } = stored as unknown as Record<string, unknown>;
        const { computedAt: _b, ...reference } = { ...expected, traceId: 'trace-nohy', consumerId, receiptId: null } as Record<string, unknown>;
        const canonical = (value: Record<string, unknown>) => JSON.stringify(Object.keys(value).sort().map((key) => [key, value[key]]));
        assert.equal(canonical(actual), canonical(reference));
        assert.equal(actual.level, 'allow');
        assert.equal(actual.score, 100);
    });

    test('a collector is consulted exactly once and can demote the stored allow to partial', async () => {
        const consumerId = 'verdict-hybrid';
        const store = await setup(consumerId);
        await observe(store, consumerId, 'trace-demote', [decision(), packet(), action()]);
        const calls = { n: 0 };
        const service = new VerdictService(store, { collector: stubCollector(recordOf('none'), calls) });

        const stored = await service.ensureVerdict(consumerId, 'trace-demote');
        assert.equal(calls.n, 1);
        assert.equal(stored.level, 'partial');
        assert.deepEqual(stored.gaps.map((gap) => gap.code), ['EVIDENCE_CLAIMED_UNPROVEN']);
        assert.equal((stored as any).decidedBy, 'both');
        // The score is re-derived from the gaps actually stored, never left at adjudicate's.
        assert.equal(stored.score, 75);
    });

    test('an allow with verified primitives is stored as allow, decidedBy both, score 100', async () => {
        const consumerId = 'verdict-hybrid';
        const store = await setup(consumerId);
        await observe(store, consumerId, 'trace-allow', [decision(), packet(), action()]);
        const service = new VerdictService(store, { collector: stubCollector(recordOf('verified')) });

        const stored = await service.ensureVerdict(consumerId, 'trace-allow');
        assert.equal(stored.level, 'allow');
        assert.deepEqual(stored.gaps, []);
        assert.equal(stored.score, 100);
        assert.equal((stored as any).decidedBy, 'both');
    });

    test('a THROWING collector is reported and swallowed: the claim verdict is stored unchanged (no decidedBy)', async () => {
        const consumerId = 'verdict-hybrid';
        const store = await setup(consumerId);
        await observe(store, consumerId, 'trace-throw', [decision(), packet(), action()]);
        const errors: unknown[] = [];
        const boom: HybridCollector = { async collectTurn() { throw new Error('collector down'); } };
        const options: VerdictOptions = { collector: boom, onHybridError: (error) => { errors.push(error); throw new Error('reporter down'); } };

        const stored = await new VerdictService(store, options).ensureVerdict(consumerId, 'trace-throw');
        assert.equal(errors.length, 1);
        assert.match(String((errors[0] as Error).message), /collector down/);
        assert.equal(stored.level, 'allow');
        assert.equal(stored.score, 100);
        assert.equal(Object.keys(stored).includes('decidedBy'), false);
    });

    // INV-HY-5 at the service level: a full window (degraded) never stores an allow.
    test('INV-HY-5: a degraded window is never stored as allow, even with a verified record', async () => {
        const consumerId = 'verdict-degraded';
        const store = await setup(consumerId);
        const items: Obs[] = [decision(), packet(), action()];
        // A window that returned exactly the limit ⇒ degraded=true. The turn's own rows are in it.
        const full: Obs[] = [...items];
        while (full.length < TRACE_OBSERVATION_LIMIT) {
            full.push({ event: 'prompt.submitted', evidence: { userQuery: `padding-${full.length}` } });
        }
        await observe(store, consumerId, 'trace-degraded', full);
        const report = await new VerdictService(store, { collector: stubCollector(recordOf('verified')) })
            .ensureVerdictWithReport(consumerId, 'trace-degraded');
        // What today's adjudicate alone would store for this same window: an allow.
        assert.equal(adjudicate(consumerId, items).level, 'allow');
        assert.equal(report.degraded, true);
        assert.equal(report.verdict.level, 'partial');
        assert.deepEqual(report.verdict.gaps.map((gap) => gap.code), ['VERDICT_CLAIM_UNCHECKABLE']);
        assert.equal((report.verdict as any).decidedBy, 'both');
    });

    // The real collector, end to end: the host cites a packet it never verified.
    test('end-to-end (real S2 collector): allow + unverified packet ⇒ partial + EVIDENCE_CLAIMED_UNPROVEN', async () => {
        const consumerId = 'verdict-e2e';
        const store = await setup(consumerId);
        await observe(store, consumerId, 'trace-e2e', [
            decision({ jev: JEK_AUTO }),
            packet(),
            action(),
            { event: 'evidence.packet', evidence: { specVersion: '1', items: [UNVERIFIED_ITEM] } },
        ]);
        const report = await new VerdictService(store, { collector: realCollector(store) })
            .ensureVerdictWithReport(consumerId, 'trace-e2e');

        assert.equal(report.degraded, false);
        assert.equal(report.verdict.level, 'partial');
        assert.deepEqual(report.verdict.gaps.map((gap) => gap.code), ['EVIDENCE_CLAIMED_UNPROVEN']);
        assert.equal((report.verdict as any).decidedBy, 'both');
        // The row is persisted, not only returned.
        assert.deepEqual(await store.getTurnVerdict(consumerId, 'trace-e2e'), report.verdict);
    });

    test('the stored row round-trips through the store with decidedBy intact when consulted', async () => {
        const consumerId = 'verdict-hybrid';
        const store = await setup(consumerId);
        await observe(store, consumerId, 'trace-round', [decision(), packet(), action()]);
        const service = new VerdictService(store, { collector: stubCollector(recordOf('none')) });
        const first = await service.ensureVerdict(consumerId, 'trace-round');
        const again = await service.ensureVerdict(consumerId, 'trace-round');
        assert.equal((again as any).decidedBy, 'both');
        assert.equal(again.computedAt, first.computedAt);
    });

    test('VERDICT_GAPS gained exactly the three hybrid gaps, each {code, what, consequence}', () => {
        for (const code of ['PRIMITIVES_REFUTE_DENY', 'EVIDENCE_CLAIMED_UNPROVEN', 'VERDICT_CLAIM_UNCHECKABLE']) {
            const gap = VERDICT_GAPS[code];
            assert.ok(gap, `${code} must be in VERDICT_GAPS`);
            assert.equal(gap.code, code);
            assert.ok(gap.what.length > 0 && gap.consequence.length > 0);
        }
        // The collector's disagreement code is a DIFFERENT vocabulary and is not a verdict gap.
        assert.equal(VERDICT_GAPS.CLAIM_UNCHECKABLE, undefined);
        assert.deepEqual(Object.keys(VERDICT_GAPS).filter((key) => /PRIMITIVES_REFUTE|CLAIMED_UNPROVEN|UNCHECKABLE/.test(key)),
            ['PRIMITIVES_REFUTE_DENY', 'EVIDENCE_CLAIMED_UNPROVEN', 'VERDICT_CLAIM_UNCHECKABLE']);
    });
});
