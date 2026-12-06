import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (relPath) => readFileSync(new URL(`../${relPath}`, import.meta.url), 'utf8');
/** One component as a unit: class + template + styles (the template is where the markup lives). */
const component = (base) => ['ts', 'html', 'scss'].map((ext) => {
    try { return read(`${base}.${ext}`); } catch { return ''; }
}).join('\n');

const SHARED = 'eso/ui/apps/control-plane/src/app/shared/';
const DETAIL = 'eso/ui/apps/control-plane/src/app/features/observatory/pages/request-detail/components/';

const HINT = component(`${SHARED}section-hint.component`);
const HERO = component(`${DETAIL}request-hero.component`);
const STEPPER = component(`${DETAIL}pipeline-stepper.component`);
const FLOW = component(`${DETAIL}pipeline-flow.component`);
// Hint copy lives in the shared module now; the component only wires it into the template.
const GLANCE = component(`${DETAIL}executive-diagnostics.component`) + '\n' + read('eso/ui/apps/control-plane/src/app/features/observatory/pages/request-detail/request-detail.hints.ts');
const WATERFALL = component(`${DETAIL}waterfall-panel.component`);

test('hint is a native, keyboard-accessible details/summary with an aria-label', () => {
  assert.match(HINT, /<details class="section-hint" #hint>/);
  assert.match(HINT, /<summary \[attr\.aria-label\]="'Explain this section: ' \+ summary\(\)"/);
  assert.match(HINT, /role="note"/);
  assert.match(HINT, /@for \(item of items\(\); track item\.label\)/);
});

test('every major request-detail section carries a hint', () => {
  for (const [name, source] of Object.entries({ HERO, STEPPER, FLOW, GLANCE, WATERFALL })) {
    assert.match(source, /<eso-section-hint/, `${name} must render a hint`);
  }
  const glanceHints = (GLANCE.match(/<eso-section-hint/g) ?? []).length;
  assert.equal(glanceHints, 4, 'verdict, gate, effectiveness and cost each have one');
});

test('verdict hint defines all four levels and the score impact', () => {
  for (const level of ['allow', 'partial', 'deny', 'unknown']) {
    assert.match(GLANCE, new RegExp(`label: '${level}'`), `verdict hint defines ${level}`);
  }
  assert.match(GLANCE, /It measures evidence completeness, not model quality/);
  assert.match(GLANCE, /does not block writes by itself/);
  assert.match(GLANCE, /NOT deny: nothing rejected the turn/);
});

test('hints state what values mean instead of repeating labels', () => {
  assert.match(WATERFALL, /Failures keeps FAIL\/BLOCKED outcomes/);
  assert.match(STEPPER, /4\/8 means the other four stages have no proof/);
  assert.match(GLANCE, /"Not captured" means the host sent no usage data/);
});
