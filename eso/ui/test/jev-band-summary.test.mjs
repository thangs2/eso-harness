/**
 * W-JEV-7 — the JEV band panel must render absence as absence, and must not editorialise.
 *
 * Two failure modes are being locked out:
 *   1. A band with no turns shown as `0`, which reads as a measured zero (`28` §2 luật 1).
 *   2. A label that turns counts into a cause ("calibration", "overconfident", "threshold too
 *      expensive") — `28:64` forbids exactly that inference.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const COMPONENT = path.resolve(
    HERE,
    '../apps/control-plane/src/app/features/observatory/components/jev-band-summary.component',
);
const read = (ext) => fs.readFileSync(`${COMPONENT}.${ext}`, 'utf8');

const TS = read('ts');
const HTML = read('html');
const SCSS = read('scss');

test('W-JEV-7 · band chưa có dữ liệu render `not captured`, không render 0', () => {
    assert.match(HTML, /not captured/i);
    // `notCaptured` (or turns === 0) drives the empty state...
    assert.match(TS, /notCaptured/);
    assert.match(TS, /stats\.notCaptured === true \|\| stats\.turns === 0/);
    // ...and the empty branch renders BEFORE any metric cell.
    const emptyIndex = HTML.indexOf('jev-band-notcaptured');
    const turnsCell = HTML.indexOf('{{ row.stats.turns }}');
    assert.ok(emptyIndex > 0 && turnsCell > 0, 'both branches must exist');
    assert.ok(emptyIndex < turnsCell, 'the `not captured` branch must precede the metric cells');
});

test('W-JEV-7 · panel nói rõ descriptive, không kết luận nhân quả', () => {
    assert.match(HTML, /Descriptive counts only/i);
    assert.match(HTML, /does not explain why/i);
    assert.match(HTML, /never changes a verdict/i);
    for (const forbidden of ['calibration', 'overconfident', 'threshold is too', 'confidence accuracy']) {
        assert.equal(
            `${TS}\n${HTML}`.toLowerCase().includes(forbidden.toLowerCase()),
            false,
            `panel must not claim "${forbidden}"`,
        );
    }
});

test('W-JEV-7 · panel hiển thị ngưỡng đã dùng và độ phủ receipt', () => {
    assert.match(TS, /criteriaDenominators/);
    assert.match(HTML, /Produced under/);
    assert.match(HTML, /receiptSealedTurns/);
    assert.match(TS, /totalTurns - summary\.notCapturedTurns/);
});

test('W-JEV-7 · component là standalone + OnPush + signals', () => {
    assert.match(TS, /standalone:\s*true/);
    assert.match(TS, /ChangeDetectionStrategy\.OnPush/);
    assert.match(TS, /signal\(/);
    assert.match(TS, /computed\(/);
    assert.match(TS, /input<string>/);
});

test('W-JEV-7 · panel được mount trên Observatory', () => {
    const page = fs.readFileSync(
        path.resolve(HERE, '../apps/control-plane/src/app/features/observatory/pages/observatory.page.html'),
        'utf8',
    );
    assert.match(page, /<eso-jev-band-summary/);
    assert.match(page, /\[consumerId\]="consumerId\(\)"/);
});

test('W-JEV-7 · scss dùng token, không hardcode px cho spacing', () => {
    assert.match(SCSS, /var\(--space-/);
    assert.equal(/margin:\s*\d+px/.test(SCSS), false, 'spacing phải dùng token, không px thô');
});

// A panel that reports a mismatch but offers no way to act on it leaves the operator stranded.
// The link must point at the tab that actually owns the policy, and must not render without a
// consumer (a link to `/consumers//settings` would be broken, not merely useless).
test('W-JEV-7 · panel offers a shortcut to the JEV policy tab', () => {
    assert.match(HTML, /Configure JEV policy/);
    assert.match(HTML, /\[routerLink\]="\['\/consumers', consumerId\(\), 'settings'\]"/);
    assert.match(HTML, /\[queryParams\]="\{ tab: 'stack' \}"/);
    assert.match(HTML, /@if \(consumerId\(\)\)/);
    assert.match(TS, /RouterLink/);
});

// The summary knows how many mismatches exist; the grid knows how to filter them. The panel only
// asks, and only when the count is real (a CTA on zero mismatches would be a dead control).
test('W-JEV-7 · panel can hand a real mismatch count to the request grid', () => {
    assert.match(TS, /readonly filterMismatch = output<void>\(\)/);
    assert.match(TS, /mismatchedTotal = computed/);
    assert.match(HTML, /@if \(mismatchedTotal\(\) > 0\)/);
    assert.match(HTML, /\(click\)="filterMismatch\.emit\(\)"/);
});

// The panel can report mismatches; the learning page is where a mismatch turns into a proposal.
// The link must exist and must not point at a consumer-less path.
test('W-JEV-7 · panel links to the learning page that owns proposals', () => {
    assert.match(HTML, /\[routerLink\]="\['\/consumers', consumerId\(\), 'learning'\]"/);
    assert.match(HTML, /Learning proposals/);
});
