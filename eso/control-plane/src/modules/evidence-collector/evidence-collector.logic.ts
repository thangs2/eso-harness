import type { DecisionJev } from '../observations/event-contract.js';

/**
 * M2.1 (ESO-640) — S1, the PURE half of the evidence-primitives collector.
 *
 * Today the turn verdict trusts the host's own claim (`decision.recorded.evidence.jev`). The
 * collector gathers the primitives ESO can observe for itself and reduces them into one
 * provenance-tagged record per turn. This module is the reduce step only:
 *
 *   pure          — no `fs`, no `crypto`, no `Date.now()`, no `PlatformStore`. The timestamp and
 *                   every path hash arrive as input; I/O (store reads, file reads, hashing) is S2.
 *   total         — never throws, not even on malformed host data (INV-EVCO-09).
 *   deterministic — same input ⇒ byte-identical `JSON.stringify` output (INV-EVCO-06), and the
 *                   output does not depend on the order of the supplied rows (INV-EVCO-27).
 *   lossless      — a read ESO cannot verify is still recorded, flagged `unverifiable: true`
 *                   (INV-EVCO-03); a turn that observed nothing still yields a record with
 *                   `empty: true` (INV-EVCO-26). Silence is never evidence.
 *
 * Provenance (INV-EVCO-02) is impossible to get wrong *in the record's type*: every payload type
 * is the generic `Tagged<T>`, which owns the `trust` field, and `emit()` is its only constructor.
 * An emitter author — the collector here, S2, or S3 — writes `Trust`; what lands in the record
 * carries `Provenance`. A third value cannot be spelled, and a payload cannot arrive un-tagged.
 */

/** The only two provenance values that may exist. The type system makes a third unrepresentable. */
export const PROVENANCE_VALUES = ['eso-observed', 'host-reported'] as const;
export type Provenance = (typeof PROVENANCE_VALUES)[number];

/**
 * What an emitter declares for one field. `'eso-observed'` = ESO measured it itself (it read the
 * file, it counted the rows); `'host-reported'` = it is the host's word, taken as data, never proof.
 */
export type Trust = Provenance;

/**
 * The one generic that stamps provenance. `trust` is the PRIMARY key on purpose: `emit()` builds a
 * `Tagged` from a `Trust`, so a literal that is not `Provenance` fails to compile in the object
 * literal where it is written, and no payload type can be produced without going through it.
 */
export type Tagged<T extends object> = { trust: Trust } & T;

/**
 * `DecisionJev` as supplied by the host. Owned by the observation contract; widened so malformed
 * host JSON can be passed in at all — this reducer never trusts its shape. The unions come from
 * `event-contract.ts` and are narrowed field by field, so a value the contract adds later falls
 * back to the absent marker instead of leaking through.
 */
export type HostJevInput = Omit<DecisionJev, 'mode' | 'band' | 'decision'> & {
    mode?: DecisionJev['mode'] | (string & {});
    band?: DecisionJev['band'] | (string & {});
    decision?: DecisionJev['decision'] | (string & {});
};

/** A narrowed JEV: every field is settled, never guessed from a malformed host value. */
export interface SettledJev {
    mode: DecisionJev['mode'] | null;
    consent: boolean | null;
    confidence: number | null;
    band: DecisionJev['band'] | null;
    decision: DecisionJev['decision'] | null;
    reason: string | null;
}

// ————————————————————————————————— input —————————————————————————————————

/** INV-EVCO-01: one record per turn. */
export interface TurnKey {
    traceId: string;
    workerId: string;
    hostStep: number;
}

