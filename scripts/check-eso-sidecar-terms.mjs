#!/usr/bin/env node
/**
 * X17 — ESO sidecar terms guard.
 *
 * Law: agents/rules/core.eso-sidecar.mdc ("Forbidden terms in `eso/**`").
 * Decision: sdlc/03.inception/02.decision-log/12.option-c-multi-host-orchestration.md (`D-131`).
 *
 * ESO is config + sidecar + observatory + control plane; it is never the runtime. A route, table or
 * type that names a run/claim gives ESO an execution concept, which `D-131` forbids. That rule was
 * enforced by a human reviewer only, and `D-131` had to be corrected three times for exactly this.
 *
 * Two classes of legitimate use must NOT be flagged, and both are exempted explicitly rather than
 * inferred from SQL syntax — syntax cannot tell `knowledge_edge_claim` (an evidence claim, allowed
 * by `core.eso-sidecar.mdc`'s stated exception) from a hypothetical `job_claim` (a violation):
 *
 *   1. Evidence-sense `claim` — table/field/verb names the law already allows.
 *   2. Legacy cleanup — `DROP TABLE/INDEX/COLUMN` statements in `knowledge.bootstrap.sql` are how the
 *      old run tables and the `run_id` column were removed. Matching those would punish the migration
 *      that fixed the problem, so a DROP statement is skipped entirely.
 *
 * Usage: node scripts/check-eso-sidecar-terms.mjs [--json] [--root <dir>]
 * Exit:  0 = clean · 2 = findings · 1 = internal error
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const flagValue = (name) => {
    const inline = argv.find((arg) => arg.startsWith(`${name}=`));
    if (inline) return inline.slice(name.length + 1);
    const index = argv.indexOf(name);
    if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--')) return argv[index + 1];
    return null;
};
const ROOT = resolve(flagValue('--root') ?? process.env.ESO_GATE_ROOT ?? fileURLToPath(new URL('..', import.meta.url)));
const ESO = join(ROOT, 'eso');
const JSON_OUT = argv.includes('--json');

/** Source only. Build output (`dist/`) and bundles duplicate `src/` findings and are not authored. */
const SOURCE_EXT = /\.(ts|mts|cts|sql)$/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);

/** Terms that carry a run/execution concept anywhere in authored source. */
const BANNED = [
    { id: 'flow_run', re: /\bflow[_-]?runs?\b/i },
    { id: 'worker_run', re: /\bworker[_-]?runs?\b/i },
    { id: 'run_id', re: /\brun[_-]?ids?\b/i },
    { id: 'step_seq', re: /\bstep[_-]?seq\b/i },
    { id: 'run-requests', re: /\brun[_-]?requests?\b/i },
    { id: 'current_worker_id', re: /\bcurrent[_-]?worker[_-]?id\b/i },
];

/**
 * Explicit allow-list for the evidence sense of `claim`. Anything else that names a claim is a
 * finding, so a new `job_claim` table cannot slip in behind the exemption.
 */
const CLAIM_ALLOW = [
    /knowledge_edge_claim/,
    /\bsource_claim\b/,
    /\brecordEdgeClaim\b/,
    /decidedBy\s*[:=]\s*'claim'/,
    /kind\s+IN\s*\(\s*'claim'/,
    /\bclaimId\b/,
    /\bclaim_id\b/,
];

/** A cleanup statement removes the forbidden term; matching it would punish the fix. */
const LEGACY_CLEANUP = /^\s*(?:DROP\s+(?:TABLE|INDEX|COLUMN|VIEW)|ALTER\s+TABLE\s+\S+\s+DROP\s+COLUMN)/i;

/** `claim`/`advance` as an execution verb or SQL target — not the evidence sense. */
const CLAIM_EXECUTION = [
    // camelCase verbs: claimJob, advanceRun, claimSlot, ...
    /\b(?:claim|advance)(?:Run|Job|Jobs|Task|Tasks|Flow|Flows|Step|Steps|Work|Worker|Waiting|Queue|Dispatch|Slot)\w*/,
    // snake_case targets: job_claim, task_advance, worker_claim, ...
    /\b(?:job|run|work|worker|task|step|flow)_(?:claim|advance)\b/i,
    /\b(?:claim|advance)_(?:job|run|work|worker|task|step|flow)\b/i,
    // SQL naming a *_claim / *_advance table.
    /\b(?:create\s+table(?:\s+if\s+not\s+exists)?|insert\s+into|update|delete\s+from)\s+(?:\w+\.)?\w*_(?:claim|advance)\w*/i,
    // Route segments, including `:param` paths like '/runs/:id/advance'.
    /['"`][^'"`]*\/(?:claim|advance)(?:\/[^'"`]*)?['"`]/i,
];

const walk = (dir, out = []) => {
    let names;
    try {
        names = readdirSync(dir);
    } catch {
        return out;
    }
    for (const name of names) {
        if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
        const full = join(dir, name);
        let stats;
        try {
            stats = statSync(full);
        } catch {
            continue;
        }
        if (stats.isDirectory()) walk(full, out);
        else if (SOURCE_EXT.test(name) && !/\.test\.(ts|mts|cts)$/.test(name)) out.push(full);
    }
    return out;
};

const x17 = (root = ROOT) => {
    const files = walk(join(root, 'eso'));
    const findings = [];
    for (const file of files) {
        const lines = readFileSync(file, 'utf8').split('\n');
        for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index];
            const trimmed = line.trim();
            // A comment creates no route, table or type, and `core.eso-sidecar` bans those — not
            // prose. Matching comments flagged the law citation that documents the prohibition
            // (`observation.service.ts:10`) and the SQL comment that describes the legacy cleanup
            // (`knowledge.bootstrap.sql:355`), i.e. it punished the very sentences stating the rule.
            // Only authored code is scanned; the evidence-sense `claim` allow-list still applies to
            // code, so a real `job_claim` table cannot hide behind an exemption.
            if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('--')) continue;
            if (LEGACY_CLEANUP.test(line)) continue;
            for (const { id, re } of BANNED) {
                if (re.test(line)) {
                    findings.push({ file: relative(root, file), line: index + 1, term: id, text: trimmed.slice(0, 160) });
                }
            }
            // Not `\b(claim|advance)\b`: `claimJob` and `job_claim` have no word boundary around
            // `claim`, so a boundary gate silently skipped every camelCase verb and snake_case table
            // the matchers below exist to catch. Ask only whether the word appears at all.
            if (!/claim|advance/i.test(line)) continue;
            if (CLAIM_ALLOW.some((allow) => allow.test(line))) continue;
            if (CLAIM_EXECUTION.some((exec) => exec.test(line))) {
                findings.push({ file: relative(root, file), line: index + 1, term: 'claim/advance', text: trimmed.slice(0, 160) });
            }
        }
    }
    return { id: 'X17', files: files.length, findings };
};

const main = () => {
    try {
        const result = x17();
        if (JSON_OUT) {
            console.log(JSON.stringify(result, null, 2));
            process.exitCode = result.findings.length ? 2 : 0;
            return;
        }
        console.log(`X17 ESO sidecar      ${result.findings.length} vi phạm / ${result.files} file  ${result.findings.length ? '❌' : '✅'}`);
        // Every finding is printed: a truncated list that still claims a total reads as a miscount.
        for (const finding of result.findings) {
            console.log(`    ${finding.file}:${finding.line}  ${finding.term}  ${finding.text}`);
        }
        process.exitCode = result.findings.length ? 2 : 0;
    } catch (error) {
        console.error(`error: ${error?.message ?? error}`);
        process.exitCode = 1;
    }
};

export { x17 };
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
