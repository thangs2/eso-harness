import {
    JEV_BANDS,
    JEV_MODES,
    jevDecisionFor,
    type JevBand,
    type JevDecisionKind,
    type JevMode,
} from '../observations/event-contract.js';
import type {
    ClaimPrimitive,
    CollectorDisagreement,
    CollectorRecord,
    PacketPrimitive,
    ReadPrimitive,
    SettledJev,
} from './evidence-collector.logic.js';

/**
 * M2.1 (ESO-640) — the shadow comparator.
 *
 * The host states a judgement (its `evidence.jev` band/decision) and cites what it did (a packet,
 * reads, calls). ESO observed the same turn for itself. This module checks the claim against those
 * observations and names every place they part ways. It is a PURE function of one record: no clock,
 * no I/O, no randomness — so its determinism is provable in-module (AC-4), and persisting the
 * compared verdict byte-identically is S3's proof, not this module's.
 *
 * Rules:
 *   - No jev ⇒ `disagreement: []` (INV-EVCO-05). An absent claim cannot contradict anything; the
 *     absence is carried by `claim.jev: null`, never fabricated into a disagreement.
 *   - Every disagreement names WHAT differs (`what`) and WHICH primitives refute it (`evidence`),
 *     and sorts by `code` then `evidence` so the output is independent of comparison order.
 *   - "Derived level" is a declared mapping, not a learned one: the weakest proof the claim names
 *     decides what ESO could have sustained.
 */

/** What ESO could sustain for the turn, derived only from observed primitives. */
export const DERIVED_LEVELS = ['none', 'partial', 'verified'] as const;
export type DerivedLevel = (typeof DERIVED_LEVELS)[number];

export const DISAGREEMENT_CODES = [
    /** The claim cites evidence, but ESO saw no primitive at all (INV-EVCO-26). */
    'CLAIM_WITHOUT_PRIMITIVES',
    /** The claim cites a packet, and at least one item is unverified or hashes to nothing. */
    'CLAIMED_EVIDENCE_UNVERIFIED',
    /** The claim names an evidence item ESO never saw — no packet item, no read. */
    'CLAIMED_EVIDENCE_ABSENT',
    /** The claim leans on a read whose bytes ESO could not hash (INV-EVCO-03). */
    'READ_NOT_VERIFIABLE',
    /** The jev decision does not match JEK's deterministic mapping of the band it reports. */
    'CLAIM_SELF_INCONSISTENT',
    /** The jev band claims more proof than the observed primitives support. */
    'CLAIM_OVERSTATED',
    /** The observation window was clipped (`degraded`) — absent primitives may be unseen ones. */
    'CLAIM_UNCHECKABLE',
] as const;
export type DisagreementCode = (typeof DISAGREEMENT_CODES)[number];

/** Which jev bands and decisions count as "citing evidence" — the modes that assert a judgement. */
const ASSERTING_MODES: ReadonlySet<string> = new Set(['shadow', 'active']);

/**
 * The decisions each band can yield, DERIVED from the one statement of the relation
 * (`event-contract.ts`: `jevDecisionFor`). Nothing here restates it: if P8 changes which decision a
 * band yields, this comparator follows without an edit, and there is no second source to drift.
 *
 * A host that reports band `confirm` and decision `auto` has contradicted itself; ESO does not
 * guess which half was meant.
 */
const DECISION_FOR_BAND: Readonly<Record<JevBand, readonly JevDecisionKind[]>> = (() => {
    // A plain loop, not `fromEntries`: it builds the `Record<JevBand, …>` directly, so the compiler
    // proves every band has an entry instead of trusting a cast.
    const table = {} as Record<JevBand, readonly JevDecisionKind[]>;
    for (const band of JEV_BANDS) {
        const allowed = new Set<JevDecisionKind>();
        for (const mode of JEV_MODES) {
            const decision = jevDecisionFor(mode, band);
            if (decision !== null) allowed.add(decision);
        }
        table[band] = Object.freeze([...allowed].sort());
    }
    return Object.freeze(table);
})();

/** What each band needs before ESO would have sustained it. */
const LEVEL_FOR_BAND: Record<string, DerivedLevel> = {
    auto: 'verified',
    confirm: 'partial',
    open: 'none',
};