export interface CollectorInput {
    /** Where `consumerRoot` is anchored. Named because a hash is meaningless without a base path. */
    consumerId: string;
    consumerRoot: string;
    turn: TurnKey;
    /** Supplied clock reading (INV-EVCO-07): the reducer never reads a clock. */
    collectedAt: string;
    /**
     * Bounds of the store query behind `observations`, supplied not measured (INV-EVCO-04).
     * `rowsReturned` is counted BEFORE the trace filter.
     */
    observationWindow: { limit: number; rowsReturned: number };
    /** Store observation rows of the consumer. Opaque: read per-field, malformed rows kept. */
    observations: unknown;
    /** Reads ESO performed. `sha256` is `null` when the path could not be hashed. */
    reads: unknown;
    /** Tool calls the host reported (`action.recorded` rows). */
    calls: unknown;
    /** `decision.recorded.evidence.jev`, absent when the host supplied none. */
    claimJev: unknown;
    /** `evidence.packet.items`, absent when the host supplied none. */
    packetItems: unknown;
    packet: { present: boolean; specVersion: string | null };
    /**
     * What the host says it cited, counted from rows the reducer cannot turn into primitives — an
     * `action.recorded` row whose `tool` is malformed still cites a call. Optional; defaults to none.
     */
    cited?: { calls?: unknown; reads?: unknown; packetItems?: unknown };
    /**
     * Primitives S2 reduced or carried itself; the floor of `empty.primitives`. Supplied on ONE
     * explicit field, never under the output's own name, so an input can not silently overwrite the
     * record's verdict about itself.
     */
    primitiveCount?: unknown;
}

// ————————————————————————————————— primitives —————————————————————————————————

/** Read status, mirrored into `status` so the record explains itself without rerunning the rule. */
export type ReadStatus = 'hashed' | 'unverifiable';

/**
 * What ESO measured about a read — and the ONLY part of a read that ESO may call its own.
 *
 * Invariant (F-3 / INV-EVCO-02): `sha256` is ESO's, because S2 read the bytes and hashed them; the
 * path, the occurrence count and the row ids are the HOST's, because they arrive on host rows. The
 * two used to share one `Tagged<ReadPrimitive>` labelled `eso-observed`, so a record could claim ESO
 * had observed a path it had merely been told. They are now separate records on the read entry, and
 * this one carries no path at all: there is no field here that could be mistaken for "ESO saw this
 * file".
 */
export interface ReadObservation {
    /** `sha256(<root>/<path>)`, computed by S2. `null` ⇒ ESO could not hash the bytes it was given. */
    sha256: string | null;
    /** True iff the path was resolvable AND `sha256` is present. A read is never dropped. */
    unverifiable: boolean;
    /** Why it is unverifiable, from a closed vocabulary; `null` when it is not. */
    reason: 'path-missing' | 'sha256-missing' | 'sha256-malformed' | null;
    /** Redundant with `unverifiable` so the record can be read without rerunning the rule. */
    status: ReadStatus;
    /** The consumer root ESO hashed under; `null` when nothing was hashed. */
    root: string | null;
}

/** What the host said it read: the path, how often, and which of its rows named it. Never proof. */
export interface ReadClaim {
    /** Consumer-root-relative, `/`-separated, traversal collapsed. Empty ⇒ no path was named. */
    path: string;
    /** Read operations on this path (one per observation row that touched it). */
    occurrences: number;
    /** Which observation rows touched it — the primitive that refutes or supports a claim. */
    sources: string[];
}

/**
 * One read, split by provenance: the host's claim about WHAT was read, and ESO's measurement of
 * WHETHER those bytes hash. Neither half is tagged on its own — `CollectorRecord.reads` holds
 * `{ claim: Tagged<ReadClaim>, observed: Tagged<ReadObservation> }`, so both are stamped by `emit()`
 * and a third provenance value still cannot be spelled.
 */
export interface ReadPrimitive {
    claim: ReadClaim;
    observed: ReadObservation;
}

/**
 * A call primitive's *payload*. It carries no `trust`: the record only ever holds
 * `Tagged<ToolCallPrimitive>`, so a call cannot be emitted or handed on un-tagged (INV-EVCO-02).
 */
export interface ToolCallPrimitive {
    tool: string;
    /** Rows with this tool name. Stays 1,1,2,4… even when other rows are malformed. */
    occurrences: number;
}

export type PacketItemStatus = 'verified' | 'unverified';

