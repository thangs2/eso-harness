/**
 * P9 — request detail visual parity with the legacy Observatory page.
 *
 * The page was re-skinned (not rewritten) to mirror the legacy information hierarchy and visual
 * language while keeping every proof block and every honest empty state:
 *
 *   header (prompt h1 + badges + one meta line + collapsible Identity)
 *   → at-a-glance (Verdict | Effectiveness | Write gate | Cost)
 *   → 8-stage stepper → E2E flow → tabs → full-width waterfall.
 *
 * Contract under test:
 *   · the legacy structure markers exist and render in that order;
 *   · the card chrome is legacy-style: icon chips, accent left rail, status dots, token tiles;
 *   · the stepper keeps the 8 pipeline v2 stage ids, one row at ≥1200, and one selected step;
 *   · the E2E step cards are dense: 3 sub-columns, empty steps collapse to one line;
 *   · the waterfall keeps the legacy rail only when files/tools/LLM data exists;
 *   · all mandatory honest strings survive the revamp;
 *   · styles are component-scoped layout tokens only — no hardcoded `Npx` outside borders;
 *   · type scale: body 13px, secondary 12px, card title 14px, h1 26–28px, badge 11px.
 *
 * Chạy: node --test qc/eso-request-visual-parity.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const PAGE_DIR = new URL('../eso/ui/apps/control-plane/src/app/features/observatory/pages/request-detail/', import.meta.url);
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
    // Read each component as ONE unit (ts + html + scss) and keep the page template with it:
    // several assertions slice PAGE between `selector:` markers, which only works if a
    // component's markup follows its class.
    const bases = new Set();
    for (const entry of readdirSync(PAGE_DIR)) bases.add(entry.replace(/\.(ts|html|scss)$/, ''));
    for (const entry of readdirSync(new URL('components/', PAGE_DIR))) bases.add(`components/${entry.replace(/\.(ts|html|scss)$/, '')}`);
    const files = [...bases]
        .sort((a, b) => (ORDER.indexOf(`${a}.ts`) + 1 || ORDER.length + 1) - (ORDER.indexOf(`${b}.ts`) + 1 || ORDER.length + 1) || a.localeCompare(b))
        .flatMap((base) => ['ts', 'html', 'scss'].map((ext) => {
            try { return readFileSync(new URL(`${base}.${ext}`, PAGE_DIR), 'utf8'); } catch { return ''; }
        }));
    files.push(readFileSync(new URL('../request-detail.page.ts', PAGE_DIR), 'utf8'));
    files.push(readFileSync(new URL('../request-detail.page.html', PAGE_DIR), 'utf8'));
    return files.join('\n');
};
const PAGE = readPageFolder();
const STYLES = [readFileSync(new URL('../request-detail.page.scss', PAGE_DIR), 'utf8')]
    .concat(readdirSync(PAGE_DIR).filter((f) => f.endsWith('.scss')).map((f) => readFileSync(new URL(f, PAGE_DIR), 'utf8')))
    .concat(readdirSync(new URL('components/', PAGE_DIR)).filter((f) => f.endsWith('.scss')).map((f) => readFileSync(new URL(`components/${f}`, PAGE_DIR), 'utf8')))
    .join('\n');
const PAGE_HTML = readFileSync(new URL('../request-detail.page.html', PAGE_DIR), 'utf8');

/** Mandatory strings the existing qc suites (and the operator) assert verbatim. */
const MANDATORY_STRINGS = [
    'No scope decision was recorded for this turn',
    'No host signal was reported for this turn',
    'Not issued yet',
    'Verified · hash ok',
    'Verification failed',
    'No JEV decision was recorded',
    'Band mismatch',
    'No effectiveness data for this request',
    'No gaps recorded',
    'No rule reference was recorded',
    'No action event was captured (host did not report it)',
    'No host evidence for this step',
];

/** Pipeline v2 — the eight stages the stepper must keep (ids, not a local order). */
const STAGE_IDS = ['intake-law', 'decision-jev', 'evidence-recon', 'sufficiency', 'slp', 'execution', 'seal', 'report'];