/**
 * Reads ESO performed itself are the only ones that can be verified (INV-EVCO-03). A read without
 * an explicit `unverifiable: false` is treated as unverifiable: absent proof is never read as proof.
 *
 * F-3: the verdict lives on the `observed` half only. A read entry is never read through the host's
 * claim — the path is echoed for the human reader, but it decides nothing.
 */
function hashedReads(record: CollectorRecord): ReadPrimitive[] {
    return (Array.isArray(record?.reads) ? record.reads : [])
        .filter((read) => read?.observed && read.observed.unverifiable === false && typeof read.observed.sha256 === 'string');
}

function unverifiableReads(record: CollectorRecord): ReadPrimitive[] {
    return (Array.isArray(record?.reads) ? record.reads : []).filter((read) => read?.observed?.unverifiable !== false);
}

function itemCount(packet: PacketPrimitive | undefined): number {
    return Array.isArray(packet?.items) ? packet.items.length : 0;
}

/**
 * The weakest proof the claim names. An empty record is `none` whatever the claim says (there is
 * nothing to sustain it with); an unverified packet, or reads with no verifiable bytes, cap the
 * turn at `partial`; a verified packet or a hashed read reaches `verified`. Reads are counted only
 * when `unverifiable: false` — a read ESO could not hash proves nothing (INV-EVCO-03).
 */
export function derivedLevelOf(record: CollectorRecord): DerivedLevel {
    const packet = record?.packet;
    const packetPresent = packet?.present === true || itemCount(packet) > 0;
    const packetVerified = packet?.verified === true;
    const allReads = Array.isArray(record?.reads) ? record.reads : [];
    const reads = hashedReads(record);
    if (!packetPresent && allReads.length === 0) return 'none';
    if (packetPresent && !packetVerified) return 'partial';
    if (packetVerified || reads.length > 0) return 'verified';
    return 'partial';
}

function meets(derived: DerivedLevel, needed: DerivedLevel): boolean {
    return DERIVED_LEVELS.indexOf(derived) >= DERIVED_LEVELS.indexOf(needed);
}

