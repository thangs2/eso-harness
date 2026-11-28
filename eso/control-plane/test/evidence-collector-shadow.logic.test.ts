import { describe, expect, it } from 'bun:test';

import type { CollectorRecord } from '../src/modules/evidence-collector/evidence-collector.logic.js';
import { collectTurnPrimitives } from '../src/modules/evidence-collector/evidence-collector.logic.js';
import {
    DISAGREEMENT_CODES,
    compareToClaim,
    derivedLevelOf,
} from '../src/modules/evidence-collector/collector-shadow.logic.js';

/**
 * M2.1 S1 — the shadow comparator. `compareToClaim` is pure, so its determinism is proved here;
 * persisting the compared verdict byte-identically is S3's proof and is not attempted in this file.
 */

const HASH_A = 'a'.repeat(64);

function record(overrides: Record<string, unknown> = {}): CollectorRecord {
    return collectTurnPrimitives({
        consumerId: 'consumer-1',
        consumerRoot: '/srv/consumer',
        turn: { traceId: 'trace-1', workerId: 'worker-1', hostStep: 1 },
        collectedAt: '2026-11-28T10:00:00.000Z',
        observationWindow: { limit: 500, rowsReturned: 0 },
        observations: [],
        reads: [],
        calls: [],
        claimJev: null,
        packetItems: [],
        packet: { present: false, specVersion: null },
        ...overrides,
    } as Parameters<typeof collectTurnPrimitives>[0]);
}

const JEV_OK = { mode: 'active', consent: true, band: 'confirm', decision: 'confirm', confidence: 0.7 };

function codes(recordWithClaim: CollectorRecord): string[] {
    return compareToClaim(recordWithClaim).map((entry) => entry.code).sort();
}

