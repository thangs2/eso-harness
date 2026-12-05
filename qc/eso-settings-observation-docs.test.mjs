/** Observation config (F-03 §9) — doc + code conformance. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const doc = (p) => readFileSync(new URL(`../sdlc/${p}`, import.meta.url), 'utf8');
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const FRD = doc('05.requirements/01.specification/03.frd/03.consumer-registry.md');
const AC = doc('06.analysis/02.ac/AC-49.md');
const SCN = doc('06.analysis/03.scn/SCN-49.md');
const RTM = doc('06.analysis/04.rtm/RTM-OBSERVATION-CONFIG-01.md');
const UI = doc('08.ui-design/20.pages/12.settings-observation.md');
const PANEL = src('eso/ui/apps/control-plane/src/app/features/consumers/components/observation-panel.component.html');
const TAIL = src('eso/ui/apps/control-plane/src/app/features/consumers/pages/settings-tail.base.ts');
const STACK = src('eso/ui/apps/control-plane/src/app/features/consumers/components/stack-tab.component.html');

test('F-03 §9 · consent + event scope, evidence & JEV ở nơi khác', () => {
    assert.match(FRD, /## 9\. Bề mặt `settings\?tab=observation`/);
    assert.match(FRD, /PROFILE_JEV_NEEDS_CONSENT/);
    assert.match(FRD, /Open Observatory/);
    assert.match(FRD, /tab \*\*Stack\*\*/);
});

test('AC-49 4 tiêu chí + SCN + RTM', () => {
    for (let i = 1; i <= 4; i += 1) {
        assert.match(AC, new RegExp(`\`AC-49-${i}\``));
        assert.match(RTM, new RegExp(`\\|\\s*\`AC-49-${i}\``));
    }
    assert.match(SCN, /`SCN-49-1`/);
});

test('code · tab observation chỉ còn consent/events; timeline và JEV không còn render', () => {
    assert.match(PANEL, /Enable observation/);
    assert.match(PANEL, /Recorded events/);
    // Data surface phải ở /observatory, không phải settings.
    assert.doesNotMatch(PANEL, /Observation timeline/);
    assert.doesNotMatch(PANEL, /observation-list/);
    // JEV là policy → tab Stack.
    assert.doesNotMatch(PANEL, /JEV mode/);
    assert.doesNotMatch(PANEL, /Verdict input JSON/);
    assert.match(TAIL, /PROFILE_JEV_NEEDS_CONSENT|PROFILE_JEV_THRESHOLD/);
    // JEV ở tab Stack (policy surface).
    assert.match(STACK, /Judgment · JEV/);
    assert.match(STACK, /JEV mode/);
});

test('UI doc · không chép endpoint', () => {
    assert.doesNotMatch(UI, /GET \/api\//);
});

// W-JEV-9b — one rule, one code. The UI answered PROFILE_JEV_* while the server answered
// PROFILE_INVALID for the same inputs, so a caller had to know WHERE its save was caught to know
// what to catch. Both sides must now spell the same three codes.
test('W-JEV-9b · UI và server dùng chung mã lỗi JEV', () => {
    const REGISTRATION = src('eso/control-plane/src/modules/consumers/registration/registration.service.ts');
    const CODES = ['PROFILE_JEV_NEEDS_CONSENT', 'PROFILE_JEV_THRESHOLD', 'PROFILE_JEV_SECRET_REF'];
    for (const code of CODES) {
        assert.match(TAIL, new RegExp(code), `UI thiếu ${code}`);
        assert.match(REGISTRATION, new RegExp(code), `server thiếu ${code}`);
    }
    // `PROFILE_INVALID` chỉ còn cho lỗi shape (envelope/mode/baseUrl), không cho luật JEV.
    assert.doesNotMatch(REGISTRATION, /fail\('PROFILE_INVALID', 'JEV (shadow\/active requires|autoThreshold must be|.*must be between 0 and 1)/);
});

test('W-JEV-9b/ticket1 · Stack tab có ô nhập apiKeyRef, không chỉ help text', () => {
    // Before the ticket the note explained the ref but there was no field to type it into, so the
    // only way to set one was the API. The input is part of the JEV grid and is disabled when mode
    // is off, same as the thresholds.
    assert.match(STACK, /setJevApiKeyRef/);
    assert.match(STACK, /vm\(\)\.jevApiKeyRef\(\)/);
    assert.match(STACK, /API key ref/);
    assert.match(STACK, /placeholder="env:TYPESAFE_API_KEY"/);
    // The signal must live on the page draft, not the component, so Save/dirty sees the edit.
    assert.match(TAIL, /jevApiKeyRef\(\)\.trim\(\)/);
});

test('W-JEV-9b · help text apiKeyRef nói rõ chỉ nhận env:', () => {
    assert.match(STACK, /env:&lt;VAR_NAME&gt;|env:<VAR_NAME>/);
    assert.match(STACK, /PROFILE_JEV_SECRET_REF/);
    // Help text MUST name the rejected forms (so an operator does not type them), but must say
    // they are rejected — not that they are an accepted alternative spelling.
    assert.match(STACK, /rejected/i);
    assert.match(STACK, /secret:/);
    assert.match(STACK, /vault:/);
});

test('W-JEV-9b · form không xoá apiKeyRef khi Save', () => {
    // Trước W-JEV-9b, `jev` được dựng lại từ danh sách field cố định ⇒ mỗi lần Save xoá apiKeyRef.
    assert.match(TAIL, /\.\.\.previousJev/);
});
