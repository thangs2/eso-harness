import { describe, expect, it } from 'bun:test';

import {
    COLLECTOR_EVENT,
    PROVENANCE_VALUES,
    collectTurnPrimitives,
    resolveUnderRoot,
    turnKeyOf,
    type CollectorInput,
    type CollectorRecord,
} from '../src/modules/evidence-collector/evidence-collector.logic.js';

/**
 * M2.1 S1 — the pure reducer. Each test names the invariant it proves; the non-vacuity gate is the
 * mutation table in the S1 build report (every rule below was deleted in a /tmp copy and the
 * matching test went red).
 */

const ROOT = '/srv/consumer';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function input(overrides: Partial<CollectorInput> = {}): CollectorInput {
    return {
        consumerId: 'consumer-1',
        consumerRoot: ROOT,
        turn: { traceId: 'trace-1', workerId: 'worker-1', hostStep: 3 },
        collectedAt: '2026-11-28T10:00:00.000Z',
        observationWindow: { limit: 500, rowsReturned: 0 },
        observations: [],
        reads: [],
        calls: [],
        claimJev: null,
        packetItems: [],
        packet: { present: false, specVersion: null },
        ...overrides,
    };
}

function actionRow(id: string, files: unknown[], tool = 'Read'): unknown {
    return { id, event: 'action.recorded', traceId: 'trace-1', workerId: 'worker-1', hostStep: 3, evidence: { tool, files } };
}

function readRow(id: string, path: unknown, sha256?: unknown): unknown {
    return { id, event: 'file.read', traceId: 'trace-1', workerId: 'worker-1', hostStep: 3, evidence: { path, sha256 } };
}

function fingerprint(record: CollectorRecord): string {
    return JSON.stringify(record);
}

function keysOf(value: unknown, path = '$'): string[] {
    if (value === null || typeof value !== 'object') return [];
    if (Array.isArray(value)) return value.flatMap((child, index) => keysOf(child, `${path}[${index}]`));
    const entries = Object.entries(value as Record<string, unknown>);
    return [...entries.map(([key]) => `${path}.${key}`), ...entries.flatMap(([key, child]) => keysOf(child, `${path}.${key}`))];
}

/**
 * Every emitted field maps to a provenance-tagged value — nothing is left untagged. The record root
 * is the envelope (`event`, `eventId`, `schemaVersion`, `degraded`) and is the one untagged region;
 * every payload under it must be `Tagged`.
 *
 * A READ is the one payload that is a PAIR of tagged records (`claim` = the host's word, `observed`
 * = ESO's hash, F-3) rather than one: the pair carries no `trust` of its own by design, so the walk
 * descends into both halves and requires each to be tagged. Any other untagged object is a hole.
 */
function everyFieldTagged(record: unknown): string[] {
    const walk = (value: unknown, path: string): string[] => {
        if (value === null || typeof value !== 'object') return [];
        if (Array.isArray(value)) return value.flatMap((child, index) => walk(child, `${path}[${index}]`));
        const entries = Object.entries(value as Record<string, unknown>);
        if ('trust' in (value as object)) return entries.flatMap(([key, child]) => walk(child, `${path}.${key}`));
        const keys = Object.keys(value as object).sort().join(',');
        if (keys === 'claim,observed') return walk(entries[0][1], `${path}.claim`).concat(walk(entries[1][1], `${path}.observed`));
        return [path];
    };
    const envelope = Object.entries(record as Record<string, unknown>)
        .filter(([key]) => !['event', 'eventId', 'schemaVersion', 'disagreement'].includes(key));
    return envelope.flatMap(([key, child]) => walk(child, `$.${key}`));
}

/** How many provenance-tagged payloads the record carries; pins the walk above as non-vacuous. */
function countTagged(record: CollectorRecord): number {
    let count = 0;
    const walk = (value: unknown): void => {
        if (value === null || typeof value !== 'object') return;
        if (Array.isArray(value)) { value.forEach(walk); return; }
        if ('trust' in (value as object)) count += 1;
        Object.values(value as Record<string, unknown>).forEach(walk);
    };
    walk(record);
    return count;
}