function compareText(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

function disagreement(code: DisagreementCode, what: string, evidence: string): CollectorDisagreement {
    return { code, what, evidence };
}

/**
 * Check one collected record's observed primitives against the host's claim. Pure and total: a
 * record missing any field yields the disagreements that can still be established, never a throw.
 */
export function compareToClaim(record: CollectorRecord): CollectorDisagreement[] {
    const finding: CollectorDisagreement[] = [];
    const claim: ClaimPrimitive | null = record?.claim ?? null;
    // Nullish, not null: a jev that did not come through the reducer may carry `undefined` fields.
    const jev: SettledJev | null = claim?.jev ?? null;

    // INV-EVCO-05: no jev ⇒ nothing to compare ⇒ no disagreement, ever.
    if (!jev) return finding;

    const packet = record?.packet;
    // Total over malformed rows (INV-EVCO-09): a null entry in the list is skipped, never dereferenced.
    const reads = (Array.isArray(record?.reads) ? record.reads : []).filter((read) => read !== null && typeof read === 'object');
    const calls = (Array.isArray(record?.calls) ? record.calls : []).filter((call) => call !== null && typeof call === 'object');
    const primitives = (typeof record?.empty?.primitives === 'number' ? record.empty.primitives : 0);
    const asserting = jev.mode != null && ASSERTING_MODES.has(jev.mode);
    // What the host cited, counted from its own rows; a record without them falls back to primitives.
    const cited = {
        reads: typeof record?.cited?.reads === 'number' ? record.cited.reads : reads.length,
        calls: typeof record?.cited?.calls === 'number' ? record.cited.calls : calls.length,
        packetItems: typeof record?.cited?.packetItems === 'number' ? record.cited.packetItems : itemCount(packet),
    };
    const citesEvidence = cited.reads > 0 || cited.calls > 0 || cited.packetItems > 0;

    // (1) The claim cites evidence while ESO observed nothing at all.
    if (asserting && citesEvidence && primitives === 0) {
        finding.push(disagreement(
            'CLAIM_WITHOUT_PRIMITIVES',
            `claim.mode=${jev.mode} cites ${cited.packetItems} packet item(s), ${cited.reads} read(s) and ${cited.calls} call(s), but the turn yielded 0 primitives`,
            `record.empty.primitives=0 (reads=0, calls=${calls.length}, packet.items=0)`,
        ));
    }

    // (2) The claim cites a packet whose items are not verified.
    if (asserting && packet?.present === true && packet.verified !== true) {
        const unverified = (Array.isArray(packet.items) ? packet.items : [])
            .filter((item) => item !== null && typeof item === 'object' && (item.status !== 'verified' || item.hash === null))
            .map((item) => item.id || '(no id)')
            .sort(compareText);
        finding.push(disagreement(
            'CLAIMED_EVIDENCE_UNVERIFIED',
            `claim cites an evidence packet, but packet.verified is ${String(packet.verified)}`,
            unverified.length > 0
                ? `packet item(s) unverified: ${unverified.join(', ')}`
                : 'packet present with no verified items',
        ));
    }

    // (3) A cited evidence item is a claim ESO cannot tie to anything it observed: it has no hash to
    // check, or a hash ESO never reproduced. A claim is not required to enumerate everything it
    // consulted, so "not in this turn's primitives" is not by itself a disagreement.
    const contended = (Array.isArray(packet?.items) ? packet.items : [])
        .filter((item) => item !== null && typeof item === 'object' && item.status !== 'verified' && item.id !== '')
        .map((item) => `${item.id}[${item.hash === null ? 'no hash' : 'unverified'}]`);
    if (asserting && contended.length > 0) {
        finding.push(disagreement(
            'CLAIMED_EVIDENCE_ABSENT',
            `claim cites ${contended.length} evidence item(s) with no verified hash for ESO to match`,
            `contended: ${contended.sort(compareText).join(', ')}; hashed reads=${hashedReads(record).length}`,
        ));
    }

    // (4) A read the claim could lean on has no verifiable bytes.
    const unverifiable = unverifiableReads(record);
    if (asserting && unverifiable.length > 0) {
        finding.push(disagreement(
            'READ_NOT_VERIFIABLE',
            `${unverifiable.length} of ${reads.length} read(s) carry no sha256 ESO can resolve under the consumer root`,
            unverifiable
                .map((read) => `${read?.claim?.path || '(no path)'}[${read?.observed?.reason ?? 'unverifiable'}]`)
                .sort(compareText)
                .join(', '),
        ));
    }

    // (5) The jev contradicts the contract's own (mode, band) → decision relation.
    //
    // QC-1 gate: the expected decision must be computed FROM THE REPORTED MODE. An earlier version
    // unioned the relation over every mode, which silently discarded the mode dimension and let 15 of
    // 27 contract-impossible claims through — including `shadow + auto + auto` (a host claiming it never
    // acted while reporting that it did). `jevDecisionFor` is the one statement of the relation and
    // already accounts for `off`/`shadow` (which never consult a band).
    if (jev.decision != null) {
        const band = jev.band ?? null;
        const expected = jevDecisionFor(jev.mode, band);
        if (expected !== null && expected !== jev.decision) {
            finding.push(disagreement(
                'CLAIM_SELF_INCONSISTENT',
                `claim.decision=${jev.decision} is not what mode ${jev.mode}${band ? ` with band ${band}` : ''} can produce`,
                `expected ${expected} for mode ${jev.mode}${band ? ` and band ${band}` : ' (no band)'}`,
            ));
        }
    }

    // (6) The claim's band asserts more proof than the observed primitives support.
    if (jev.band != null && asserting) {
        const needed = LEVEL_FOR_BAND[jev.band];
        const derived = derivedLevelOf(record);
        if (needed !== undefined && !meets(derived, needed)) {
            finding.push(disagreement(
                'CLAIM_OVERSTATED',
                `claim.band=${jev.band} needs derived level ${needed}; observed primitives derive ${derived}`,
                `derived=${derived} (reads hashed=${hashedReads(record).length}, unverifiable=${unverifiable.length}, packet.verified=${String(packet?.verified === true)}, calls=${calls.length})`,
            ));
        }
    }

    // (7) The window was clipped, so "absent" may mean "not seen".
    if (record?.observationWindow?.degraded === true) {
        finding.push(disagreement(
            'CLAIM_UNCHECKABLE',
            'the observation window returned at least its limit, so absent primitives may be unseen rows',
            `observationWindow.limit=${record.observationWindow.limit}, rowsReturned=${record.observationWindow.rowsReturned}`,
        ));
    }

    // INV-EVCO-27 for the comparator's own output: stable order, independent of check order.
    return finding.sort((left, right) =>
        compareText(left.code, right.code)
        || compareText(left.evidence, right.evidence)
        || compareText(left.what, right.what));
}
