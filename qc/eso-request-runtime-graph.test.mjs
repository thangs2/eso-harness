/**
 * P6b / B0-10 — the topology tab compares the configured pipeline (`detail.pipeline`)
 * with the observed worker path (`detail.events`) and names the divergence.
 * Source contract test (no browser).
 *
 * Chạy: node --test qc/eso-request-runtime-graph.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { mountedBases } from './mounted-components.mjs';

const PAGE_DIR = new URL('../eso/ui/apps/control-plane/src/app/features/observatory/pages/request-detail/', import.meta.url);
const MOUNTED = mountedBases(PAGE_DIR);
const ORDER = [
    'request-detail.models.ts',
    'request-detail.selectors.ts',
    'components/request-hero.component.ts',
    'components/executive-diagnostics.component.ts',
    'components/pipeline-stepper.component.ts',
    'components/pipeline-flow.component.ts',
    'components/waterfall-panel.component.ts',
    'components/graph-panel.component.ts',
    'components/verdict-panel.component.ts',
    'components/rules-panel.component.ts',
    'components/telemetry-panel.component.ts',
    'request-detail.page.ts',
];
const readPageFolder = () => {
    const root = readdirSync(PAGE_DIR).filter((file) => /\.(ts|html|scss)$/.test(file));
    const components = readdirSync(new URL('components/', PAGE_DIR)).filter((file) => /\.(ts|html|scss)$/.test(file) && MOUNTED.has(file.replace(/\.(ts|html|scss)$/, ''))).map((file) => `components/${file}`);
    return [...root, ...components, '../request-detail.page.ts']
        .sort((a, b) => (ORDER.indexOf(a) + 1 || ORDER.length + 1) - (ORDER.indexOf(b) + 1 || ORDER.length + 1) || a.localeCompare(b))
        .map((file) => readFileSync(new URL(file, PAGE_DIR), 'utf8'))
        .join('\n');
};
const PAGE = readPageFolder();
const STYLES = readdirSync(PAGE_DIR).filter((file) => file.endsWith('.scss') && MOUNTED.has(file.replace(/\.scss$/, '')))
    .concat(readdirSync(new URL('components/', PAGE_DIR)).filter((file) => file.endsWith('.scss') && MOUNTED.has(file.replace(/\.scss$/, ''))).map((file) => `components/${file}`))
    .map((file) => readFileSync(new URL(file, PAGE_DIR), 'utf8'))
    .join('\n');

/** The graph panel on its own: its class, template and styles, in that order. */
const TOPOLOGY = ['ts', 'html', 'scss']
    .map((ext) => readFileSync(new URL(`components/graph-panel.component.${ext}`, PAGE_DIR), 'utf8'))
    .join('\n');

/** One computed block, cut at the next `readonly` declaration or comment boundary. */
const block = (start, end) => PAGE.slice(PAGE.indexOf(start), PAGE.indexOf(end));

const CONFIGURED = block('readonly configuredGraph', 'readonly observedGraph');
const OBSERVED = block('readonly observedGraph', 'readonly divergence');
const DIVERGENCE = block('readonly divergence', 'ngOnInit()');