test('layout markers render in the professional order: header → effectiveness → stepper → flow → glance → tabs', () => {
    const header = PAGE.indexOf('<header class="request-hero"');
    const glance = PAGE.indexOf('class="glance-grid top-grid"');
    const stepper = PAGE.indexOf('<nav class="pipeline-stepper"');
    const endflow = PAGE.indexOf('class="endflow"');
    const tabs = PAGE.indexOf('class="tabs drill-tabs"');
    const pageHero = PAGE.indexOf('<eso-request-hero');
    const pageEffectiveness = PAGE.indexOf('<eso-evidence-effectiveness');
    const pageTabPanel = PAGE.indexOf('class="tab-panel" role="tabpanel"');
    assert.ok(header > 0, 'header hero marker');
    assert.ok(glance > 0, 'at-a-glance row marker');
    assert.ok(stepper > 0, 'pipeline stepper marker');
    assert.ok(endflow > 0, 'end-to-end flow marker');
    assert.ok(tabs > 0, 'drill tabs marker');
    assert.ok(pageHero > 0 && pageEffectiveness > pageHero, '5-Axis Evidence Effectiveness panel sits below hero');
    assert.ok(pageTabPanel > tabs, 'role="tabpanel" wraps the active drill tab content');
    // Render order lives in the page template, not in how the folder happens to sort.
    const order = ['<eso-request-hero', '<eso-evidence-effectiveness', '<eso-pipeline-stepper', '<eso-pipeline-flow', '<eso-executive-diagnostics', 'class="tabs drill-tabs"']
        .map((marker) => PAGE_HTML.indexOf(marker));
    assert.ok(order.every((at) => at >= 0), 'every panel is mounted in the page template');
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'panels render hero → effectiveness → stepper → flow → executive cards → tabs');
    assert.equal(PAGE.indexOf('<main class="detail-page">'), -1, 'shell owns main; page root stays a div');
    // The old standalone metadata card is gone: identity folds into the header.
    assert.equal(PAGE.includes('Request metadata'), false, 'no separate Request metadata card');
});