/** A packet item's *payload*; the record holds `Tagged<PacketItemPrimitive>` (INV-EVCO-02). */
export interface PacketItemPrimitive {
    id: string;
    kind: string;
    hash: string | null;
    requirementId: string | null;
    /** `true`/`false` when the host stated it, `null` when it did not say. */
    verified: boolean | null;
    status: PacketItemStatus;
    /**
     * Invariantly absent. The observation contract's `EvidencePacketItem` has no path field, and
     * taking one here would let a host assert an unhashed "file" item ESO never read. Kept as a
     * typed `undefined` so the comparator is a compile error.
     */
    path?: undefined;
}

export interface PacketPrimitive {
    present: boolean;
    specVersion: string | null;
    items: Tagged<PacketItemPrimitive>[];
    /** False when an item is unverified or has no hash — the packet is not ESO-verified proof. */
    verified: boolean;
}

export interface ClaimPrimitive {
    /** `null` when the host supplied no `evidence.jev` — an absent claim, never an empty one. */
    jev: Tagged<SettledJev> | null;
}

// ————————————————————————————————— record —————————————————————————————————

export interface ObservationWindowPrimitive {
    limit: number;
    /** Counted BEFORE the trace filter — the number INV-EVCO-04 is measured on. */
    rowsReturned: number;
    /** Rows of this window that named this turn after normalisation. */
    rowsInTrace: number;
    /** Rows of the window that belong to another turn (malformed rows are kept, never rejected). */
    rowsOutsideTrace: number;
    /** Strictly `rowsReturned >= limit`: the query may have clipped the window. */
    degraded: boolean;
}

export interface CollectorDisagreement {
    code: string;
    /** WHAT differs. */
    what: string;
    /** WHICH primitive refutes the claim ("the observation that refutes it"). */
    evidence: string;
}

/**
 * F-6 — the record's own admission that it is shorter than the turn it describes.
 *
 * `at: false` is the honest default (nothing was withheld). `by` names the reason a reader sees the
 * list short: `payload-budget` means the per-item lists were capped to fit the ingest contract's
 * `maxEventBytes`. The COUNTS (`empty.primitives`, `cited.*`) are never capped — they are what the
 * record is compared on — so a truncated record still says how big the turn really was.
 */
export interface CollectorDegradation {
    at: boolean;
    by: 'payload-budget' | null;
    readsDropped: number;
    callsDropped: number;
    packetItemsDropped: number;
}

/** One emitted envelope per turn. `eventId` is derived from the turn key, so a replay is a duplicate. */
export interface CollectorRecord {
    event: 'evidence.collected';
    eventId: string;
    /** Envelope version; S3 persists against it. */
    schemaVersion: number;
    turn: Tagged<TurnKey>;
    collectedAt: Tagged<{ at: string }>;
    consumer: Tagged<{ id: string; root: string }>;
    empty: Tagged<{ empty: boolean; primitives: number }>;
    /** What the host says it cited, counted from the rows it actually sent — not from primitives. */
    cited: Tagged<{ reads: number; calls: number; packetItems: number }>;
    observationWindow: Tagged<ObservationWindowPrimitive>;
    /**
     * One entry per read, split so the record cannot claim ESO observed a path it received:
     * `claim` is the host's word, `observed` is ESO's own hash and verdict.
     */
    reads: { claim: Tagged<ReadClaim>; observed: Tagged<ReadObservation> }[];
    calls: Tagged<ToolCallPrimitive>[];
    packet: Tagged<PacketPrimitive>;
    claim: Tagged<ClaimPrimitive>;
    /** F-6: `at: true` iff the per-item lists were truncated to fit the payload budget. */
    degraded: Tagged<CollectorDegradation>;
    /** Owned by the shadow comparator; always `[]` here (INV-EVCO-05). */
    disagreement: CollectorDisagreement[];
}

export const COLLECTOR_EVENT = 'evidence.collected' as const;
export const COLLECTOR_SCHEMA_VERSION = 1;

// ————————————————————————————————— helpers (pure, total) —————————————————————————————————

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownRecord) : null;
}