test('topology tab renders configured and observed columns side by side', () => {
    assert.match(TOPOLOGY, /aria-label="Configured pipeline"/);
    assert.match(TOPOLOGY, /aria-label="Observed worker path"/);
    assert.match(TOPOLOGY, /<h3>Configured<\/h3>/);
    assert.match(TOPOLOGY, /<h3>Observed<\/h3>/);
    assert.match(TOPOLOGY, /@for \(step of configuredGraph\(\); track step\.workerId/);
    assert.match(TOPOLOGY, /@for \(worker of observedGraph\(\); track worker\.workerId/);
    // configured: label + status in order; observed: worker + outcome
    assert.match(TOPOLOGY, /\{\{ step\.label \}\}/);
    assert.match(TOPOLOGY, /\{\{ step\.status \|\| '—' \}\}/);
    assert.match(TOPOLOGY, /\{\{ worker\.label \}\}/);
    assert.match(TOPOLOGY, /\{\{ worker\.outcome \}\}/);
    // both columns live in the topology tab, not in a new tab
    assert.match(PAGE, /\{ id: 'topology' as const, label: 'Graphs & Topology' \}/);
});

test('configured graph is detail.pipeline only, in server order — no static flow', () => {
    assert.match(
        CONFIGURED,
        /readonly configuredGraph = computed<ConfiguredGraphStep\[\]>\(\(\) => \(this\.detail\(\)\?\.pipeline \?\? \[\]\)\.map/,
    );
    assert.match(CONFIGURED, /workerId: step\.workerId/);
    assert.match(CONFIGURED, /label: step\.label/);
    assert.match(CONFIGURED, /status: step\.status/);
    // B0-10: a hardcoded worker order is exactly the fabrication this closes.
    assert.doesNotMatch(PAGE, /const PIPELINE\b/);
});

test('observed path is derived from detail.events, ordered, distinct workers', () => {
    assert.match(
        PAGE,
        /OBSERVED_WORKER_EVENTS: ReadonlySet<string> = new Set\(\['worker\.remote\.completed', 'worker\.completed', 'prompt\.submitted'\]\)/,
    );
    assert.match(OBSERVED, /for \(const event of this\.detail\(\)\?\.events \?\? \[\]\)/);
    assert.match(OBSERVED, /if \(!OBSERVED_WORKER_EVENTS\.has\(event\.event\)\) continue;/);
    assert.match(OBSERVED, /const seen = new Set<string>\(\);/);
    assert.match(OBSERVED, /if \(!workerId \|\| seen\.has\(workerId\)\) continue;/);
    assert.match(OBSERVED, /seen\.add\(workerId\);/);
    assert.match(OBSERVED, /path\.push\(/);
    assert.match(OBSERVED, /outcome: event\.outcome \|\| '—'/);
    // no worker id is invented when the event carried none
    assert.match(OBSERVED, /const workerId = \(event\.workerId \?\? ''\)\.trim\(\)/);
});

test('no fabricated nodes: each column reads only its own source', () => {
    const compare = PAGE.slice(
        PAGE.indexOf('<div class="runtime-compare">'),
        PAGE.indexOf('<div class="runtime-divergence"'),
    );
    const configuredColumn = compare.slice(0, compare.indexOf('aria-label="Observed worker path"'));
    const observedColumn = compare.slice(compare.indexOf('aria-label="Observed worker path"'));
    assert.doesNotMatch(configuredColumn, /events/);
    assert.doesNotMatch(observedColumn, /pipeline|configuredGraph/);
    assert.doesNotMatch(compare, /stages\(\)/);
    assert.match(DIVERGENCE, /this\.configuredGraph\(\)\.map/);
    assert.match(DIVERGENCE, /this\.observedGraph\(\)\.map/);
});

test('observed empty state is explicit — host did not report worker events', () => {
    assert.match(TOPOLOGY, /No observed worker path \(host did not report worker events\)/);
});

test('divergence rules: missing / extra / matches computed from the two graphs', () => {
    assert.match(DIVERGENCE, /const configuredSet = new Set\(configured\);/);
    assert.match(DIVERGENCE, /const observedSet = new Set\(observed\);/);
    assert.match(DIVERGENCE, /const missing = configured\.filter\(\(workerId\) => !observedSet\.has\(workerId\)\);/);
    assert.match(DIVERGENCE, /const extra = observed\.filter\(\(workerId\) => !configuredSet\.has\(workerId\)\);/);
    // matches requires identical order, not just identical membership
    assert.match(DIVERGENCE, /configured\.every\(\(workerId, index\) => workerId === observed\[index\]\)/);
    assert.match(DIVERGENCE, /missing\.length \? 'missing' : extra\.length \? 'extra' : orderMatches \? 'matches' : 'reordered'/);
    assert.match(DIVERGENCE, /kind: 'empty'/);
    // divergence lines render each rule explicitly
    assert.match(TOPOLOGY, /\[attr\.data-kind\]="divergence\(\)\.kind"/);
    assert.match(TOPOLOGY, /@case \('matches'\)/);
    assert.match(TOPOLOGY, /@case \('missing'\)/);
    assert.match(TOPOLOGY, /@case \('extra'\)/);
    assert.match(TOPOLOGY, /configured but never observed: \{\{ divergence\(\)\.missing\.join\(', '\) \}\}/);
    assert.match(TOPOLOGY, /observed but not configured: \{\{ divergence\(\)\.extra\.join\(', '\) \}\}/);
    assert.match(TOPOLOGY, /matches — configured order equals observed order/);
    assert.match(TOPOLOGY, /No configured or observed worker path to compare\./);
});

test('comparison styles keep golden layout tokens (no hardcoded spacing px)', () => {
    const START = STYLES.indexOf('.runtime-compare');
    const END = STYLES.indexOf('.divergence-line.extra');
    const CSS = STYLES.slice(START, END);
    assert.match(CSS, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/);
    assert.match(CSS, /gap: var\(--space-3\)/);
    assert.match(CSS, /padding: var\(--space-3\)/);
    assert.match(CSS, /border-radius: var\(--radius-sm\)/);
    assert.match(CSS, /\.runtime-divergence\[data-kind='matches'\]/);
    assert.match(CSS, /\.runtime-divergence\[data-kind='missing'\]/);
    assert.match(CSS, /\.runtime-divergence\[data-kind='extra'\]/);
    // The at-a-glance row and the graph columns each keep their own stack rule per component.
    assert.match(STYLES, /@media \(max-width: 63\.9375rem\) \{\s*\.exec-grid \{ grid-template-columns: 1fr; \}/);
    assert.match(STYLES, /@media \(max-width: 62\.5rem\) \{ \.runtime-compare \{ grid-template-columns: 1fr; \}/);
    const decls = CSS.match(/[a-z-]+\s*:\s*[^;{}]+/g) ?? [];
    const bad = decls.filter((decl) => {
        const prop = decl.split(':')[0].trim();
        if (/^border/.test(prop) || prop === 'box-shadow' || prop === 'border-radius') return false;
        return /\d+px/.test(decl);
    });
    assert.deepEqual(bad, [], `runtime graph CSS hardcodes px:\n${bad.join('\n')}`);
});
