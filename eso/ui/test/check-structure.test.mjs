import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The four boundary laws of `angular-standard` §1.2 exist so a layer cannot quietly reach into another.
// The defect this prevents: the checker matched the literal text `features/<x>` and therefore never saw a
// relative import such as `../../onboarding/data/consumer-profile.service.js` — the exact violation that
// `consumers.page.ts` shipped with while the check stayed green.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(HERE, '../scripts/check-structure.mjs');

/** Build a throwaway app tree from `{ 'features/a/pages/a.page.ts': '…' }` and run the checker on it. */
function run(files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eso-ui-structure-'));
    for (const [rel, body] of Object.entries(files)) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body);
    }
    try {
        execFileSync(process.execPath, [SCRIPT], { env: { ...process.env, ESO_UI_APP_ROOT: root }, stdio: 'pipe' });
        return { ok: true, out: '' };
    } catch (e) {
        return { ok: false, out: String(e.stderr ?? e.stdout ?? e.message) };
    }
}

const PAGE = (imports) => `${imports}\nexport class P {}\n`;

test('B-1: features must not import layout, even relatively', () => {
    const r = run({
        'layout/shell/shell.component.ts': 'export class Shell {}\n',
        'features/a/pages/a.page.ts': PAGE("import { Shell } from '../../../layout/shell/shell.component.js';"),
    });
    assert.equal(r.ok, false, 'a feature reaching into layout must fail');
    assert.match(r.out, /features.*layout|layout/);
});

test('B-2: layout must not import features', () => {
    const r = run({
        'features/a/pages/a.page.ts': PAGE(''),
        'layout/shell/shell.component.ts': "import { P } from '../../features/a/pages/a.page.js';\n",
    });
    assert.equal(r.ok, false, 'layout reaching into a feature must fail');
});

test('B-3: shared must not import features or layout', () => {
    const feature = run({
        'features/a/pages/a.page.ts': PAGE(''),
        'shared/x/x.component.ts': "import { P } from '../../features/a/pages/a.page.js';\n",
    });
    assert.equal(feature.ok, false, 'shared reaching into a feature must fail');

    const layout = run({
        'layout/shell/shell.component.ts': 'export class Shell {}\n',
        'shared/x/x.component.ts': "import { Shell } from '../../layout/shell/shell.component.js';\n",
    });
    assert.equal(layout.ok, false, 'shared reaching into layout must fail');
});

test('cross-feature imports are caught relatively, not only by the literal word', () => {
    const r = run({
        'features/a/pages/a.page.ts': PAGE("import { S } from '../../b/data/b.service.js';"),
        'features/b/data/b.service.ts': 'export class S {}\n',
    });
    assert.equal(r.ok, false, 'feature a importing feature b by relative path must fail');
});

test('the same import inside one feature is allowed', () => {
    const r = run({
        'features/a/data/a.service.ts': 'export class S {}\n',
        'features/a/pages/a.page.ts': PAGE("import { S } from '../data/a.service.js';"),
    });
    assert.equal(r.ok, true, `same-feature relative import must pass\n${r.out}`);
});

test('a correctly placed tree passes', () => {
    const r = run({
        'features/a/pages/a.page.ts': PAGE(''),
        'features/a/data/a.service.ts': 'export class S {}\n',
        'shared/state-frame/state-frame.component.ts': 'export class F {}\n',
        'core/scope/scope.service.ts': 'export class C {}\n',
    });
    assert.equal(r.ok, true, `clean tree must pass\n${r.out}`);
});

// ── G-71: placement rules had ZERO tests, which is why they drifted from the tree they describe.
// Before this, the checker rejected `components/<sub>/` and `pages/<page>/components/` — both shapes
// were already in use (21 files) — and accepted neither. Each accepted shape and each rejected one is
// pinned below, so the next change to these regexes fails a test instead of silently re-breaking the gate.

