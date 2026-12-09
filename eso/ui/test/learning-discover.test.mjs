/**
 * UI-2 — the learning page must be able to ASK for proposals, and must show the evidence behind
 * one before an operator approves it. Source-level: no Angular test runner in this workspace.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const base = new URL('../apps/control-plane/src/app/features/consumers/pages/learning.page', import.meta.url);
const read = (ext) => readFileSync(new URL(`${base.href}${ext}`), 'utf8');
const TS = read('.ts');
const HTML = read('.html');
const CLIENT = readFileSync(new URL('../libs/api-client/client.ts', import.meta.url), 'utf8');
const STORE = readFileSync(new URL('../apps/control-plane/src/app/features/consumers/state/learning-proposals.store.ts', import.meta.url), 'utf8');
const SERVICE = readFileSync(new URL('../apps/control-plane/src/app/features/consumers/data/learning-proposals.service.ts', import.meta.url), 'utf8');

test('UI-2 · discover calls the dedicated route and never applies on its own', () => {
    assert.match(CLIENT, /learning\/jev-band\/discover/);
    assert.match(SERVICE, /discoverJevBandProposals\(consumerId\)/);
    // Scanning only creates proposals; approve/apply stay separate human actions.
    const discoverBody = STORE.slice(STORE.indexOf('async discover('), STORE.indexOf('async act('));
    assert.ok(discoverBody.length > 0, 'discover() must exist');
    assert.doesNotMatch(discoverBody, /learningAction\(|act\(|'approve'|'apply'/);
});

test('UI-2 · the page reports what the scan produced instead of a silent refresh', () => {
    assert.match(HTML, /Scan JEV open-module/);
    assert.match(HTML, /createdCount\(\) \}\}<\/strong> proposal\(s\) created/);
    assert.match(HTML, /outcome\.skipped \|\| 'no proposal'/);
});

test('UI-2 · evidence is shown on the row, so approval is not blind', () => {
    assert.match(HTML, /proposal-evidence/);
    assert.match(HTML, /@for \(item of proposal\.evidence; track item\)/);
});

test('UI-2 · the page does not own <main> (the shell does)', () => {
    assert.match(HTML, /^<div class="learning-page">/);
    assert.doesNotMatch(HTML, /<main class="learning-page">/);
});
