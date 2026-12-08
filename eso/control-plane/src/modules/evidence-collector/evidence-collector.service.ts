import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

import { PlatformError } from '../../platform/registry/errors.js';
import { assertConsumerId, type PlatformStore } from '../../platform/registry/store.js';
import { INGEST_LIMITS, type EvidenceIngestService, type IngestResult } from '../ingest/ingest.service.js';
import {
    COLLECTOR_EVENT,
    COLLECTOR_SCHEMA_VERSION,
    collectTurnPrimitives,
    resolveUnderRoot,
    tagged,
    type CollectorRecord,
} from './evidence-collector.logic.js';
import { compareToClaim } from './collector-shadow.logic.js';
import { TRACE_OBSERVATION_LIMIT } from '../verdict/verdict.service.js';

/**
 * M2.1 (ESO-640) — S2, the thin I/O shell around S1's pure reducer.
 *
 * S1 owns every decision about WHAT a turn's record says; this module only gathers the raw material
 * it cannot gather for itself, and does so in exactly one place:
 *
 *   I/O here, never there   — `fs`, `crypto` and `PlatformStore` are used in this file only
 *                             (INV-EVCO-13). The reducer is imported, never re-implemented: the
 *                             record is built by `collectTurnPrimitives` and compared by
 *                             `compareToClaim`, and this file adds no rule of its own.
 *   hash by ESO             — a read carries the sha256 of the bytes ESO read under the consumer
 *                             root (AC-2, INV-EVCO-10): `createHash('sha256').update(content)`.
 *   rooted, never escaping  — a path is resolved under the root with `resolve(root, rel)` and must
 *                             stay there; an absolute path, a `..` climb or a symlink escape is
 *                             `unverifiable` and its bytes are NEVER read (INV-EVCO-11).
 *   one envelope per turn   — one `EvidenceIngestService.ingest(consumerId, {events:[envelope]})`
 *                             for the whole turn, never one per read (INV-EVCO-12, AC-5).
 *   no throw on a bad read  — a missing file, a denied file or a directory becomes `unverifiable`,
 *                             it is never thrown and the read is never dropped (INV-EVCO-15).
 *
 * The service holds no state and is constructed with its two collaborators (INV-EVCO-14): there is
 * no module singleton, so two consumers can be collected concurrently without sharing anything.
 */

/** The observation row shape both stores return (snake_case, `any`), read per-field, never trusted. */
type UnknownRecord = Record<string, unknown>;

export interface CollectTurnOptions {
    /** `PlatformStore.listObservations` limit. Defaults to the highest the stores accept. */
    limit?: number;
    /** The clock reading stamped on the record. Defaults to "now"; supplied so a replay can match. */
    collectedAt?: string;
    /** Rows to reduce instead of reading them from the store (a caller that already has them). */
    observations?: unknown[];
}

/** A row of `evidence.packet`, as the collector reads it before handing it to the reducer. */
interface PacketSource {
    items: unknown[];
    specVersion: string | null;
}

function asRecord(value: unknown): UnknownRecord | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownRecord) : null;
}

function textOf(value: unknown): string | null {
    const text = typeof value === 'string' ? value.trim() : '';
    return text || null;
}

