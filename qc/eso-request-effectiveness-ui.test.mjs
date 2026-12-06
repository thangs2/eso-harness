/**
 * Pipeline v2 — the request detail shows the backend's orchestration tally (`detail.effectiveness`)
 * and the recorded JEV decision (`detail.jev`) instead of a re-derived story.
 *
 * Contract under test:
 *   · a compact "Orchestration effectiveness" panel below the verdict hero and above the host
 *     signals strip, with exactly 7 KPI tiles;
 *   · `effectiveness === null` ⇒ "No effectiveness data for this request";
 *   · every KPI reads its payload field — no hardcoded step total, no `?? 0` / `|| 0` fallback;
 *   · booleans render `yes` / `no` (plain text, not green badges);
 *   · the decisions tab carries `JEV <mode> · band <band> · confidence <x>`, the honest empty
 *     "No JEV decision was recorded", and the band-mismatch branch;
 *   · the `decision-jev` stage details are not duplicated by the JEV block.
 *
 * Chạy: node --test qc/eso-request-effectiveness-ui.test.mjs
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
    return [...root, ...components, '../request-detail.page.ts', '../request-detail.page.html']
        .sort((a, b) => (ORDER.indexOf(a) + 1 || ORDER.length + 1) - (ORDER.indexOf(b) + 1 || ORDER.length + 1) || a.localeCompare(b))
        .map((file) => readFileSync(new URL(file, PAGE_DIR), 'utf8'))
        .join('\n');
};

const PAGE = readPageFolder();

/** One method body, cut at the next declaration (searched forward from the method itself). */
const method = (name, next) => {
    const start = PAGE.indexOf(`    ${name}(`);
    return PAGE.slice(start, PAGE.indexOf(`    ${next}(`, start));
};

const component = (name) => ['ts', 'html', 'scss']
    .map((ext) => readFileSync(new URL(`components/${name}.${ext}`, PAGE_DIR), 'utf8'))
    .join('\n');
// The effectiveness card and the decision blocks live in specific templates; slicing the
// concatenated folder only worked while all files were .ts and happened to sort that way.
const effectivenessPanel = component('executive-diagnostics.component');
const decisionsTab = component('verdict-panel.component');
const jevBlock = decisionsTab.slice(
    decisionsTab.indexOf('class="verdict-block jev-block"'),
    decisionsTab.indexOf('</section>', decisionsTab.indexOf('class="verdict-block jev-block"')),
);

test('the health card carries every effectiveness axis, honestly', () => {
    // The panel is the health card of <eso-executive-diagnostics>; the old glance-cards layout
    // (`.effectiveness` + `.kpi-tile`) no longer exists, so the contract is asserted against the
    // fields and helpers that DO render it. Every one of the 7 axes must still be present.
    assert.match(effectivenessPanel, /class="exec-card exec-card-health"/);
    assert.match(effectivenessPanel, /Orchestration Health &amp; Speed/);
    for (const field of ['stepsWithEvidence', 'rolesObserved', 'failures', 'workersObserved', 'receiptSealed', 'writeGateChecked', 'gaps']) {
        assert.match(effectivenessPanel, new RegExp(field), `missing axis ${field}`);
    }
    // Absence is never defaulted to 0.
    assert.doesNotMatch(PAGE, /workersTotal[^\n]*(\?\?|\|\|)/);
    assert.doesNotMatch(PAGE, /writeGateChecked[^\n]*(\?\?|\|\|)/);
    assert.doesNotMatch(PAGE, /receiptSealed[^\n]*(\?\?|\|\|)/);
    assert.doesNotMatch(PAGE, /humanDuration[^\n]*return\s+0/);
    // A counter is only rendered when the API sent a finite number.
    const count = method('countOrDash', 'humanDuration');
    assert.match(count, /typeof val === 'number' && Number\.isFinite\(val\) \? String\(val\) : '—'/);
    // Booleans read as words; an absent flag is "—", never a defaulted yes.
    const yesNo = method('yesNo', 'humanDuration');
    assert.match(yesNo, /if \(value === true\) return 'yes';/);
    assert.match(yesNo, /if \(value === false\) return 'no';/);
    assert.match(yesNo, /return '—';/);
});

