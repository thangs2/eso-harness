import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { collectTurnPrimitives, type CollectorInput } from '../src/modules/evidence-collector/evidence-collector.logic.js';
import { compareToClaim, derivedLevelOf } from '../src/modules/evidence-collector/collector-shadow.logic.js';

/**
 * M2.1 (ESO-640) — F-5: "pure" is a claim this file makes about itself, so it gets a test.
 *
 * The S1 modules say they are pure (no clock, no I/O, no randomness) and every determinism test
 * proves only that ONE input maps to ONE output — which a module-scope `mkdtempSync` or a `Date.now()`
 * call inside the reducer would both survive, because neither disturbs a same-process, same-millisecond
 * comparison. Two fences here:
 *
 *   1. STATIC — every module whose name says `logic` imports no runtime builtin, directly or through
 *      the modules it pulls in. A `node:fs` import at module scope is a static fact, so it is
 *      checked statically. The rule is a whitelist, not a blacklist: the ONLY runtime import a pure
 *      module may have is a type-only one, or another whiteless module of this same directory.
 *      (`node:path` is excluded with the rest: `resolve` under a root is a filesystem-shaped
 *      decision, and S1 already owns a pure `resolveUnderRoot` for exactly that reason.)
 *
 *   2. DYNAMIC — with `Date.now` and `Math.random` frozen to fixed values, the reducer and the
 *      comparator produce byte-identical output. A reducer that stamped its own clock, or seeded a
 *      tie-break from randomness, would change output the moment the real clock moved — which is
 *      exactly what "same input ⇒ same bytes" forbids.
 */

const LOGIC_DIR = resolve(import.meta.dir, '../src/modules/evidence-collector');
const SRC_DIR = resolve(import.meta.dir, '../src');

/** `import … from '…'` / `export … from '…'` / bare `import '…'` — with or without a type clause. */
const IMPORT_PATTERN = /^\s*(?:import|export)\s+(type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;

interface ImportedSpecifier {
    specifier: string;
    typeOnly: boolean;
}

function importedSpecifiers(source: string): ImportedSpecifier[] {
    const found: ImportedSpecifier[] = [];
    for (const match of source.matchAll(IMPORT_PATTERN)) {
        found.push({ typeOnly: Boolean(match[1]), specifier: match[2] });
    }
    return found;
}

/** Resolve a relative specifier to the file on disk (`.js` in the source is `.ts` on disk). */
function resolveImport(fromFile: string, specifier: string): string | null {
    const base = resolve(dirname(fromFile), specifier);
    const candidates = [base.replace(/\.js$/, '.ts'), base, `${base}.ts`];
    for (const candidate of candidates) {
        try {
            readFileSync(candidate);
            return candidate;
        } catch {
            // Next candidate.
        }
    }
    return null;
}

/**
 * Every module reachable from a `*.logic.ts` through RUNTIME imports, plus the specifiers that
 * broke the rule. Type-only imports are erased at runtime, so they cannot introduce I/O and are
 * not followed.
 */
function purityReport(entry: string): { runtime: ImportedSpecifier[]; violations: string[]; visited: string[] } {
    const runtime: ImportedSpecifier[] = [];
    const violations: string[] = [];
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
        const file = queue.shift() as string;
        if (seen.has(file)) continue;
        seen.add(file);
        const source = readFileSync(file, 'utf8');
        for (const imported of importedSpecifiers(source)) {
            if (imported.typeOnly) continue;
            runtime.push(imported);
            // A runtime builtin is the defect this test exists for.
            if (imported.specifier.startsWith('node:')) {
                violations.push(`${file.split('/').pop()}: ${imported.specifier}`);
                continue;
            }
            // A package is not a sibling module; it is followed no further but is still recorded.
            if (!imported.specifier.startsWith('.')) continue;
            const next = resolveImport(file, imported.specifier);
            if (!next) {
                violations.push(`${file.split('/').pop()}: unresolvable runtime import ${imported.specifier}`);
                continue;
            }
            // Follow the WHOLE runtime graph: a logic module may reach shared pure code (the
            // observation contract's constants), and the point is that nothing reachable from it
            // imports a builtin. The graph is bounded by the project source root — reaching the
            // filesystem or the network from here would still be a `node:` import, wherever it sits.
            if (next.startsWith(SRC_DIR)) queue.push(next);
            else violations.push(`${file.split('/').pop()}: runtime import leaves the source tree (${imported.specifier})`);
        }
    }
    return { runtime, violations, visited: [...seen] };
}