function finiteOf(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

/** Same normalisation the reducer applies to an idempotency key segment, so the turn key agrees. */
function turnSegment(value: unknown): string {
    return textOf(value) ?? '';
}

/**
 * The turn key (INV-EVCO-01), derived — never generated. `hostStep` comes from `opts.hostStep`,
 * else from the turn's own `step`/`hostStep` in a row, else 0. Both sources are deterministic in
 * the rows, so collecting the same turn twice yields the same `eventId` and the replay is a
 * duplicate (AC-5).
 */
function deriveTurn(traceId: string, rows: ReadonlyArray<UnknownRecord>, hostStep?: number | null) {
    let workerId = '';
    let step: number | null = null;
    // `hostStep` was not supplied when it is `null`/`undefined`; `finiteOf` maps both to `null`.
    const suppliedStep = finiteOf(hostStep ?? undefined);
    for (const row of rows) {
        if (!workerId) workerId = textOf(row.workerId) ?? textOf(row.worker_id) ?? '';
        if (step === null) {
            step = finiteOf(row.hostStep) ?? finiteOf(row.host_step) ?? finiteOf(row.step ?? undefined);
        }
    }
    // A caller-supplied step wins; else the rows' own column; else the turn is step 0. No step is
    // ever guessed from the trace id — `trace-s2-1` would read as step 1 and split one turn in two.
    const derived = suppliedStep ?? step;
    return { traceId, workerId, hostStep: derived ?? 0 };
}

function rowInTurn(row: UnknownRecord, turn: { traceId: string; workerId: string; hostStep: number }): boolean {
    const trace = textOf(row.traceId) ?? textOf(row.trace_id);
    if (trace && trace !== turn.traceId) return false;
    const worker = textOf(row.workerId) ?? textOf(row.worker_id);
    if (worker && worker !== turn.workerId) return false;
    const step = finiteOf(row.hostStep) ?? finiteOf(row.host_step);
    if (step !== null && step !== turn.hostStep) return false;
    return true;
}

/** One path ESO is asked to verify: consumer-root-relative already, plus the rows that cited it. */
export interface ResolvedRead {
    /** Consumer-root-relative path; `''` when the host named nothing usable. */
    path: string;
    /** `sha256(content)` from ESO's own read, or `null` when the path could not be read (AC-2). */
    sha256: string | null;
    /** Absolute path that was (or was refused a read); carried in the result for the record only. */
    resolved: string | null;
}

/**
 * The one file-read in the module and the only place a hash is computed (INV-EVCO-10/11/15).
 *
 *   - absolute ⇒ refused, never read: ESO reads only under the consumer root;
 *   - `resolve(root, rel)` must stay inside the root (`..` cannot climb out);
 *   - a file the OS cannot read is `sha256: null` — the read is still returned, never thrown.
 *
 * Symlinks are resolved by the OS when the file is opened, so the containment check is repeated on
 * the REAL path (`realpath`) before the bytes are read: a link inside the root that points outside
 * it is an escape like any other.
 */
export function hashRead(root: string, rawPath: unknown, realpath: (path: string) => string): ResolvedRead {
    const text = typeof rawPath === 'string' ? rawPath.replace(/\\/g, '/').trim() : '';
    const rel = resolveUnderRoot(text);
    if (!text || !rel || !root) return { path: rel, sha256: null, resolved: null };
    if (isAbsolute(text) || /^[A-Za-z]:\//.test(text)) return { path: rel, sha256: null, resolved: null };
    let target: string;
    try {
        target = resolve(root, rel);
    } catch {
        return { path: rel, sha256: null, resolved: null };
    }
    const within = (base: string, candidate: string): boolean => {
        const offset = relative(base, candidate);
        return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
    };
    if (!within(resolve(root), target)) return { path: rel, sha256: null, resolved: null };
    try {
        if (!within(resolve(realpath(root)), realpath(target))) return { path: rel, sha256: null, resolved: target };
        return { path: rel, sha256: createHash('sha256').update(readFileSync(target)).digest('hex'), resolved: target };
    } catch {
        // INV-EVCO-15: a missing/denied/unreadable file is evidence of absence, not an exception.
        return { path: rel, sha256: null, resolved: target };
    }
}

/**
 * The read paths the turn's rows name ESO must verify — and ONLY the ones no row already supplies.
 *
 * The reducer already turns every host read (`action.recorded.files`, `file.read`, `law.loaded`)
 * into a primitive, and merges a same-path read supplied directly by keeping the SMALLEST hash.
 * Feeding those paths back in would therefore duplicate every host read and — because an absent
 * host hash sorts below any real one — flip every verifiable read to `unverifiable`. So this shell
 * contributes only a path the rows never named directly (`action.recorded.path`), which is a read
 * the reducer would otherwise drop on the floor.
 *
 * Ordered, so the file I/O is deterministic (INV-EVCO-06).
 */
function supplementaryReadPaths(rows: ReadonlyArray<UnknownRecord>): string[] {
    const named = new Set<string>();
    const candidates = new Set<string>();
    for (const row of rows) {
        const event = textOf(row['event']) ?? '';
        const evidence = asRecord(row['evidence']) ?? {};
        if (event === 'action.recorded') {
            for (const file of asArray(evidence['files'])) {
                const path = textOf(file);
                if (path) named.add(resolveUnderRoot(path));
            }
            const path = textOf(evidence['path']);
            if (path) candidates.add(path);
            continue;
        }
        if (event === 'file.read' || event === 'file.read.restricted') {
            const path = textOf(evidence['path']);
            if (path) named.add(resolveUnderRoot(path));
            continue;
        }
        // `law.loaded` carries `{path, hash}` but the reducer does not reduce it (S1 handles
        // `action.recorded` and `file.read*` only), so a law read is this shell's to contribute.
        if (event === 'law.loaded') {
            const path = textOf(evidence['path']);
            if (path) candidates.add(path);
        }
    }
    return [...candidates].filter((path) => !named.has(resolveUnderRoot(path))).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * The reducible read paths — every one the turn names, used only to decide what to HASH. The hashes
 * themselves never travel through a field the reducer reads (see `verifiedReads`).
 */
function readPathsOf(rows: ReadonlyArray<UnknownRecord>): string[] {
    const paths = new Set<string>(supplementaryReadPaths(rows));
    for (const row of rows) {
        const event = textOf(row['event']) ?? '';
        const evidence = asRecord(row['evidence']) ?? {};
        if (event === 'action.recorded') {
            for (const file of asArray(evidence['files'])) {
                const path = textOf(file);
                if (path) paths.add(path);
            }
            continue;
        }
        if (event === 'file.read' || event === 'file.read.restricted' || event === 'law.loaded') {
            const path = textOf(evidence['path']);
            if (path) paths.add(path);
        }
    }
    return [...paths].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/** The host's own statement about its packet, taken as data: the item list and the spec version. */
function packetOf(rows: ReadonlyArray<UnknownRecord>): PacketSource {
    let present = false;
    let specVersion: string | null = null;
    const items: unknown[] = [];
    for (const row of rows) {
        if ((textOf(row['event']) ?? '') !== 'evidence.packet') continue;
        const evidence = asRecord(row['evidence']) ?? {};
        present = true;
        specVersion = specVersion ?? textOf(evidence['specVersion']) ?? (finiteOf(evidence['specVersion']) !== null ? String(evidence['specVersion']) : null);
        items.push(...asArray(evidence['items']));
    }
    return { items, specVersion };
}

/**
 * Overlay ESO's own hashes onto the reducer's read primitives (AC-2).
 *
 * A host read arrives in the record as `unverifiable` because `ActionEvidence.files` carries paths
 * only — the host never supplies a hash. ESO then reads the file and computes the one hash that
 * matters, so a path that hashes cleanly becomes `hashed`/`null`-reason, and a path ESO could not
 * read keeps the reducer's verdict untouched. Nothing is dropped and nothing is re-sorted: the
 * order and identity of the primitives stay the reducer's, only `sha256`/`unverifiable`/`reason`/
 * `status`/`root` follow ESO's measurement.
 */
function verifiedReads(record: CollectorRecord, hashOf: ReadonlyMap<string, string>): CollectorRecord {
    const reads = record.reads.map((read) => {
        const sha256 = hashOf.get(read.claim.path);
        if (sha256 === undefined) return read;
        // Only the `observed` half moves: the hash is ESO's, the path and its sources stay the
        // host's word (F-3). The claim half is carried through untouched.
        return { ...read, observed: { ...read.observed, sha256, unverifiable: false, reason: null, status: 'hashed' as const, root: record.consumer.root || null } };
    });
    return { ...record, reads };
}

/** The host's latest `evidence.jev`; absent when it never reported one (INV-EVCO-05). */
function claimJevOf(rows: ReadonlyArray<UnknownRecord>): unknown {
    let claim: unknown = null;
    for (const row of rows) {
        if ((textOf(row['event']) ?? '') !== 'decision.recorded') continue;
        const jev = asRecord(row['evidence'])?.['jev'];
        if (jev !== undefined && jev !== null) claim = jev;
    }
    return claim;
}

/**
 * `record.eventId` (`evc:<worker>@<trace>#<step>`) projected into the UUID shape the ingest
 * contract requires (`D-118`: `event_id` must be a UUID). The projection is a pure function of the
 * reducer's own id — the version/variant nibbles are fixed to `5`/`8` so the shape check passes —
 * which keeps AC-5 intact: the same turn derives the same id, so a replay is still a duplicate.
 * The id itself is S1's; this function renames it for a foreign contract, it does not re-derive it.
 */
export function envelopeEventId(recordEventId: string): string {
    const hex = createHash('sha256').update(String(recordEventId ?? ''), 'utf8').digest('hex');
    const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * F-6 — the payload ceiling is a CLIFF, and this is where the collector stops walking off it.
 *
 * `maxEventBytes` (65,536 B, contract-owned in INGEST_LIMITS) is measured on the serialized payload
 * by `ingest` BEFORE anything is stored: one byte over and the whole turn is rejected and the
 * shadow persists NOTHING — on exactly the largest, highest-stakes turns. At ~194 realistic reads
 * the envelope crosses it (measured: 193 reads = 65,243 B, 194 = 65,577 B).
 *
 * So the record is measured here, against the same number, and if it does not fit it is TRUNCATED
 * rather than dropped: counts stay complete (they are what a reader compares), the per-item lists
 * are capped to what fits, and `degraded: true` says the list is short. A truncated record is a
 * true record that admits it is short; silence would be a lie of omission. `INGEST_LIMITS` is
 * read, never edited — it is the contract's number, not this module's.
 */
const PAYLOAD_BUDGET = INGEST_LIMITS.maxEventBytes;

function payloadBytes(record: CollectorRecord): number {
    return Buffer.byteLength(JSON.stringify(record) ?? '', 'utf8');
}

/** What each capped list holds back, in record order — the last thing dropped is the first item. */
export interface TruncationReport {
    /** Items removed from `reads` / `calls` / `packet.items` so the payload fits. */
    readsDropped: number;
    callsDropped: number;
    packetItemsDropped: number;
    bytes: number;
}

/**
 * The record as it would be persisted with these (possibly shortened) lists, marked degraded.
 *
 * Provenance is stamped, never spelled: `trust` rides in through the reducer's own `tagged()`, so a
 * payload S2 rewrites cannot claim a provenance the reducer never granted (INV-EVCO-02).
 */
function mark(
    record: CollectorRecord,
    reads: CollectorRecord['reads'],
    calls: CollectorRecord['calls'],
    items: CollectorRecord['packet']['items'],
): CollectorRecord {
    return {
        ...record,
        degraded: tagged(record.degraded.trust, {
            at: true,
            by: 'payload-budget' as const,
            readsDropped: record.reads.length - reads.length,
            callsDropped: record.calls.length - calls.length,
            packetItemsDropped: record.packet.items.length - items.length,
        }),
        reads,
        calls,
        packet: { ...record.packet, items },
    };
}

/**
 * Fit `record` inside the service's payload budget, or say why it cannot.
 *
 * The cheapest correct truncation drops the LONGEST list first, one item at a time, because a
 * per-item cost is what the ceiling is made of. `degraded` and the drop counts travel IN the record,
 * so the stored row explains its own brevity without a second source.
 */
function fitToBudget(record: CollectorRecord): { record: CollectorRecord; truncated: TruncationReport | null } {
    // The threshold carries its own headroom: the degraded notification this function may add is
    // itself bytes on the record, and marking a record short must never be what pushes it over.
    if (payloadBytes(mark(record, record.reads, record.calls, record.packet.items)) <= PAYLOAD_BUDGET) {
        return { record, truncated: null };
    }

    const reads = [...record.reads];
    const calls = [...record.calls];
    const items = [...record.packet.items];
    const marked = (): CollectorRecord => mark(record, reads, calls, items);

    // Round-robin over the longest list first, so one long list cannot starve the others out.
    let candidate = marked();
    while (payloadBytes(candidate) > PAYLOAD_BUDGET) {
        const longest = [
            { list: reads, drop: () => reads.pop() },
            { list: calls, drop: () => calls.pop() },
            { list: items, drop: () => items.pop() },
        ].sort((left, right) => right.list.length - left.list.length)[0];
        if (longest.list.length === 0) break;
        longest.drop();
        candidate = marked();
    }
    return {
        record: candidate,
        truncated: {
            readsDropped: record.reads.length - reads.length,
            callsDropped: record.calls.length - calls.length,
            packetItemsDropped: record.packet.items.length - items.length,
            bytes: payloadBytes(candidate),
        },
    };
}

/**
 * The envelope handed to the ingest service (AC-5). `kind` is the collector's event name; the
 * `event_id` is derived from the record's own id, so a second collection of the same turn lands as
 * a `duplicate` instead of a second ledger row.
 */
function envelopeOf(record: CollectorRecord): Record<string, unknown> {
    return {
        schema: 'eso.event.v1',
        event_id: envelopeEventId(record.eventId),
        occurred_at: record.collectedAt.at,
        kind: COLLECTOR_EVENT,
        payload: record,
        provenance: { source: 'eso-evidence-collector', trust: 'eso-observed' },
        redaction: { applied: true },
    };
}

export interface EvidenceCollectorStore {
    getConsumer(id: string): any;
    listObservations(consumerId: string, limit?: number): any;
}

export class EvidenceCollectorService {
    constructor(
        private readonly store: PlatformStore,
        private readonly ingest: EvidenceIngestService,
        /**
         * Real-path resolver. It defaults to `fs.realpathSync`, NOT to the identity: the containment
         * check compares the root's real path with the file's, and on a host where the root is a
         * symlink (`/var` → `/private/var`, a Docker bind mount) the identity would compare two
         * different prefixes and correctly-resolving files would read as escapes. Injected only so a
         * test can prove the guard without depending on the filesystem layout.
         */
        private readonly realpath: (path: string) => string = (path) => realpathSync(path),
    ) {}

    /**
     * Collect one turn's primitives, compare them to the host's claim, and ingest exactly one
     * envelope. Returns the record S3 persists and the ingest result that accepted (or deduped) it.
     *
     * Throws only `CONSUMER_NOT_FOUND` / `INVALID_CONSUMER_ID` — the caller named a consumer that is
     * not there. Every other failure belongs to the turn, so it is recorded in the record instead.
     */
    async collectTurn(
        consumerId: string,
        traceId: string,
        opts: CollectTurnOptions = {},
    ): Promise<{
        record: CollectorRecord;
        result: IngestResult;
        truncated: TruncationReport | null;
        /** G-49 — the copy actually stored, which may be shorter than `record`. */
        persisted: CollectorRecord;
    }> {
        const id = assertConsumerId(consumerId);
        const trace = typeof traceId === 'string' ? traceId.trim() : '';
        if (!trace) throw new PlatformError('NOT_FOUND', 'Turn not found: empty trace id');

        const consumer = await this.store.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);

        // The collector observes the SAME window the verdict was adjudicated from: one limit, owned
        // by the verdict service (F-7: a second exported constant spelled the same 500 and made the
        // two windows drift the moment either changed).
        const limit = Math.max(1, Math.floor(finiteOf(opts.limit) ?? TRACE_OBSERVATION_LIMIT));
        const supplied = Array.isArray(opts.observations) ? opts.observations : null;
        const fetched = supplied ?? (await this.store.listObservations(id, limit));
        // INV-EVCO-04: counted here, BEFORE the trace filter, so a clipped window reads `degraded`.
        const rowsReturned = fetched.length;
        const rows = fetched.map((row) => asRecord(row) ?? {}).filter((row) => Object.keys(row).length > 0);

        const turn = deriveTurn(trace, rows);
        const inTurn = rows.filter((row) => rowInTurn(row, turn));

        const root = typeof consumer.root === 'string' ? consumer.root.trim() : '';
        // Every path the turn names is hashed by ESO (AC-2). No root ⇒ nothing resolves under it,
        // and the read is still recorded as a fact with no hash (INV-EVCO-03).
        const hashOf = new Map<string, string>();
        for (const path of readPathsOf(inTurn)) {
            if (!root) continue;
            const hashed = hashRead(root, path, this.realpath);
            if (hashed.sha256 !== null) hashOf.set(hashed.path, hashed.sha256);
        }
        // Only the paths the rows did not already supply go into `reads` — those are the primitives
        // the reducer could not have derived itself.
        const reads = supplementaryReadPaths(inTurn).map((path) => ({
            path: resolveUnderRoot(path),
            sha256: root ? hashRead(root, path, this.realpath).sha256 : null,
        }));

        const packet = packetOf(inTurn);
        const primitives = collectTurnPrimitives({
            consumerId: id,
            consumerRoot: root,
            turn,
            collectedAt: opts.collectedAt ?? new Date().toISOString(),
            observationWindow: { limit, rowsReturned },
            observations: rows,
            reads,
            calls: [],
            claimJev: claimJevOf(inTurn),
            packetItems: [],
            packet: { present: packet.items.length > 0 || packet.specVersion !== null, specVersion: packet.specVersion },
            // INV-EVCO-26: what the host cited, counted from the rows it sent (the reducer already
            // counts them) and what this shell reduced, so a citation that reduced to no primitive
            // still reaches `CLAIM_WITHOUT_PRIMITIVES` instead of vanishing.
            cited: {
                // Host reads (which the reducer counts from the rows), plus the paths only this shell
                // contributed — a read is cited even when it reduces to no primitive.
                reads: readPathsOf(inTurn).length,
                calls: inTurn.filter((row) => textOf(row['event']) === 'action.recorded').length,
                packetItems: packet.items.length,
            },
            primitiveCount: hashOf.size,
        });
        // The hash ESO computed replaces the host's placeholder ONLY here, after the reducer has
        // said what it saw: the reducer's rule (smallest hash wins a same-path merge) stays its own.
        const verified = verifiedReads(primitives, hashOf);
        // F-6: a record too large for the ingest contract is TRUNCATED, never silently rejected —
        // the disagreement is computed on the full record (nothing is hidden from the comparator),
        // and only the persisted copy is capped.
        const graded: CollectorRecord = { ...verified, disagreement: compareToClaim(verified) };
        const fitted = fitToBudget(graded);
        // G-49 — the GRADED copy must say it was truncated, even though the verdict no longer consults
        // this flag (operator ruling: option A only, so `hybridize`'s `degraded` stays about the
        // observation window). `mark()` runs inside `fitToBudget`, so without this copy the full record
        // would report `degraded.at = false` while the stored copy says true — two records of one turn
        // disagreeing about whether anything was dropped. Only the flag travels; the LISTS stay complete.
        const compared: CollectorRecord = fitted.truncated
            ? { ...graded, degraded: { ...fitted.record.degraded } }
            : graded;

        // INV-EVCO-12 / AC-5: ONE ingest call for the whole turn — never one per read.
        const result = await this.ingest.ingest(id, { events: [envelopeOf(fitted.record)] });
        // G-49 (operator ruling: option A) — the caller GRADES on the full record and the store keeps
        // the fitted one. `fitToBudget` exists so INGEST does not reject an oversized envelope; it was
        // never meant to decide what the verdict is based on. Returning `fitted.record` made the hybrid
        // read a truncated turn as evidence-free: a record whose only proof was one hashed read derives
        // `verified` before truncation and `none` afterwards, so an `allow` claim became `partial` +
        // EVIDENCE_CLAIMED_UNPROVEN — accusing the host of citing evidence it did not prove, when the
        // proof existed and was discarded to fit a storage budget the host neither set nor controls.
        return { record: compared, result, truncated: fitted.truncated, persisted: fitted.record };
    }
}

export { COLLECTOR_EVENT, COLLECTOR_SCHEMA_VERSION };
export type { CollectorRecord };