/** A field that is absent, not an object, or not an array reads as "no rows supplied". */
function asArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

function textOf(value: unknown): string | null {
    return typeof value === 'string' ? value.trim() : null;
}

function finiteOf(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function booleanOf(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

function oneOf<T extends string>(values: readonly T[], value: unknown): T | null {
    return typeof value === 'string' && (values as readonly string[]).includes(value) ? (value as T) : null;
}

/** INV-EVCO-02 — the one place provenance is stamped. A non-`Provenance` trust does not compile. */
export function emit<T extends object>(trust: Trust, payload: T): Tagged<T> {
    return { trust, ...payload };
}

/**
 * Re-stamp an existing payload with its existing provenance. S2 needs it for ONE case (F-6, the
 * degraded notification): a field the record already owns is rewritten, so its trust is carried
 * over from the record rather than re-declared — S2 names no provenance of its own here.
 */
export const tagged = emit;

/**
 * Deterministic tie-break: code-unit order. Never `localeCompare` — locale ordering would differ
 * between hosts and break the byte-identical promise (INV-EVCO-06) across machines.
 */
function compareText(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

/** Idempotence key (INV-EVCO-01). `1` and `"1"` spell one turn, so a replay is one record. */
export function turnKeyOf(turn: TurnKey): string {
    return `${turn.workerId}@${turn.traceId}#${turn.hostStep}`;
}

function normaliseTurn(turn: unknown): TurnKey {
    const record = asRecord(turn) ?? {};
    return {
        traceId: textOf(record['traceId']) ?? '',
        workerId: textOf(record['workerId']) ?? '',
        // A numeric string is the same step; several equivalent spellings would be several records.
        hostStep: finiteOf(record['hostStep']) ?? finiteOf(Number(textOf(record['hostStep']))) ?? 0,
    };
}

/**
 * Consumer-root-relative path (INV-EVCO-03/INV-EVCO-09). Absolute paths and `..` segments are text,
 * not instructions: they collapse to a relative path that can never escape the root.
 */
export function resolveUnderRoot(raw: unknown): string {
    const text = typeof raw === 'string' ? raw.replace(/\\/g, '/').trim() : '';
    if (!text) return '';
    const segments: string[] = [];
    for (const segment of text.split('/')) {
        if (!segment || segment === '.') continue;
        if (segment === '..') {
            if (segments.length > 0) segments.pop(); // above the root: clamp, never climb out
            continue;
        }
        segments.push(segment);
    }
    return segments.join('/');
}

/**
 * The sha256 as supplied. Lowercase hex of 64 chars is what S2 will produce; anything else cannot
 * be a sha256 and is treated as absent, so a junk host string never fakes a hash.
 */
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function sha256Of(value: unknown): string | null {
    const text = textOf(value)?.toLowerCase() ?? '';
    return SHA256_PATTERN.test(text) ? text : null;
}

/** One supplied read → one primitive. Never returns `null`: a read is never dropped (INV-EVCO-03). */
function settleRead(raw: unknown, consumerRoot: string): ReadPrimitive {
    const record = asRecord(raw) ?? {};
    const path = resolveUnderRoot(record['path']);
    const sha256 = sha256Of(record['sha256']);
    const reason = !path
        ? 'path-missing'
        : sha256 === null
            ? (textOf(record['sha256']) ? 'sha256-malformed' : 'sha256-missing')
            : null;
    const stated = finiteOf(record['occurrences']);
    return {
        claim: {
            path,
            occurrences: stated !== null && stated > 0 ? Math.floor(stated) : 1,
            sources: [],
        },
        observed: {
            sha256,
            unverifiable: reason !== null,
            reason,
            status: reason === null ? 'hashed' : 'unverifiable',
            root: reason === null ? consumerRoot || null : null,
        },
    };
}

/** The read's identity for merging: the path, or the unresolved sentinel for an empty one. */
function readIdentity(read: ReadPrimitive): string {
    return read.claim.path || `\u0000${read.observed.sha256 ?? JSON.stringify(null)}`;
}

function claimJevOf(raw: unknown): Tagged<SettledJev> | null {
    const record = asRecord(raw);
    if (!record) return null;
    return emit('host-reported', {
        mode: oneOf(['off', 'shadow', 'active'] as const, record['mode']),
        consent: booleanOf(record['consent']),
        confidence: finiteOf(record['confidence']),
        band: oneOf(['auto', 'confirm', 'open'] as const, record['band']),
        decision: oneOf(['auto', 'confirm', 'ask', 'observe'] as const, record['decision']),
        reason: textOf(record['reason']),
    });
}

function packetItemOf(raw: unknown): PacketItemPrimitive {
    const record = asRecord(raw) ?? {};
    const verified = booleanOf(record['verified']);
    return {
        id: textOf(record['id']) ?? '',
        kind: textOf(record['kind']) ?? '',
        hash: sha256Of(record['hash']),
        requirementId: textOf(record['requirementId']),
        verified,
        status: verified === true ? 'verified' : 'unverified',
    };
}

function rowIdOf(row: UnknownRecord): string {
    return textOf(row['id']) ?? textOf(row['observationId']) ?? textOf(row['observation_id']) ?? '';
}

/** True when a store row belongs to the turn being reduced (absent keys never exclude a row). */
function rowInTurn(row: UnknownRecord, turn: TurnKey): boolean {
    const trace = textOf(row['traceId']) ?? textOf(row['trace_id']);
    if (trace && trace !== turn.traceId) return false;
    const worker = textOf(row['workerId']) ?? textOf(row['worker_id']);
    if (worker && worker !== turn.workerId) return false;
    const step = finiteOf(row['hostStep']) ?? finiteOf(row['host_step']);
    if (step !== null && step !== turn.hostStep) return false;
    return true;
}

function windowOf(input: CollectorInput, rowsInTrace: number): ObservationWindowPrimitive {
    const window = asRecord(input.observationWindow) ?? {};
    const supplied = finiteOf(window['rowsReturned']);
    // The store's count is what INV-EVCO-04 is measured on; the supplied row list is the floor of
    // what was really returned, so the flag can never read "complete" over a clipped window.
    const rowsReturned = Math.max(supplied !== null ? Math.max(0, Math.floor(supplied)) : 0, asArray(input.observations).length);
    const limit = Math.max(0, Math.floor(finiteOf(window['limit']) ?? 0));
    return {
        limit,
        rowsReturned,
        rowsInTrace,
        rowsOutsideTrace: rowsReturned - rowsInTrace,
        // Strictly `>=`: exactly `limit` rows means the query may have run out of room.
        degraded: rowsReturned >= limit,
    };
}

/**
 * Read entries by identity, then `occurrences` added up, `sources` unioned, and the observed half
 * folded. Order-free.
 *
 * The two halves merge under different rules because they answer different questions: the host's
 * claim ADDS (two rows naming one path are two reads of it), while ESO's measurement is a single
 * fact about the bytes and must not depend on arrival order — so when two rows disagree, the
 * smallest hash wins and `reason`/`status`/`root` follow it (INV-EVCO-06/27).
 */
function mergeReads(
    primitiveGroups: ReadonlyArray<ReadPrimitive>,
    turnKey: string,
): ReadPrimitive[] {
    const merged = new Map<string, { claim: ReadClaim; observed: ReadObservation }>();
    for (const read of primitiveGroups) {
        const id = readIdentity(read);
        const existing = merged.get(id);
        if (!existing) {
            merged.set(id, { claim: { ...read.claim, sources: [...read.claim.sources] }, observed: { ...read.observed } });
            continue;
        }
        for (const source of read.claim.sources) {
            if (!existing.claim.sources.includes(source)) existing.claim.sources.push(source);
        }
        existing.claim = {
            ...existing.claim,
            occurrences: existing.claim.occurrences + read.claim.occurrences,
        };
        if (compareText(read.observed.sha256 ?? '', existing.observed.sha256 ?? '') < 0) {
            existing.observed = { ...read.observed };
        }
    }
    // INV-EVCO-27: sort by path, then sha256, then the sources join as a total tie-break. Reads
    // supplied directly (ESO's own) and reads seen in host rows go through the same list.
    return [...merged.values()]
        .map(({ claim, observed }) => ({
            claim: { ...claim, sources: claim.sources.length > 0 ? [...claim.sources].sort(compareText) : [turnKey] },
            observed,
        }))
        .sort((left, right) =>
            compareText(left.claim.path, right.claim.path)
            || compareText(left.observed.sha256 ?? '', right.observed.sha256 ?? '')
            || compareText(left.claim.sources.join(','), right.claim.sources.join(',')));
}

function mergeCalls(hostCalls: ReadonlyMap<string, number>, supplied: unknown): Tagged<ToolCallPrimitive>[] {
    const totals = new Map<string, number>(hostCalls);
    for (const raw of asArray(supplied)) {
        const record = asRecord(raw);
        const tool = textOf(record?.['tool']);
        if (!record || !tool) continue;
        const stated = finiteOf(record['occurrences']);
        totals.set(tool, (totals.get(tool) ?? 0) + (stated !== null && stated > 0 ? Math.floor(stated) : 1));
    }
    return [...totals.entries()]
        .sort(([left], [right]) => compareText(left, right))
        .map(([tool, occurrences]) => emit('host-reported', { tool, occurrences }));
}

// ————————————————————————————————— reducer —————————————————————————————————

/**
 * Reduce the primitives of one turn into one provenance-tagged record. Pure (INV-EVCO-07), total
 * (INV-EVCO-09), deterministic (INV-EVCO-06/27) and complete (INV-EVCO-03/26).
 *
 * `disagreement` is always `[]`: only `compareToClaim` fills it, and only once a jev exists.
 */
export function collectTurnPrimitives(input: CollectorInput): CollectorRecord {
    const safe = asRecord(input) ?? ({} as UnknownRecord);
    const turn = normaliseTurn(safe['turn']);
    const turnKey = turnKeyOf(turn);
    const consumerRoot = textOf(safe['consumerRoot']) ?? '';

    const readGroups: ReadPrimitive[] = [];
    const hostCalls = new Map<string, number>();
    const packetItems: Tagged<PacketItemPrimitive>[] = [];
    let rowsInTrace = 0;
    // Citations counted from the rows as sent — including rows that reduce to no primitive, so a
    // "claim cites 3 calls, ESO reduced 0" disagreement stays checkable in the record alone.
    const cited = { reads: 0, calls: 0, packetItems: 0 };

    for (const rawRow of asArray(safe['observations'])) {
        const row = asRecord(rawRow) ?? {};
        if (!rowInTurn(row, turn)) continue;
        rowsInTrace += 1;
        const id = rowIdOf(row);
        const source = id || turnKey;
        const event = textOf(row['event']) ?? '';
        const evidence = asRecord(row['evidence']);

        if (event === 'evidence.packet') {
            for (const item of asArray(evidence?.['items'])) {
                cited.packetItems += 1;
                packetItems.push(emit('host-reported', packetItemOf(item)));
            }
            continue;
        }
        if (event === 'action.recorded') {
            const tool = textOf(evidence?.['tool']) ?? '';
            cited.calls += 1;
            if (tool) hostCalls.set(tool, (hostCalls.get(tool) ?? 0) + 1);
            // INV-EVCO-03: every path the host says it read becomes a read primitive — even when the
            // host row carries no hash and the path cannot be resolved under the root.
            const files = asArray(evidence?.['files']);
            cited.reads += files.length;
            for (const file of files) {
                const read = settleRead({ path: file }, consumerRoot);
                read.claim.sources = [source];
                readGroups.push(read);
            }
            continue;
        }
        if (event === 'file.read' || event === 'file.read.restricted') {
            cited.reads += 1;
            const read = settleRead(evidence, consumerRoot);
            read.claim.sources = [source];
            readGroups.push(read);
            continue;
        }
        // Any other event is not a primitive this collector reduces; it still counted as a row.
    }

    const directReads = asArray(safe['reads']);
    cited.reads += directReads.length;
    for (const raw of directReads) {
        const read = settleRead(raw, consumerRoot);
        read.claim.sources = [turnKey];
        readGroups.push(read);
    }
    // Packet items supplied directly (already extracted by S2 from `evidence.packet` rows) join the
    // same list as items read from observation rows.
    const directItems = asArray(safe['packetItems']);
    cited.packetItems += directItems.length;
    for (const raw of directItems) {
        packetItems.push(emit('host-reported', packetItemOf(raw)));
    }

    const reads = mergeReads(readGroups, turnKey);
    const calls = mergeCalls(hostCalls, safe['calls']);

    // Rows and directly supplied items go through one identity map, so an item that appears in both
    // is one primitive: the first sighting wins, the later one is a duplicate, not a second citation.
    const itemIdentity = (item: PacketItemPrimitive): string => JSON.stringify([item.id, item.kind]);
    const items = [...new Map(packetItems.map((item) => [itemIdentity(item), item])).values()]
        .sort((left, right) =>
            compareText(left.id, right.id) || compareText(left.kind, right.kind) || compareText(left.hash ?? '', right.hash ?? ''));
    const packet = asRecord(safe['packet']) ?? {};
    const packetVerified = items.length > 0 && items.every((item) => item.status === 'verified' && item.hash !== null);
    const suppliedCited = asRecord(safe['cited']) ?? {};
    const countOf = (value: unknown, fallback: number): number => {
        const stated = finiteOf(value);
        return stated !== null ? Math.max(0, Math.floor(stated)) : fallback;
    };
    const citations = {
        reads: countOf(suppliedCited['reads'], cited.reads),
        calls: countOf(suppliedCited['calls'], cited.calls),
        packetItems: countOf(suppliedCited['packetItems'], cited.packetItems),
    };
    const suppliedPrimitives = finiteOf(safe['primitiveCount']);
    const primitives = reads.length + calls.length + items.length
        + (suppliedPrimitives !== null ? Math.max(0, Math.floor(suppliedPrimitives)) : 0);

    return {
        event: COLLECTOR_EVENT,
        // INV-EVCO-01: derived from the turn key, not generated — a replay of the same turn lands on
        // the same event id, so S3 stores a duplicate instead of a second row.
        eventId: `evc:${turnKey}`,
        schemaVersion: COLLECTOR_SCHEMA_VERSION,
        turn: emit('eso-observed', { traceId: turn.traceId, workerId: turn.workerId, hostStep: turn.hostStep }),
        collectedAt: emit('eso-observed', { at: textOf(safe['collectedAt']) ?? '' }),
        consumer: emit('eso-observed', { id: textOf(safe['consumerId']) ?? '', root: consumerRoot }),
        // INV-EVCO-26: a turn that yielded no primitive is still a record that says so.
        empty: emit('eso-observed', { empty: primitives === 0, primitives }),
        cited: emit('eso-observed', citations),
        observationWindow: emit('eso-observed', windowOf(safe as unknown as CollectorInput, rowsInTrace)),
        // F-3 / INV-EVCO-02: the host says WHAT it read, ESO says WHETHER it hashes. Stamping the
        // whole read `eso-observed` claimed ESO had seen a path it had only been told about.
        reads: reads.map((read) => ({ claim: emit('host-reported', read.claim), observed: emit('eso-observed', read.observed) })),
        calls,
        packet: emit('host-reported', {
            present: packet['present'] === true,
            specVersion: textOf(packet['specVersion']),
            items,
            verified: packetVerified,
        }),
        claim: emit('host-reported', { jev: claimJevOf(safe['claimJev']) }),
        // F-6: the reducer never truncates; only S2 can, when the serialized record outgrows the
        // ingest contract. The default is the honest "nothing was withheld".
        degraded: emit('eso-observed', { at: false, by: null, readsDropped: 0, callsDropped: 0, packetItemsDropped: 0 }),
        // INV-EVCO-05: no jev has been compared yet, so nothing can disagree.
        disagreement: [],
    };
}