describe('collector-shadow.logic — compareToClaim', () => {
    it('INV-EVCO-05 no jev ⇒ no disagreement, ever (absent claim is a marker, never a finding)', () => {
        const withoutJev = record({
            observations: [{ id: 'o1', event: 'action.recorded', evidence: { tool: 'Read', files: ['src/a.ts'] } }],
            packetItems: [{ id: 'i1', kind: 'file' }],
            packet: { present: true, specVersion: '1' },
            observationWindow: { limit: 1, rowsReturned: 1 },
        });
        expect(withoutJev.claim.jev).toBeNull();
        // The record does cite evidence: one packet item with no hash, reduced to an unverified
        // primitive. So the only reason nothing disagrees is the absent jev (INV-EVCO-05).
        expect(withoutJev.cited.packetItems).toBe(1);
        expect(withoutJev.packet.items[0].status).toBe('unverified');
        expect(compareToClaim(withoutJev)).toEqual([]);
        expect(codes(withoutJev)).toEqual([]);
    });

    it('a claim ESO can sustain produces no disagreement', () => {
        const recordWithClaim = record({
            reads: [{ path: 'src/a.ts', sha256: HASH_A }],
            claimJev: JEV_OK,
        });
        expect(compareToClaim(recordWithClaim)).toEqual([]);
        expect(derivedLevelOf(recordWithClaim)).toBe('verified');
    });

    it('AC-4 #1 claim.mode=active cites evidence but the turn yielded zero primitives', () => {
        // A call row whose tool is malformed: the claim cites a call, ESO reduces no primitive from it.
        const recordWithClaim = record({
            claimJev: { ...JEV_OK, band: 'open', decision: 'ask' },
            observations: [{ id: 'o1', event: 'action.recorded', evidence: { tool: 7, files: [] } }],
            observationWindow: { limit: 10, rowsReturned: 1 },
        });
        const findings = compareToClaim(recordWithClaim);
        expect(findings.map((entry) => entry.code)).toEqual(['CLAIM_WITHOUT_PRIMITIVES']);
        const noPrimitives = findings[0];
        expect(noPrimitives.what).toBe('claim.mode=active cites 0 packet item(s), 0 read(s) and 1 call(s), but the turn yielded 0 primitives');
        expect(noPrimitives.evidence).toBe('record.empty.primitives=0 (reads=0, calls=0, packet.items=0)');
        expect(derivedLevelOf(recordWithClaim)).toBe('none');
    });

    it('AC-4 #2 claim cites evidence but packet.verified is false', () => {
        const recordWithClaim = record({
            claimJev: JEV_OK,
            packetItems: [{ id: 'i1', kind: 'file' }],
            packet: { present: true, specVersion: '1' },
        });
        const findings = compareToClaim(recordWithClaim);
        // band=confirm needs only `partial`, so the packet is the sole ground for disagreement here.
        expect(findings.map((entry) => entry.code)).toEqual(['CLAIMED_EVIDENCE_ABSENT', 'CLAIMED_EVIDENCE_UNVERIFIED']);
        const unverified = findings.find((entry) => entry.code === 'CLAIMED_EVIDENCE_UNVERIFIED');
        expect(unverified).toEqual({
            code: 'CLAIMED_EVIDENCE_UNVERIFIED',
            what: 'claim cites an evidence packet, but packet.verified is false',
            evidence: 'packet item(s) unverified: i1',
        });
        // It also names the item ESO has no verified hash for, and caps the derived level.
        expect(findings.find((entry) => entry.code === 'CLAIMED_EVIDENCE_ABSENT')?.evidence).toBe('contended: i1[no hash]; hashed reads=0');
        expect(derivedLevelOf(recordWithClaim)).toBe('partial');
    });

    it('AC-4 #3 claim band versus derived level: an unverifiable read cannot carry band=auto', () => {
        const recordWithClaim = record({
            claimJev: { ...JEV_OK, band: 'auto', decision: 'auto' },
            reads: [{ path: 'src/a.ts' }],
        });
        const overstated = compareToClaim(recordWithClaim).find((entry) => entry.code === 'CLAIM_OVERSTATED');
        expect(overstated).toEqual({
            code: 'CLAIM_OVERSTATED',
            what: 'claim.band=auto needs derived level verified; observed primitives derive partial',
            evidence: 'derived=partial (reads hashed=0, unverifiable=1, packet.verified=false, calls=0)',
        });
        expect(derivedLevelOf(recordWithClaim)).toBe('partial');
    });

    it('AC-4 #4 the jev contradicts JEK’s band → decision mapping', () => {
        const recordWithClaim = record({
            claimJev: { mode: 'shadow', consent: true, band: 'open', decision: 'auto' },
            reads: [{ path: 'src/a.ts', sha256: HASH_A }],
        });
        const inconsistent = compareToClaim(recordWithClaim).find((entry) => entry.code === 'CLAIM_SELF_INCONSISTENT');
        expect(inconsistent?.what).toBe('claim.decision=auto is not what mode shadow with band open can produce');
        expect(inconsistent?.evidence).toBe('expected observe for mode shadow and band open');
    });

    it('AC-4 #5 a read ESO could not hash is named by path and reason', () => {
        const recordWithClaim = record({
            claimJev: JEV_OK,
            reads: [{ path: 'src/a.ts', sha256: HASH_A }, { path: 'src/b.ts' }, { path: '../../etc/passwd', sha256: 'junk' }],
        });
        const readFinding = compareToClaim(recordWithClaim).find((entry) => entry.code === 'READ_NOT_VERIFIABLE');
        expect(readFinding?.what).toBe('2 of 3 read(s) carry no sha256 ESO can resolve under the consumer root');
        expect(readFinding?.evidence).toBe('etc/passwd[sha256-malformed], src/b.ts[sha256-missing]');
    });

    it('AC-4 #6 a degraded observation window makes every absence uncheckable', () => {
        const recordWithClaim = record({
            claimJev: JEV_OK,
            reads: [{ path: 'src/a.ts' }],
            observations: [{ id: 'o1', event: 'action.recorded', evidence: { tool: 'Read', files: ['src/a.ts'] } }],
            observationWindow: { limit: 1, rowsReturned: 1 },
        });
        const uncheckable = compareToClaim(recordWithClaim).find((entry) => entry.code === 'CLAIM_UNCHECKABLE');
        expect(uncheckable).toEqual({
            code: 'CLAIM_UNCHECKABLE',
            what: 'the observation window returned at least its limit, so absent primitives may be unseen rows',
            evidence: 'observationWindow.limit=1, rowsReturned=1',
        });
    });

    it('every disagreement names what differs and which primitive refutes it', () => {
        const recordWithClaim = record({
            claimJev: { ...JEV_OK, band: 'auto', decision: 'auto' },
            // S2 counted 2 calls it could reduce no primitive from — they are cited, never primitives.
            cited: { calls: 2 },
            reads: [{ path: 'src/b.ts' }],
            packetItems: [{ id: 'i1', kind: 'file', hash: HASH_A }],
            packet: { present: true, specVersion: '1' },
            observationWindow: { limit: 2, rowsReturned: 2 },
        });
        const findings = compareToClaim(recordWithClaim);
        // Two primitives exist, so CLAIM_WITHOUT_PRIMITIVES is the one code that must NOT appear.
        expect(findings.map((entry) => entry.code)).toEqual([
            'CLAIMED_EVIDENCE_ABSENT',
            'CLAIMED_EVIDENCE_UNVERIFIED',
            'CLAIM_OVERSTATED',
            'CLAIM_UNCHECKABLE',
            'READ_NOT_VERIFIABLE',
        ]);
        for (const entry of findings) {
            expect(DISAGREEMENT_CODES).toContain(entry.code as never);
            expect(entry.what.length).toBeGreaterThan(0);
            expect(entry.evidence.length).toBeGreaterThan(0);
        }
    });

    it('a mode that asserts nothing (mode=off) is not compared as a claim', () => {
        const recordWithClaim = record({
            claimJev: { mode: 'off', consent: false, decision: 'ask' },
            reads: [{ path: 'src/a.ts' }],
        });
        expect(compareToClaim(recordWithClaim)).toEqual([]);
    });

    it('INV-EVCO-06 compareToClaim is byte-identical across calls and across shuffled primitives', () => {
        const base = record({
            claimJev: { ...JEV_OK, band: 'auto', decision: 'auto' },
            reads: [{ path: 'src/a.ts' }, { path: 'src/z.ts', sha256: HASH_A }, { path: 'src/m.ts' }],
            packetItems: [{ id: 'i2', kind: 'file' }, { id: 'i1', kind: 'file' }],
            packet: { present: true, specVersion: '1' },
        });
        const again = record({
            claimJev: { ...JEV_OK, band: 'auto', decision: 'auto' },
            reads: [{ path: 'src/m.ts' }, { path: 'src/a.ts' }, { path: 'src/z.ts', sha256: HASH_A }],
            packetItems: [{ id: 'i1', kind: 'file' }, { id: 'i2', kind: 'file' }],
            packet: { present: true, specVersion: '1' },
        });
        expect(JSON.stringify(compareToClaim(base))).toBe(JSON.stringify(compareToClaim(base)));
        expect(JSON.stringify(compareToClaim(again))).toBe(JSON.stringify(compareToClaim(base)));
        expect(compareToClaim(base).length).toBeGreaterThan(1);
    });

    it('does not mutate the record it compares', () => {
        const target = record({
            claimJev: { ...JEV_OK, band: 'auto', decision: 'auto' },
            reads: [{ path: 'src/a.ts' }],
            packetItems: [{ id: 'i1', kind: 'file' }],
            packet: { present: true, specVersion: '1' },
        });
        const before = JSON.stringify(target);
        compareToClaim(target);
        expect(JSON.stringify(target)).toBe(before);
    });

    it('INV-EVCO-09 malformed records never throw — they yield no fabricated claim', () => {
        const junk: unknown[] = [
            undefined, null, {}, { claim: null }, { claim: {} }, { claim: { jev: 'active' } },
            { claim: { jev: {} } }, { claim: { jev: { mode: 'active' } } },
            { claim: { jev: { mode: 'active', band: 'auto' } }, reads: 'x', packet: null, calls: 1, empty: 'no' },
            { claim: { jev: { mode: 'active', band: 'zzz', decision: 7 } }, reads: [null, {}], packet: { items: 'x' } },
            { observationWindow: null },
        ];
        for (const malformed of junk) {
            let findings: unknown;
            expect(() => { findings = compareToClaim(malformed as CollectorRecord); }).not.toThrow();
            expect(Array.isArray(findings)).toBe(true);
            for (const entry of findings as Array<Record<string, unknown>>) {
                expect(DISAGREEMENT_CODES).toContain(entry.code as never);
                expect(typeof entry.what).toBe('string');
                expect(typeof entry.evidence).toBe('string');
            }
        }
        // A jev whose mode survived normalisation still compares; nothing is invented for the rest.
        expect(codes({ claim: { trust: 'host-reported', jev: { mode: 'active' } } } as unknown as CollectorRecord)).toEqual([]);
    });
});