function trustValues(value: unknown): string[] {
    return keysOf(value)
        .filter((path) => path.endsWith('.trust'))
        .map((path) => {
            const segments = path.replace(/^\$\.?/, '').replace(/\.trust$/, '').split('.');
            let cursor: any = value;
            for (const segment of segments) {
                if (segment === '') continue;
                const match = /^(.*)\[(\d+)\]$/.exec(segment);
                cursor = match ? cursor[match[1]][Number(match[2])] : cursor[segment];
            }
            return String(cursor.trust);
        });
}

describe('evidence-collector.logic — collectTurnPrimitives', () => {
    it('INV-EVCO-06/L1 determinism: two calls over the same input are byte-identical', () => {
        const once = collectTurnPrimitives(input({
            observations: [actionRow('o1', ['src/b.ts', 'src/a.ts']), readRow('o2', 'src/c.ts', HASH_A)],
            claimJev: { mode: 'shadow', consent: true, band: 'confirm', decision: 'confirm' },
        }));
        const twice = collectTurnPrimitives(input({
            observations: [actionRow('o1', ['src/b.ts', 'src/a.ts']), readRow('o2', 'src/c.ts', HASH_A)],
            claimJev: { mode: 'shadow', consent: true, band: 'confirm', decision: 'confirm' },
        }));
        expect(fingerprint(once)).toBe(fingerprint(twice));
    });

    it('INV-EVCO-27 shuffle: row order in observations / reads / calls never changes the output', () => {
        const rows = [
            actionRow('o1', ['src/b.ts', 'src/a.ts'], 'Bash'),
            readRow('o2', 'src/c.ts', HASH_A),
            actionRow('o3', ['src/a.ts'], 'Read'),
            { id: 'o4', event: 'evidence.packet', traceId: 'trace-1', evidence: { items: [{ id: 'i2', kind: 'file', hash: HASH_B }, { id: 'i1', kind: 'knowledge', hash: HASH_A }] } },
        ];
        const reads = [{ path: 'src/z.ts', sha256: HASH_B }, { path: 'src/a.ts', sha256: null }];
        const calls = [{ tool: 'Grep', occurrences: 2 }, { tool: 'Bash', occurrences: 1 }];
        const base = collectTurnPrimitives(input({ observations: rows, reads, calls }));

        const shuffled = collectTurnPrimitives(input({
            observations: [rows[2], rows[3], rows[0], rows[1]],
            reads: [reads[1], reads[0]],
            calls: [calls[1], calls[0]],
        }));
        expect(fingerprint(shuffled)).toBe(fingerprint(base));
        // The order is not merely stable-by-luck: reads sort by path, items by id, calls by tool.
        expect(base.reads.map((read) => read.claim.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/z.ts']);
        expect(base.packet.items.map((item) => item.id)).toEqual(['i1', 'i2']);
        expect(base.calls.map((call) => call.tool)).toEqual(['Bash', 'Grep', 'Read']);
    });

    it('INV-EVCO-27 duplicate observations are order-independent even when the tie-break itself splits', () => {
        const two = [
            { id: 'r1', event: 'file.read', traceId: 'trace-1', evidence: { path: 'src/a.ts', sha256: HASH_A } },
            { id: 'r2', event: 'file.read', traceId: 'trace-1', evidence: { path: 'src/a.ts', sha256: HASH_B } },
        ];
        // Same path, different hashes: the sources join is the total tie-break, so the pair still folds
        // in the same order whichever row arrives first.
        expect(fingerprint(collectTurnPrimitives(input({ observations: two }))))
            .toBe(fingerprint(collectTurnPrimitives(input({ observations: [two[1], two[0]] }))));
    });

    it('INV-EVCO-26 zero primitives still emits a record with empty:true', () => {
        const record = collectTurnPrimitives(input());
        expect(record.event).toBe(COLLECTOR_EVENT);
        expect(record.empty.empty).toBe(true);
        expect(record.empty.primitives).toBe(0);
        expect(record.reads).toEqual([]);
        expect(record.calls).toEqual([]);
        expect(record.packet.items).toEqual([]);
        // A record exists even though the turn observed nothing: silence is never evidence.
        expect(record.eventId).toBe('evc:worker-1@trace-1#3');
        const onlyUnrelated = collectTurnPrimitives(input({
            observations: [{ id: 'o9', event: 'action.recorded', traceId: 'other-trace', evidence: { tool: 'Read', files: ['a.ts'] } }],
            observationWindow: { limit: 10, rowsReturned: 1 },
        }));
        expect(onlyUnrelated.empty).toEqual({ trust: 'eso-observed', empty: true, primitives: 0 });
        expect(onlyUnrelated.observationWindow.rowsOutsideTrace).toBe(1);
    });

    it('INV-EVCO-03 an unverifiable read is retained and flagged, never dropped', () => {
        const record = collectTurnPrimitives(input({
            reads: [
                { path: 'src/ok.ts', sha256: HASH_A },
                { path: 'src/no-hash.ts' },
                { path: 'src/junk-hash.ts', sha256: 'not-a-sha256' },
                { sha256: HASH_B },
            ],
        }));
        expect(record.reads).toHaveLength(4);
        const [noPath, junk, noHash, ok] = record.reads;
        expect(ok.observed).toMatchObject({ sha256: HASH_A, unverifiable: false, reason: null, status: 'hashed', root: ROOT });
        expect(ok.claim).toMatchObject({ path: 'src/ok.ts' });
        expect(noHash.observed).toMatchObject({ sha256: null, unverifiable: true, reason: 'sha256-missing', root: null });
        expect(noHash.claim).toMatchObject({ path: 'src/no-hash.ts' });
        expect(junk.observed).toMatchObject({ sha256: null, unverifiable: true, reason: 'sha256-malformed' });
        expect(noPath.observed).toMatchObject({ sha256: HASH_B, unverifiable: true, reason: 'path-missing' });
        expect(noPath.claim.path).toBe('');
        // Reads the host says it made (action.recorded.files) are primitives too, hashed or not.
        const viaHost = collectTurnPrimitives(input({ observations: [actionRow('o1', ['src/host.ts'])] }));
        expect(viaHost.reads).toHaveLength(1);
        expect(viaHost.reads[0].claim.path).toBe('src/host.ts');
        expect(viaHost.reads[0].observed).toMatchObject({ unverifiable: true, reason: 'sha256-missing' });
    });

    it('INV-EVCO-03 paths resolve under the consumer root: traversal cannot escape it', () => {
        expect(resolveUnderRoot('../../etc/passwd')).toBe('etc/passwd');
        expect(resolveUnderRoot('/etc/passwd')).toBe('etc/passwd');
        expect(resolveUnderRoot('src/./a/../b.ts')).toBe('src/b.ts');
        expect(resolveUnderRoot('src\\win\\b.ts')).toBe('src/win/b.ts');
        expect(resolveUnderRoot('../..')).toBe('');
        expect(resolveUnderRoot('   ')).toBe('');
    });

    it('INV-EVCO-04 degraded is true exactly when the store returned limit rows (before the trace filter)', () => {
        const rows = [
            { id: 'o1', event: 'action.recorded', traceId: 'trace-1', evidence: { tool: 'Read', files: ['a.ts'] } },
            { id: 'o2', event: 'action.recorded', traceId: 'other-trace', evidence: { tool: 'Read', files: ['b.ts'] } },
        ];
        const atLimit = collectTurnPrimitives(input({ observations: rows, observationWindow: { limit: 2, rowsReturned: 2 } }));
        const belowLimit = collectTurnPrimitives(input({ observations: rows, observationWindow: { limit: 3, rowsReturned: 2 } }));
        const overLimit = collectTurnPrimitives(input({ observations: rows, observationWindow: { limit: 1, rowsReturned: 2 } }));
        expect(atLimit.observationWindow).toMatchObject({ limit: 2, rowsReturned: 2, degraded: true, rowsInTrace: 1, rowsOutsideTrace: 1 });
        // limit-1 rows ⇒ not degraded. Measured BEFORE the trace filter: only 1 of 2 rows is in trace.
        expect(belowLimit.observationWindow).toMatchObject({ limit: 3, rowsReturned: 2, degraded: false });
        expect(overLimit.observationWindow.degraded).toBe(true);
        // The supplied row list is a floor: a store count that under-reports cannot clear the flag.
        const underReported = collectTurnPrimitives(input({ observations: rows, observationWindow: { limit: 2, rowsReturned: 0 } }));
        expect(underReported.observationWindow).toMatchObject({ rowsReturned: 2, degraded: true });
    });

    it('INV-EVCO-02 every emitted field is tagged eso-observed | host-reported, with no third value', () => {
        const record = collectTurnPrimitives(input({
            observations: [actionRow('o1', ['src/a.ts']), { id: 'o2', event: 'evidence.packet', evidence: { items: [{ id: 'i1', kind: 'file', hash: HASH_A }] } }],
            reads: [{ path: 'src/b.ts', sha256: HASH_B }],
            claimJev: { mode: 'active', consent: true, band: 'confirm', decision: 'confirm', confidence: 0.7 },
            packet: { present: true, specVersion: '1' },
        }));
        expect(everyFieldTagged(record)).toEqual([]);
        // Non-vacuous: the tagged-value walk actually visits every payload, so an untagged branch
        // would be caught. (Its count is asserted exactly; `trust` itself is not walked.)
        // turn, collectedAt, consumer, empty, cited, observationWindow, degraded, 1 call, packet,
        // 1 packet item, claim, claim.jev = 12, plus 2 reads × (claim + observed) = 4 — sixteen
        // tagged payloads under the envelope.
        expect(countTagged(record)).toBe(16);
        const values = new Set(trustValues(record));
        expect([...values].sort()).toEqual([...PROVENANCE_VALUES].sort());
        // ESO's own measurements vs the host's word.
        expect(record.turn.trust).toBe('eso-observed');
        expect(record.observationWindow.trust).toBe('eso-observed');
        // F-3: a read is TWO records — the host named the path, ESO hashed it. Nothing here lets
        // the record claim ESO observed a path it merely received.
        expect(record.reads[0].claim.trust).toBe('host-reported');
        expect(record.reads[0].observed.trust).toBe('eso-observed');
        expect(Object.keys(record.reads[0].observed)).not.toContain('path');
        expect(record.calls[0].trust).toBe('host-reported');
        expect(record.packet.trust).toBe('host-reported');
        expect(record.packet.items[0].trust).toBe('host-reported');
        expect(record.claim.trust).toBe('host-reported');
        expect(record.claim.jev?.trust).toBe('host-reported');
    });

    it('INV-EVCO-01 one record per {traceId, workerId, hostStep}: the key twice yields an identical record', () => {
        const build = () => collectTurnPrimitives(input({
            observations: [actionRow('o1', ['src/a.ts'])],
            claimJev: { mode: 'shadow', consent: true, band: 'open', decision: 'ask' },
        }));
        const first = build();
        const replay = build();
        expect(replay.eventId).toBe(first.eventId);
        expect(fingerprint(replay)).toBe(fingerprint(first));
        // Every spelling of the same key names the same turn ⇒ the same event id ⇒ a duplicate on store.
        expect(turnKeyOf({ traceId: 'trace-1', workerId: 'worker-1', hostStep: 3 })).toBe('worker-1@trace-1#3');
        const numericString = collectTurnPrimitives(input({ turn: { traceId: ' trace-1 ', workerId: 'worker-1', hostStep: '3' as unknown as number } }));
        expect(numericString.eventId).toBe(first.eventId);
        // A different step, worker or trace is a different record.
        for (const turn of [
            { traceId: 'trace-1', workerId: 'worker-1', hostStep: 4 },
            { traceId: 'trace-1', workerId: 'worker-2', hostStep: 3 },
            { traceId: 'trace-2', workerId: 'worker-1', hostStep: 3 },
        ]) {
            expect(collectTurnPrimitives(input({ turn })).eventId).not.toBe(first.eventId);
        }
        // AC-5: one envelope per turn with a deterministic event id derived from the turn key.
        expect(first.event).toBe('evidence.collected');
        expect(first.schemaVersion).toBe(1);
        expect(first.eventId).toBe(`evc:${turnKeyOf(first.turn)}`);
    });

    it('INV-EVCO-05 no jev ⇒ claim.jev:null and an empty disagreement', () => {
        for (const claimJev of [null, undefined, 'garbage', [], 42, true]) {
            const record = collectTurnPrimitives(input({
                claimJev,
                observations: [actionRow('o1', ['src/a.ts'], 'Bash')],
                packet: { present: true, specVersion: '1' },
            }));
            expect(record.claim).toEqual({ trust: 'host-reported', jev: null });
            // Blanket invariant: the reducer never produces a disagreement.
            expect(record.disagreement).toEqual([]);
        }
    });

    it('INV-EVCO-09 malformed host data never throws and becomes an absent/unverifiable marker', () => {
        const junk = [
            undefined, null, 0, 'string', [], [null], [1, 'x', true], { turn: null }, { turn: { hostStep: 'NaN' } },
            { observations: { not: 'an array' } }, { observations: [null, 3, 'x'] },
            { observations: [{ event: 'action.recorded', evidence: null }] },
            { observations: [{ event: 'action.recorded', evidence: { files: 'not-an-array', tool: 7 } }] },
            { observations: [{ event: 'file.read', evidence: { path: 42, sha256: {} } }] },
            { observations: [{ event: 'evidence.packet', evidence: { items: 'x' } }] },
            { observations: [{ event: 'evidence.packet', evidence: { items: [null, { id: 5, verified: 'yes' }, { hash: 'zz' }] } }] },
            { reads: 'nope' }, { reads: [null, {}] }, { calls: [null, { tool: null }] },
            { claimJev: { mode: 7, consent: 'true', confidence: NaN, band: {}, decision: [], reason: 3 } },
            { observationWindow: { limit: 'many', rowsReturned: null } },
            { collectedAt: { at: 1 } }, { packet: 'x' }, { consumerRoot: 9 },
        ];
        for (const overrides of junk) {
            let record: CollectorRecord | undefined;
            expect(() => { record = collectTurnPrimitives(overrides as unknown as CollectorInput); }).not.toThrow();
            // Output stays serialisable and tagged whatever came in — a missing field is a marker.
            expect(typeof fingerprint(record)).toBe('string');
            expect(everyFieldTagged(record)).toEqual([]);
            // The eight payloads that exist on every record are all tagged, whatever the input was.
            expect(countTagged(record)).toBeGreaterThanOrEqual(8);
            expect(record!.disagreement).toEqual([]);
        }
        // The malformed jev narrows to the absent marker rather than being guessed.
        const record = collectTurnPrimitives(input({ claimJev: { mode: 7, consent: 'true', confidence: NaN, band: {}, decision: [], reason: 3 } }));
        expect(record.claim.jev).toEqual({
            trust: 'host-reported', mode: null, consent: null, confidence: null, band: null, decision: null, reason: null,
        });
        // A packet item that lies about verification is recorded unverified, not dropped.
        const packet = collectTurnPrimitives(input({
            observations: [{ id: 'p', event: 'evidence.packet', evidence: { items: [{ id: 5, verified: 'yes' }, { id: 'i', kind: 'file', hash: 'ZZ' }] } }],
        }));
        expect(packet.packet.items).toEqual([
            { trust: 'host-reported', id: '', kind: '', hash: null, requirementId: null, verified: null, status: 'unverified' },
            { trust: 'host-reported', id: 'i', kind: 'file', hash: null, requirementId: null, verified: null, status: 'unverified' },
        ]);
        expect(packet.packet.verified).toBe(false);
    });

    it('packet.verified only when every cited item is verified and hashed', () => {
        const item = (id: string, extra: Record<string, unknown>) => ({ id, kind: 'file', hash: HASH_A, ...extra });
        const verified = collectTurnPrimitives(input({ packetItems: [item('i1', { verified: true }), item('i2', { verified: true })] }));
        expect(verified.packet).toMatchObject({ trust: 'host-reported', present: false, verified: true });
        expect(verified.packet.items[0]).toMatchObject({ id: 'i1', status: 'verified', hash: HASH_A });
        for (const items of [
            [item('i1', { verified: true }), item('i2', { verified: false })],
            [item('i1', { verified: true }), item('i2', { hash: null })],
            [item('i1', {})],
            [],
        ]) {
            expect(collectTurnPrimitives(input({ packetItems: items })).packet.verified).toBe(false);
        }
    });

    it('citations are counted from the rows as sent, including rows that reduce to no primitive', () => {
        const record = collectTurnPrimitives(input({
            observations: [
                { id: 'o1', event: 'action.recorded', evidence: { tool: 7, files: ['src/a.ts', 'src/b.ts'] } },
                { id: 'o2', event: 'evidence.packet', evidence: { items: [{ id: 'i1', kind: 'file' }] } },
            ],
            observationWindow: { limit: 10, rowsReturned: 2 },
        }));
        // Both packets and reads were cited; the call reduced to nothing, so it is cited but not a primitive.
        expect(record.cited).toEqual({ trust: 'eso-observed', reads: 2, calls: 1, packetItems: 1 });
        expect(record.empty).toEqual({ trust: 'eso-observed', empty: false, primitives: 3 });
        // S2 can supply the counts and the primitive total for rows it reduces itself; malformed values
        // never lower the measured ones.
        const supplied = collectTurnPrimitives(input({
            cited: { calls: 2, reads: 'many', packetItems: null },
            primitiveCount: 5,
        }));
        expect(supplied.cited).toEqual({ trust: 'eso-observed', reads: 0, calls: 2, packetItems: 0 });
        expect(supplied.empty).toEqual({ trust: 'eso-observed', empty: false, primitives: 5 });
        const under = collectTurnPrimitives(input({
            observations: [readRow('o1', 'src/a.ts', HASH_A)],
            primitiveCount: -3,
            cited: { calls: -1 },
        }));
        expect(under.empty.primitives).toBe(1);
        expect(under.cited.calls).toBe(0);
    });

    it('counts occurrences per tool and per path without losing the rows that named them', () => {
        const record = collectTurnPrimitives(input({
            observations: [
                actionRow('o1', ['src/a.ts'], 'Read'),
                actionRow('o2', ['src/a.ts'], 'Read'),
                readRow('o3', 'src/a.ts', HASH_A),
                { id: 'o4', event: 'action.recorded', traceId: 'trace-1', workerId: 'worker-1', hostStep: 3, evidence: { files: ['src/a.ts'] } },
            ],
            observationWindow: { limit: 500, rowsReturned: 4 },
        }));
        expect(record.calls).toEqual([{ trust: 'host-reported', tool: 'Read', occurrences: 2 }]);
        const read = record.reads.find((entry) => entry.claim.path === 'src/a.ts');
        expect(read?.claim.occurrences).toBe(4);
        expect(read?.claim.sources).toEqual(['o1', 'o2', 'o3', 'o4']);
        expect(record.empty.primitives).toBe(2);
    });
});
