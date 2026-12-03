import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const UI = readFileSync(new URL('../eso/ui/apps/control-plane/src/app/features/consumers/components/prompt-mode-matrix.component.ts', import.meta.url), 'utf8');
// Rows live in the `.ts`; the prose and hints live in the template. Assertions about rendered text
// must read the template, or they can never match no matter what the UI says.
const TEMPLATE = readFileSync(new URL('../eso/ui/apps/control-plane/src/app/features/consumers/components/prompt-mode-matrix.component.html', import.meta.url), 'utf8');
const OVERVIEW = readFileSync(new URL('../eso/ui/apps/control-plane/src/app/features/consumers/components/worker-overview.component.html', import.meta.url), 'utf8');
const DOC = readFileSync(new URL('../sdlc/02.governance/01.standard/17.prompt-mode-guideline.md', import.meta.url), 'utf8');

test('matrix is rendered inside the workers tab', () => {
  assert.match(OVERVIEW, /<eso-prompt-mode-matrix \/>/);
  assert.match(UI, /selector: 'eso-prompt-mode-matrix'/);
});

test('matrix covers host × prompt × mode × protocol', () => {
  for (const host of ["host: 'AGY'", "host: 'DSH'", "host: 'Cursor'"]) assert.match(UI, new RegExp(host));
  for (const mode of ["mode: 'A'", "mode: 'B'", "mode: 'SLP'"]) assert.match(UI, new RegExp(mode));
  assert.match(UI, /mode=A review X/);
  assert.match(UI, /mode=B review X/);
  assert.match(UI, /to=dsh:main-chat/);
  assert.match(UI, /impl ESO-123 slp g swarm/);
  assert.match(UI, /mode: 'SWARM'/);
  assert.match(UI, /swarm=qc/);
});

test('status tones distinguish hard injector, skill-followed and rejected', () => {
  assert.match(UI, /'hard injector'.*'skill-followed'.*'SLP path'.*'rejected'/s);
  assert.match(UI, /tone: 'warn'/, 'cursor rows stay skill-followed');
  assert.match(UI, /tone: 'bad'/, 'invalid prompts are rejected');
});

test('documented matrix matches the rendered contract', () => {
  assert.match(DOC, /## 9\. Master matrix/);
  assert.match(DOC, /\| 4 \| AGY \| `mode=A review X`/);
  assert.match(DOC, /### 9\.1 Protocol matrix/);
  assert.match(DOC, /\| \*\*Cursor\*\* \| `beforeSubmitPrompt` \|/);
});

test('swarm rules are stated in the panel', () => {
  assert.match(TEMPLATE, /AGY-only execution shape for SLP/);
  assert.match(TEMPLATE, /One shape per run; never with Mode B/);
  // The opt-in hint is a matrix cell, so it lives in the component class.
  assert.match(UI, /ESO_SWARM_SUPPORTED=1/);
});

test('matrix explains that target comes from placement, never the prompt', () => {
  assert.match(TEMPLATE, /Never write <code>to=<\/code> in the prompt/);
  assert.match(UI, /sdlc\/02\.governance\/01\.standard\/17\.prompt-mode-guideline\.md/);
});