test('header: real h1 prompt, badge row, one meta line and collapsible Identity', () => {
    const start = PAGE.indexOf('<header class="request-hero"');
    const hero = PAGE.slice(start, PAGE.indexOf('</header>', start));
    assert.match(hero, /<h1 class="request-query">\{\{ queryText\(\) \}\}<\/h1>/);
    assert.match(hero, /class="badges hero-badges"/);
    assert.match(hero, /class="chip" \[class\]="'tone-' \+ item\.tone"[\s\S]{0,120}<span class="chip-dot"/);
    assert.match(PAGE, /\{\s*label:\s*'status',\s*value:\s*status/);
    assert.match(PAGE, /label:\s*'verdict',\s*value:/);
    assert.match(hero, /class="hero-meta"/);
    for (const key of ['Started', 'Duration', 'Host', 'Runtime', 'Model', 'Actor']) {
        assert.match(hero, new RegExp(`<span class="meta-key">${key}</span>`), `meta line carries ${key}`);
    }
    assert.match(hero, /class="identity-details"/);
    assert.match(hero, /<summary class="identity-summary">/);
    assert.match(hero, /class="identity-grid"/);
    assert.match(hero, /Request hash/);
    assert.match(hero, /class="copy-path" \(click\)="copyRequestId\(request\.observationId\)"/);
    assert.match(PAGE, /readonly requestIdCopied = signal\(false\)/);
    assert.match(PAGE, /copyRequestId\(id: string\): void/);
    // 2-line clamp and the 26–28px scale at ≥1200.
    assert.match(STYLES, /\.request-query\s*\{[^}]*-webkit-line-clamp:\s*2/);
    assert.match(STYLES, /\.request-query\s*\{[^}]*font-size:\s*var\(--fs-h1\)/);
    assert.match(STYLES, /@media \(min-width: 75rem\) \{ \.request-query \{ font-size: var\(--fs-h1-lg\); \} \}/);
});

test('at-a-glance row: verdict + effectiveness, then the two large gate + cost cards', () => {
    const start = PAGE.indexOf('class="glance-grid top-grid"');
    const row = PAGE.slice(start, PAGE.indexOf('<nav class="pipeline-stepper"', start));
    assert.match(row, /class="verdict-hero"/);
    assert.match(row, /class="effectiveness"/);
    assert.match(row, /class="panel gate-card"/);
    assert.match(row, /class="panel tokens"/);
    assert.equal((row.match(/<div class="kpi-tile">/g) ?? []).length, 7, 'all seven effectiveness values stay');
    assert.match(row, /class="token-figures"/);
    assert.match(row, /Host signals:<\/span> not reported/, 'null signals fold to one inline line');
    // Legacy gate + cost row: two large cards on the second row of the at-a-glance grid.
    assert.match(STYLES, /\.glance-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
    assert.match(row, /class="gate-big"/, 'gate keeps a large state word');
    assert.match(row, /class="token-split-bar"/, 'cost keeps a proportion gauge');
    assert.match(row, /class="verdict-meaning"/, 'verdict explains what the level means');
    assert.match(row, /class="score-track"/, 'verdict score has a proportion track');
    assert.match(row, /class="gap-chip"/, 'verdict lists gap codes');
    assert.match(row, /class="score-ledger"/, 'verdict shows the score arithmetic');
    assert.match(row, /class="ledger-row negative"/, 'each gap subtracts 25 explicitly');
    assert.match(row, /class="score-impact"/, 'verdict explains what the score affects');
    assert.match(row, /PROOF_TOTAL/, 'proof total is named, not magic');

    assert.match(row, /gate-meaning/, 'write gate explains its state');
    assert.match(row, /gate-action/, 'write gate says how to fix a missing decision');
    assert.match(row, /gate-criteria/, 'write gate states the three scope rules');

    assert.match(STYLES, /h2\s*\{[^}]*font-size:\s*var\(--fs-title\)/);
    assert.match(STYLES, /\.figure\.headline strong\s*\{[^}]*font-size:\s*var\(--fs-big\)/);
    assert.match(STYLES, /\.mini-btn\s*\{/, 'small Show/Copy actions');
});

test('card chrome mirrors the legacy language: icon chips, accent rails, status dots, token tiles', () => {
    const chips = PAGE.match(/class="icon-chip/g) ?? [];
    assert.ok(chips.length >= 4, `expected icon chips on the card heads (found ${chips.length})`);
    assert.match(STYLES, /\.icon-chip\s*\{[\s\S]*?border:\s*1px solid[\s\S]*?border-radius:\s*\.5rem/);
    // Legacy accent left rail on every card.
    assert.match(STYLES, /border-left:\s*3px solid var\(--card-accent/);
    // Status chips and gate state carry a dot as a second signal, not colour alone.
    assert.match(PAGE, /class="chip" \[class\]="'tone-' \+ item\.tone"[\s\S]{0,120}<span class="chip-dot"/);
    assert.match(PAGE, /class="gate-big"[\s\S]{0,120}<span class="status-dot"/);
    assert.match(STYLES, /\.status-dot\s*\{[^}]*border-radius:\s*50%/);
    // Cost card keeps its token figures; the telemetry tab keeps its token tiles.
    assert.match(PAGE, /class="token-figures"/, 'tokens card figures');
    assert.match(PAGE, /class="token-tiles"/, 'telemetry tab tiles');
    // Section rhythm: page stack owns the vertical gap.
    assert.match(STYLES, /\.detail-page\s*\{[\s\S]*?gap:\s*var\(--space-5\)/);
});

test('stepper keeps the 8 v2 stage ids, legacy ring badges and a single selected step', () => {
    for (const id of STAGE_IDS) {
        assert.match(PAGE, new RegExp(`case '${id}':`), `icon for ${id}`);
    }
    assert.match(PAGE, /@for \(stage of stages\(\); track stage\.id; let index = \$index\)/);
    assert.match(PAGE, /class="pipeline-step-title">\{\{ stage\.title \}\}/);
    assert.match(PAGE, /class="stage-icon"/);
    assert.match(PAGE, /iconPath\(stage\.id\)/);
    // Selection — never the tab — decides which single step is active.
    assert.match(PAGE, /\[class\.active\]="selectedStepId\(\) === stage\.id"/);
    assert.match(PAGE, /\[attr\.aria-current\]="selectedStepId\(\) === stage\.id \? 'step' : null"/);
    assert.doesNotMatch(PAGE, /\[class\.active\]="activeTab\(\) === stage\.tab"/);
    assert.doesNotMatch(PAGE, /\[attr\.aria-pressed\]/);
    // Legacy anatomy: no segmented card, 34–40px circular badge, 11px label + muted sub.
    assert.match(STYLES, /\.pipeline-stepper\s*\{[^}]*grid-template-columns:\s*repeat\(8, minmax\(0, 1fr\)\)/);
    assert.match(STYLES, /\.pipeline-stepper\s*\{[^}]*border:\s*0/);
    assert.match(STYLES, /\.pipeline-stepper\s*\{[^}]*background:\s*transparent/);
    assert.match(STYLES, /\.stage-badge\s*\{[^}]*width:\s*2\.5rem[^}]*height:\s*2\.5rem[^}]*border-radius:\s*50%/);
    assert.match(STYLES, /\.pipeline-step-title\s*\{[^}]*font-size:\s*\.71875rem/);
    assert.match(STYLES, /\.pipeline-step-sub\s*\{[^}]*color:\s*var\(--dim\)/);
    // Selected = ring + glow.
    assert.match(STYLES, /\.pipeline-step\.active \.stage-badge\s*\{[^}]*box-shadow:/);
    // No label ellipsis: the title is allowed to wrap; anything but truncation.
    assert.match(STYLES, /\.pipeline-step-title\s*\{[^}]*overflow-wrap:\s*anywhere/);
    assert.doesNotMatch(STYLES, /\.pipeline-step-title\s*\{[^}]*text-overflow:\s*ellipsis/);
    // Under 1200 the single row becomes horizontally scrollable.
    assert.match(STYLES, /@media \(max-width: 74\.9375rem\) \{[\s\S]*?\.pipeline-stepper \{[\s\S]*?overflow-x: auto;[\s\S]*?\}/);
});

test('E2E flow ports the legacy card anatomy and collapses empty steps to one slim row', () => {
    assert.match(PAGE, /@for \(step of steps\(\); track step\.id; let index = \$index\)/);
    assert.match(PAGE, /class="step-badge"[^>]*>STEP \{\{ index \+ 1 \}\}<\/span>\s*<span class="endflow-card-title">\{\{ step\.label \}\}<\/span>/);
    assert.match(PAGE, /class="endflow-subgrid" \[class\.single\]="step\.subcards\.length === 1"/);
    assert.match(PAGE, /class="sub-label">\{\{ sub\.label \}\}/);
    assert.match(PAGE, /class="sub-value">\{\{ sub\.value \}\}/);
    assert.match(PAGE, /class="sub-detail">\{\{ sub\.detail \}\}/);
    assert.match(PAGE, /class="status-pill" \[attr\.data-tone\]="tone\(step\)"[^>]*>\{\{ (?:step\.empty \? 'no evidence' : )?step\.status \}\}/);
    assert.match(PAGE, /No host evidence for this step/);
    assert.match(PAGE, /\(click\)="toggleStep\(step\)"/);
    assert.match(PAGE, /\[attr\.aria-expanded\]="isStepOpen\(step\)"/);
    assert.match(PAGE, /stage\.details\.filter\(\(detail\) => detail\.label === 'Law'\)/);
    // Legacy left rail: numbered circle + gradient connector, 1px coloured card.
    assert.match(PAGE, /class="endflow-no"/);
    assert.match(PAGE, /class="endflow-connector"/);
    assert.match(STYLES, /\.endflow-no\s*\{[^}]*border-radius:\s*50%/);
    assert.match(STYLES, /\.endflow-connector\s*\{[^}]*background:\s*var\(--connector/);
    assert.match(STYLES, /\.endflow-card\s*\{[^}]*padding:\s*var\(--space-3\) var\(--space-4\)[^}]*border:\s*1px solid var\(--line\)[^}]*border-radius:\s*var\(--radius-md\)/);
    assert.match(STYLES, /\[data-tone='decision'\]/);
    assert.match(STYLES, /\[data-tone='warn'\]/);
    assert.match(STYLES, /\.endflow-subgrid\s*\{[^}]*grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/);
    assert.match(STYLES, /\.endflow-sub\s*\{[^}]*background:\s*var\(--surface-2\)/);
    assert.match(STYLES, /\.endflow-sub \.sub-label\s*\{[^}]*font-size:/);
    assert.match(STYLES, /\.endflow-sub \.sub-detail\s*\{[^}]*font-size:\s*var\(--fs-label\)/);
    // An empty step collapses when !isStepOpen(step) and shows an honest empty note when opened.
    assert.match(PAGE, /\[class\.is-empty\]="step\.empty"\s*\[class\.is-open\]="isStepOpen\(step\)"/);
    assert.match(PAGE, /class="endflow-empty-note"/);
    assert.match(STYLES, /\.endflow-card-row\s*\{[^}]*display:\s*flex/);
    assert.match(STYLES, /\.endflow-empty-note \.note-icon\s*\{[^}]*color:\s*var\(--dim\)/);
});

test('drill tabs are full width, icon + label + count, and keep the five tabs', () => {
    assert.match(PAGE, /class="tabs drill-tabs" role="tablist"/);
    assert.match(PAGE, /class="tab-panel" role="tabpanel"/);
    for (const tab of ['waterfall', 'topology', 'decisions', 'rules', 'telemetry']) {
        assert.match(PAGE, new RegExp(`\\{ id: '${tab}' as const`), `tab ${tab}`);
    }
    assert.match(PAGE, /class="tab-icon"/);
    assert.match(PAGE, /class="tab-count">\{\{ tabCount\(tab\.id\) \}\}/);
    assert.match(PAGE, /\[class\.active\]="activeTab\(\) === tab\.id"/);
    assert.match(STYLES, /\.tabs\s*\{[^}]*width:\s*100%/);
    assert.match(STYLES, /\.tabs button\s*\{[^}]*flex:\s*1 1 auto/);
});

test('waterfall keeps the legacy rail only when data exists, plus dense event pills', () => {
    // The waterfall pane is its own component; slice the folder was a shortcut that only worked
    // while every file was .ts and sorted that way.
    const pane = ['ts', 'html', 'scss']
        .map((ext) => readFileSync(new URL(`components/waterfall-panel.component.${ext}`, PAGE_DIR), 'utf8'))
        .join('\n');
    assert.match(pane, /class="panel waterfall"/);
    assert.match(pane, /class="wf-summary"/);
    for (const chip of ['Files', 'Tool calls', 'LLM calls']) {
        assert.match(pane, new RegExp(`class="summary-chip">${chip}`), `waterfall summary chip: ${chip}`);
    }
    assert.match(pane, /class="event-table-head"/);
    assert.match(pane, /class="event-grid"/);
    assert.match(pane, /<time \[title\]="formatAt\(event\.at\)">\{\{ formatClock\(event\.at\) \}\}<\/time>/);
    assert.match(pane, /class="event-duration">\{\{ eventDuration\(event\) \}\}/);
    assert.match(pane, /<details class="event-evidence"/);
    // Dense legacy row: coloured PROMPT / TOOL / FAIL pill + monospace event.
    assert.match(pane, /class="event-pill" \[attr\.data-kind\]="eventKind\(event\)"/);
    assert.match(PAGE, /eventKind\(event: ObservationDto\): 'PROMPT' \| 'TOOL' \| 'FAIL'/);
    assert.match(STYLES, /\.event-pill\[data-kind='PROMPT'\]/);
    assert.match(STYLES, /\.event-pill\[data-kind='TOOL'\]/);
    assert.match(STYLES, /\.event-pill\[data-kind='FAIL'\]/);
    assert.match(STYLES, /\.event-table-head, \.event-grid\s*\{[^}]*grid-template-columns:\s*5rem minmax\(0, 2\.2fr\) 7rem 5\.5rem 4\.5rem/);
    // The right rail exists in the component, but only renders when a dataset exists.
    assert.match(pane, /@if \(hasRail\(\)\)/);
    assert.match(pane, /class="wf-rail"/);
    assert.match(pane, /Files touched/);
    assert.match(pane, /Tool call breakdown/);
    assert.match(pane, /LLM emissions/);
    assert.match(PAGE, /readonly hasRail = computed\(\(\) => this\.fileRows\(\)\.length > 0 \|\| this\.toolRows\(\)\.length > 0 \|\| this\.llmRows\(\)\.length > 0\)/);
    assert.match(STYLES, /\.wf-layout\.no-rail\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/);
    assert.match(STYLES, /\.waterfall-empty\s*\{/);
});

test('every mandatory honest string survives the visual revamp', () => {
    for (const text of MANDATORY_STRINGS) {
        assert.ok(PAGE.includes(text), `missing mandatory string: ${text}`);
    }
});

test('all existing proof blocks are still rendered', () => {
    assert.match(PAGE, /aria-label="Turn verdict \(Q1\)"/);
    assert.match(PAGE, /aria-label="5-Axis Evidence Effectiveness"/);
    assert.match(PAGE, /Why this verdict/);
    assert.match(PAGE, /Q3<\/span> Turn Proof/);
    assert.match(PAGE, /aria-label="Explicit Unknowns \(BR-18\)"/);
    assert.match(PAGE, /What changed/);
    assert.match(PAGE, /Q5<\/span> Integrity/);
    assert.match(PAGE, /aria-label="Receipt v2 Verified Sources"/);
    assert.match(PAGE, /Q6<\/span> What next/);
    assert.match(PAGE, /aria-label="Orchestration effectiveness \(pipeline v2\)"/);
    assert.match(PAGE, /aria-label="Host signals \(P6c\)"/);
    assert.match(PAGE, /class="endflow"/);
    assert.match(PAGE, /aria-label="Write gate \(Q2\)"/);
    assert.match(PAGE, /jev-block/);
    assert.match(PAGE, /Configured/);
    assert.match(PAGE, /Observed/);
});

test('type scale: 13px body, 12px secondary, 14px card title, 26–28px h1, 11px badge, 1.35 line-height', () => {
    assert.match(STYLES, /--fs-h1:\s*1\.625rem/);
    assert.match(STYLES, /--fs-h1-lg:\s*1\.75rem/);
    assert.match(STYLES, /--fs-title:\s*0\.875rem/);
    assert.match(STYLES, /--fs-body:\s*0\.8125rem/);
    assert.match(STYLES, /--fs-badge:\s*0\.6875rem/);
    assert.match(STYLES, /--lh:\s*1\.35/);
    // Nothing below 11px is allowed in the component styles.
    const sizes = [...STYLES.matchAll(/font-size:\s*([\d.]+)rem/g)].map((m) => Number(m[1]));
    assert.deepEqual(sizes.filter((size) => size < 0.6875), [], `font sizes below 11px: ${sizes.filter((size) => size < 0.6875)}`);
});

test('tokens-only styling: no hardcoded px outside borders and shadows', () => {
    const cleanStyles = STYLES.replace(/\/\*[\s\S]*?\*\//g, '');
    const bad = [];
    for (const match of cleanStyles.matchAll(/([a-z-]+)\s*:\s*([^;{}]+)/g)) {
        const prop = match[1].trim();
        const value = match[2];
        if (/^border(?:-|$)/.test(prop) || prop === 'box-shadow') continue;
        if (/\d+px/.test(value)) bad.push(`${prop}: ${value.trim()}`);
    }
    assert.deepEqual(bad, [], `hardcoded px outside borders:\n${bad.join('\n')}`);
    // Size/spacing/radius tokens are actually used.
    assert.match(STYLES, /padding:\s*var\(--page-pad\)/);
    assert.match(STYLES, /font-size:\s*var\(--text-xs\)/);
    assert.match(STYLES, /border-radius:\s*var\(--radius-md\)/);
});

test('no placeholder, TODO or fabricated data enters the page', () => {
    assert.doesNotMatch(PAGE, /\b(TODO|FIXME|MOCK|TBD)\b/);
    assert.doesNotMatch(PAGE, /lorem ipsum|dummy data|fake data|sample data/i);
    // The revamp must not invent a gate verdict or a host value outside the payload reads.
    assert.doesNotMatch(PAGE, /\?\?\s*'(allowed|blocked|HOT|WARM|COLD|flash|pro|zero)'/);
    assert.doesNotMatch(PAGE, /\|\|\s*'(allowed|blocked|HOT|WARM|COLD|flash|pro|zero)'/);
});