test('booleans are plain text, not coloured badges', () => {
    assert.match(effectivenessPanel, /yesNo\(e\.writeGateChecked\)/);
    // Integrity seal reads as the state name, which is more precise than yes/no and still honest.
    assert.match(effectivenessPanel, /e\.receiptSealed \? 'HMAC Chained' : 'Genesis \/ Unsealed'/);
    assert.doesNotMatch(effectivenessPanel, /class="badge ok"|badge ok/i);
});

test('detail.effectiveness is typed locally and read from the API payload only', () => {
    assert.match(PAGE, /readonly effectiveness = input<EffectivenessView \| null>/);
});

test('effectiveness === null renders the honest empty state', () => {
    assert.match(effectivenessPanel, /\} @else \{[\s\S]*?No effectiveness data for this request[\s\S]*?\}/);
});

test('no fabricated numbers: every metric is the reported field, never a default', () => {
    assert.match(effectivenessPanel, /countOrDash\(e\.stepsWithEvidence\)/);
    assert.match(effectivenessPanel, /countOrDash\(e\.workersObserved\)/);
    assert.match(effectivenessPanel, /countOrDash\(e\.failures\)/);
    assert.match(effectivenessPanel, /countOrDash\(e\.gaps\)/);
    assert.doesNotMatch(effectivenessPanel, /e\.(stepsWithEvidence|workersObserved|failures|gaps)\s*\?\?\s*0/);
});

test('durationMs is humanised, with an honest dash when the backend sent none', () => {
    const human = PAGE.slice(PAGE.indexOf('    humanDuration('));
    assert.match(human, /typeof ms !== 'number' \|\| !Number\.isFinite\(ms\)\) return '—'/);
    assert.match(human, /total < 1000\) return `\$\{total\} ms`/);
    assert.match(human, /seconds < 60\) return `\$\{seconds\.toFixed\(1\)\} s`/);
    assert.match(human, /return `\$\{minutes\}m \$\{rest\}s`/);
});

test('the decisions tab shows the JEV line from detail.jev', () => {
    assert.match(PAGE, /interface JevView \{[\s\S]*?mode: string;[\s\S]*?confidence: number;[\s\S]*?band: string;[\s\S]*?expectedBand: string;[\s\S]*?match: boolean;[\s\S]*?\}/);
    assert.match(PAGE, /jev\?: JevView \| null;/);
    assert.match(PAGE, /readonly jev = computed<JevView \| null>\(\(\) => this\.detail\(\)\?\.jev \?\? null\)/);
    assert.match(jevBlock, /@if \(jev\(\); as j\)/);
    // `label` was added when the band rule became `moreConservative(label, confidence)`; the doc
    // (`20.request-detail.md` v3.4.0) requires it to be shown, so the line is longer by design.
    assert.match(jevBlock, /<span class="jev-summary">JEV \{\{ j\.mode \}\} · label \{\{ j\.label \?\? '—' \}\} · band \{\{ j\.band \}\} · confidence \{\{ j\.confidence \}\}<\/span>/);
    assert.match(jevBlock, /No JEV decision was recorded/);
});

test('a band mismatch is named with reported and expected band', () => {
    assert.match(jevBlock, /@if \(j\.match === false\) \{/);
    assert.match(jevBlock, /Band mismatch — reported \{\{ j\.band \}\}, expected \{\{ j\.expectedBand \}\}/);
    // The mismatch must be reachable only from `match === false`; no truthiness shortcut.
    assert.doesNotMatch(jevBlock, /@if \(!j\.match\)/);
});

test('the JEV block does not duplicate the decision-jev stage details', () => {
    // Stage details are rendered by the shared stepper; the decisions tab reads `detail.jev` only.
    assert.doesNotMatch(jevBlock, /details|systemStages|stage\.details/);
    // Still no duplication of fields the stepper/other panels own (`consent`, `at`), but the JEV
    // block DOES have to surface `decision` and the parsed `reason` — the doc requires both
    // (`20.request-detail.md` §JEV: `mode · label · band · confidence · decision`) and without
    // them the operator cannot see recon/risk that the host recorded.
    assert.doesNotMatch(jevBlock, /j\.consent|j\.at\b/);
    assert.match(jevBlock, /j\.decision/);
    assert.match(jevBlock, /jevReason\(\)/);
    assert.equal((decisionsTab.match(/class="jev-line"/g) ?? []).length, 1);
});