describe('QC-1 gate — self-consistency must read the reported MODE', () => {
    // The contract's relation is (mode, band) → decision. An earlier table unioned over every mode,
    // discarding the mode dimension; these triples are all impossible yet were accepted.
    const IMPOSSIBLE: ReadonlyArray<{ mode: string; band: string; decision: string }> = [
        { mode: 'off', band: 'auto', decision: 'auto' },
        { mode: 'off', band: 'auto', decision: 'observe' },
        { mode: 'off', band: 'confirm', decision: 'confirm' },
        { mode: 'off', band: 'confirm', decision: 'observe' },
        { mode: 'off', band: 'open', decision: 'observe' },
        { mode: 'shadow', band: 'auto', decision: 'auto' },
        { mode: 'shadow', band: 'auto', decision: 'ask' },
        { mode: 'shadow', band: 'confirm', decision: 'confirm' },
        { mode: 'shadow', band: 'confirm', decision: 'ask' },
        { mode: 'shadow', band: 'open', decision: 'ask' },
        { mode: 'active', band: 'auto', decision: 'ask' },
        { mode: 'active', band: 'auto', decision: 'observe' },
        { mode: 'active', band: 'confirm', decision: 'ask' },
        { mode: 'active', band: 'confirm', decision: 'observe' },
        { mode: 'active', band: 'open', decision: 'observe' },
    ];

    for (const triple of IMPOSSIBLE) {
        it(`flags ${triple.mode}/${triple.band}/${triple.decision} as self-contradicting`, () => {
            const recordWithClaim = record({
                claimJev: { mode: triple.mode, consent: true, band: triple.band, decision: triple.decision },
                reads: [{ path: 'src/a.ts', sha256: HASH_A }],
            });
            const codes = compareToClaim(recordWithClaim).map((entry) => entry.code);
            expect(codes).toContain('CLAIM_SELF_INCONSISTENT');
        });
    }

    it('a host claiming mode=shadow never acted, while reporting it DID act (shadow/auto/auto)', () => {
        const recordWithClaim = record({
            claimJev: { mode: 'shadow', consent: true, band: 'auto', decision: 'auto' },
            reads: [{ path: 'src/a.ts', sha256: HASH_A }],
        });
        const inconsistent = compareToClaim(recordWithClaim).find((entry) => entry.code === 'CLAIM_SELF_INCONSISTENT');
        expect(inconsistent?.evidence).toBe('expected observe for mode shadow and band auto');
    });

    it('every REACHABLE (mode, band) → decision stays unflagged', () => {
        const REACHABLE: ReadonlyArray<{ mode: string; band: string | undefined; decision: string }> = [
            { mode: 'off', band: undefined, decision: 'ask' },
            { mode: 'shadow', band: 'auto', decision: 'observe' },
            { mode: 'shadow', band: 'confirm', decision: 'observe' },
            { mode: 'shadow', band: 'open', decision: 'observe' },
            { mode: 'active', band: 'auto', decision: 'auto' },
            { mode: 'active', band: 'confirm', decision: 'confirm' },
            { mode: 'active', band: 'open', decision: 'ask' },
        ];
        for (const cell of REACHABLE) {
            const recordWithClaim = record({
                claimJev: {
                    mode: cell.mode,
                    consent: true,
                    ...(cell.band === undefined ? {} : { band: cell.band }),
                    decision: cell.decision,
                },
                reads: [{ path: 'src/a.ts', sha256: HASH_A }],
                packet: { present: true, verification: 'verified', items: [{ id: 'p', verified: true, sha256: HASH_A }] },
            });
            // Only the self-consistency gate is under test here: a `shadow` claim legitimately trips
            // other codes (it asserts more proof than the turn produced), which is not a contradiction.
            const codes = compareToClaim(recordWithClaim).map((entry) => entry.code);
            expect({ cell, selfInconsistent: codes.includes('CLAIM_SELF_INCONSISTENT') })
                .toEqual({ cell, selfInconsistent: false });
        }
    });
});
