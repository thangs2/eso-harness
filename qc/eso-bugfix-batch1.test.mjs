import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => {
    const base = String(p).replace(/\.ts$/, '');
    return [p, `${base}.html`, `${base}.scss`].map((f) => {
        try { return readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'); } catch { return ''; }
    }).join('\n');
};
const store = read('eso/control-plane/src/platform/registry/store.ts');
const boundaries = read('eso/control-plane/src/modules/boundaries/boundary-policy.service.ts');
const detail = read('eso/ui/apps/control-plane/src/app/features/observatory/pages/request-detail.page.ts');

test('BUG-37 — CREATE SCHEMA idempotent (IF NOT EXISTS)', () => {
  assert.match(store, /CREATE SCHEMA IF NOT EXISTS/);
});

test('BUG-33 — grant hết hạn không còn "active"', () => {
  assert.match(boundaries, /!grant\.expiresAt \|\| Date\.parse\(grant\.expiresAt\) > Date\.now\(\)/);
});

test('BUG-30 — requestId subscribe paramMap, không đóng băng snapshot', () => {
  assert.match(detail, /readonly requestId = signal\(/);
  // Either form is fine as long as the route param is not frozen at snapshot time; the page
  // currently derives it reactively via combineLatest.
  assert.match(detail, /this\.route\.paramMap\.subscribe|combineLatest\(\[this\.route\.paramMap/);
  assert.match(detail, /getRequestDetail\(this\.consumerId\(\), this\.requestId\(\)\)/);
});