test('placement: components may nest under components/<sub>/', () => {
    const r = run({
        'features/a/components/reconciliation/reconciliation-hero.component.ts': 'export class H {}\n',
        'features/a/components/deep/nested/card.component.ts': 'export class C {}\n',
    });
    assert.equal(r.ok, true, `nested components are a valid shape\n${r.out}`);
});

test('placement: a page may co-locate its own components under pages/<page>/components/', () => {
    const r = run({
        'features/a/pages/a.page.ts': PAGE(''),
        'features/a/pages/detail/components/verdict-panel.component.ts': 'export class V {}\n',
        'features/a/pages/detail/components/deep/panel.component.ts': 'export class P {}\n',
    });
    assert.equal(r.ok, true, `page co-location is a valid shape\n${r.out}`);
});

test('placement: services may live in services/ as well as data/', () => {
    const r = run({
        'features/a/data/a.service.ts': 'export class A {}\n',
        'features/a/services/reconciliation.service.ts': 'export class R {}\n',
    });
    assert.equal(r.ok, true, `services/ is a valid shape\n${r.out}`);
});

test('placement: a component outside a feature, shared/ or layout/ is still rejected', () => {
    const r = run({ 'components/orphan.component.ts': 'export class O {}\n' });
    assert.equal(r.ok, false, 'an orphan component must still fail');
    assert.match(r.out, /\[Placement\] components\/orphan\.component\.ts/);
});

test('placement: a component in features/<f>/ under neither components/ nor a page still fails', () => {
    const r = run({ 'features/a/loose.component.ts': 'export class L {}\n' });
    assert.equal(r.ok, false, 'a component directly under the feature must fail');
    assert.match(r.out, /\[Placement\]/);
});

test('placement: a service outside data/services/core is still rejected', () => {
    const r = run({ 'features/a/loose.service.ts': 'export class S {}\n' });
    assert.equal(r.ok, false, 'a service outside data/services/core must fail');
    assert.match(r.out, /\[Placement\]/);
});

test('placement: pages must stay directly under features/<f>/pages/', () => {
    const r = run({ 'features/a/pages/deep/a.page.ts': PAGE('') });
    assert.equal(r.ok, false, 'a nested page must still fail');
});

test('placement: a store may live in shared/ (cross-feature state the shell reads)', () => {
    const r = run({
        'shared/shell-summary/shell-summary.store.ts': 'export class S {}\n',
        'features/a/state/a.store.ts': 'export class A {}\n',
    });
    assert.equal(r.ok, true, `shared/ is a legal home for a cross-feature store\n${r.out}`);
});

test('placement: a store outside state/ and shared/ is still rejected', () => {
    const r = run({ 'features/a/loose.store.ts': 'export class L {}\n' });
    assert.equal(r.ok, false, 'a store directly under the feature must fail');
    assert.match(r.out, /\[Placement\]/);
});

// ── Interaction/template ratchet for the consumer slice: native dialogs and $any() are CRITICAL.
test('consumer page: native confirm/alert/prompt is rejected', () => {
    const r = run({
        'features/consumers/pages/consumers.page.ts': PAGE("export class P { go(): void { globalThis.confirm('x'); } }"),
    });
    assert.equal(r.ok, false, 'native confirm must fail the structure gate');
    assert.match(r.out, /confirm\/alert\/prompt/);
});

test('consumer template: $any() is rejected', () => {
    const r = run({
        'features/consumers/pages/consumers.page.html': '<input (input)="set($any($event.target).value)">\n',
    });
    assert.equal(r.ok, false, 'template $any() must fail the structure gate');
    assert.match(r.out, /\$any\(/);
});

test('consumer page: typed handler and dialog markup pass', () => {
    const r = run({
        'features/consumers/pages/consumers.page.ts': PAGE("export class P { set(e: Event): void { void e; } }"),
        'features/consumers/pages/consumers.page.html': '<input (input)="set($event)">\n<dialog class="eso-sheet"></dialog>\n',
    });
    assert.equal(r.ok, true, `typed handler/dialog must pass\n${r.out}`);
});