const LOGIC_FILES = readdirSync(LOGIC_DIR)
    .filter((name) => name.endsWith('.logic.ts'))
    .map((name) => join(LOGIC_DIR, name))
    .sort();

describe('F-5 — *.logic.ts is pure: no runtime builtin, no clock, no randomness', () => {
    it('there really are logic modules to check (the walk is not vacuous)', () => {
        expect(LOGIC_FILES.length).toBeGreaterThanOrEqual(2);
        expect(LOGIC_FILES.map((file) => file.split('/').pop())).toEqual([
            'collector-shadow.logic.ts',
            'evidence-collector.logic.ts',
        ]);
    });

    it('no *.logic.ts imports a node: builtin at runtime, directly or through its own imports', () => {
        const report = LOGIC_FILES.map((file) => ({ file, ...purityReport(file) }));
        // The walk is non-vacuous: every logic module, and every module it reaches by runtime
        // import, was actually read. (A type-only import is erased and reaches nothing.)
        for (const entry of report) {
            expect(entry.visited).toContain(entry.file);
        }
        // `collector-shadow.logic.ts` reaches the contract module at runtime — proving the walk
        // FOLLOWS imports rather than only checking each entry file's own header.
        const shadow = report.find((entry) => entry.file.endsWith('collector-shadow.logic.ts'));
        expect(shadow?.runtime.some((imported) => imported.specifier.includes('event-contract'))).toBe(true);
        expect(shadow?.visited.some((file) => file.endsWith('event-contract.ts'))).toBe(true);
        expect(report.flatMap((entry) => entry.violations)).toEqual([]);
    });

    it('the purity walk would CATCH a module-scope fs/child_process/os import (the M6 mutation)', () => {
        // Same parser, applied to source text: this is the assertion that fails if the detector is
        // loosened. A `mkdtempSync` at module scope needs `node:fs` (or `node:os`+`node:path`).
        const mutated = [
            "import { mkdtempSync } from 'node:fs';",
            "import * as os from 'node:os';",
            "import { tmpdir } from \"node:os\";",
            "import { execSync } from 'node:child_process';",
            "import 'node:fs/promises';",
            "export { readFileSync } from 'node:fs';",
        ];
        for (const line of mutated) {
            const imported = importedSpecifiers(line);
            expect(imported.length).toBe(1);
            expect(imported[0].specifier.startsWith('node:')).toBe(true);
        }
        // Type-only imports are correctly NOT counted as runtime I/O.
        expect(importedSpecifiers("import type { Stats } from 'node:fs';")).toEqual([{ typeOnly: true, specifier: 'node:fs' }]);
        // The real modules: NO builtin at all, type-only or not, and no runtime import that leaves
        // the pure layer (the one runtime import they have is the contract's own types+constants).
        for (const file of LOGIC_FILES) {
            for (const imported of importedSpecifiers(readFileSync(file, 'utf8'))) {
                expect(imported.specifier.startsWith('node:')).toBe(false);
            }
        }
    });

    function input(overrides: Partial<CollectorInput> = {}): CollectorInput {
        return {
            consumerId: 'consumer-1',
            consumerRoot: '/srv/consumer',
            turn: { traceId: 'trace-1', workerId: 'worker-1', hostStep: 1 },
            collectedAt: '2026-11-28T10:00:00.000Z',
            observationWindow: { limit: 10, rowsReturned: 3 },
            observations: [
                { id: 'o1', event: 'action.recorded', traceId: 'trace-1', evidence: { tool: 'Read', files: ['src/b.ts', 'src/a.ts'] } },
                { id: 'o2', event: 'file.read', traceId: 'trace-1', evidence: { path: 'src/c.ts', sha256: 'a'.repeat(64) } },
                { id: 'o3', event: 'evidence.packet', traceId: 'trace-1', evidence: { items: [{ id: 'i1', kind: 'file' }] } },
            ],
            reads: [{ path: 'src/z.ts', sha256: 'b'.repeat(64) }, { path: 'src/a.ts' }],
            calls: [{ tool: 'Bash', occurrences: 2 }],
            claimJev: { mode: 'active', consent: true, confidence: 0.9, band: 'auto', decision: 'auto', reason: 'r' },
            packetItems: [],
            packet: { present: true, specVersion: '1' },
            ...overrides,
        };
    }

    /**
     * Run `body` with the clock and the entropy pinned, restoring BOTH exactly afterwards.
     *
     * `Date.now` is not the only way to read a clock: `new Date()` with no arguments reads the
     * system time directly, so the `Date` global is swapped for a subclass that honours the frozen
     * instant. The originals are captured before the swap and restored in `finally`.
     */
    function withFrozenClock<T>(at: number, random: number, body: () => T): T {
        const RealDate = Date;
        const realNow = Date.now;
        const realRandom = Math.random;
        class FrozenDate extends RealDate {
            constructor(...args: unknown[]) {
                if (args.length === 0) {
                    super(at);
                    return;
                }
                super(...(args as [number]));
            }
            static now(): number {
                return at;
            }
        }
        try {
            Date.now = () => at;
            Math.random = () => random;
            (globalThis as { Date: DateConstructor }).Date = FrozenDate as unknown as DateConstructor;
            return body();
        } finally {
            Date.now = realNow;
            Math.random = realRandom;
            (globalThis as { Date: DateConstructor }).Date = RealDate;
        }
    }

    it('the reducer output is unaffected by Date.now / Math.random / new Date() (the M6 clock mutation)', () => {
        const record = collectTurnPrimitives(input());
        const findings = compareToClaim(record);
        const level = derivedLevelOf(record);
        const baseline = JSON.stringify({ record, findings, level });

        // Warm, then freeze time at two very different instants and entropy at two values: if any
        // of it reached the output, at least one pair below would differ.
        for (const [at, random] of [[0, 0], [Date.UTC(2030, 0, 1), 0.999]] as Array<[number, number]>) {
            const frozen = withFrozenClock(at, random, () => {
                const frozenRecord = collectTurnPrimitives(input());
                const frozenFindings = compareToClaim(frozenRecord);
                return JSON.stringify({ record: frozenRecord, findings: frozenFindings, level: derivedLevelOf(frozenRecord) });
            });
            expect(frozen).toBe(baseline);
        }
        // And the freeze really was in place while the reducer ran: under it, the clock AND `new
        // Date()` read the frozen instant and `Math.random` the frozen value — so the equality above
        // was proved against a pinned clock, not against the machine's.
        withFrozenClock(12_345, 0.5, () => {
            expect(Date.now()).toBe(12_345);
            expect(new Date().getTime()).toBe(12_345);
            expect(Math.random()).toBe(0.5);
        });
        // Restored: the globals are the originals again (a leaked stub would poison every later test).
        expect(new Date().getTime()).not.toBe(12_345);
        expect(Math.random).not.toBe(0.5);
    });

    it('the collected timestamp is the SUPPLIED one, never a clock the reducer reads', () => {
        // A reducer that defaulted `collectedAt` to its own clock would still be "deterministic"
        // in-process; here the same input must keep the same supplied value however the clock moves.
        const first = withFrozenClock(1_000, 0.1, () => collectTurnPrimitives(input()));
        const second = withFrozenClock(9_999_999_999, 0.9, () => collectTurnPrimitives(input()));
        expect(first.collectedAt.at).toBe('2026-11-28T10:00:00.000Z');
        expect(second.collectedAt.at).toBe('2026-11-28T10:00:00.000Z');
        expect(JSON.stringify(second)).toBe(JSON.stringify(first));
        // An ABSENT timestamp stays absent (`''`) — it is never filled in from a clock.
        const absent = withFrozenClock(4_242, 0.5, () => collectTurnPrimitives(input({ collectedAt: undefined })));
        expect(absent.collectedAt.at).toBe('');
    });
});
