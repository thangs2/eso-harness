/**
 * P7/P8 — the artifact-contract merge gate.
 *
 * Proves the gate is CI-usable: exit codes, findings, and a stable `--json` shape. The rulebook is
 * the same module the control-plane service imports (`eso/knowledge/src/artifact-contract.mjs`), so
 * these fixtures test one implementation, not a copy.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mandatoryKinds } from '../eso/knowledge/src/artifact-contract.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const GATE = join(REPO, 'scripts', 'check-artifact-contract.mjs');
const SHARED = join(REPO, 'eso', 'knowledge', 'src', 'artifact-contract.mjs');
const SERVICE = join(REPO, 'eso', 'control-plane', 'src', 'modules', 'knowledge', 'knowledge-mapping-check.service.ts');

const HUMAN_BODY = 'The human document is the source of truth for this topic. An agent projection may index it, cite it and point at it, but it must never repeat the body, because a copy becomes a second source that silently drifts away from the original.';
const HUMAN_DOC = `---\nrepresentation: human\n---\n${HUMAN_BODY}\n`;

const roots = [];
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha = (text) => createHash('sha256').update(text).digest('hex');

/** Build a consumer root. `manifest` = 'auto' (hash every file) or an explicit documents array or null. */
function fixture(files, manifest = 'auto') {
    const root = mkdtempSync(join(tmpdir(), 'artifact-gate-'));
    roots.push(root);
    for (const [relative, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, relative)), { recursive: true });
        writeFileSync(join(root, relative), text);
    }
    if (manifest !== null) {
        const documents = manifest === 'auto'
            ? Object.keys(files).map((relative) => ({ path: relative, content_hash: sha(readFileSync(join(root, relative), 'utf8')) }))
            : manifest;
        mkdirSync(join(root, '.harness'), { recursive: true });
        writeFileSync(join(root, '.harness', 'knowledge-manifest.json'), JSON.stringify({ documents }));
    }
    return root;
}

/** Rewrite the fixture's manifest with a `mandatory_kinds` value, leaving its `documents` rows intact. */
function writeManifest(root, value) {
    const file = join(root, '.harness', 'knowledge-manifest.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    manifest.mandatory_kinds = value;
    writeFileSync(file, JSON.stringify(manifest));
}

function run(root, args = []) {
    const proc = spawnSync(process.execPath, [GATE, ...(root ? ['--root', root] : []), ...args], { encoding: 'utf8' });
    return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, json: args.includes('--json') ? JSON.parse(proc.stdout) : null };
}

test('copied body ⇒ exit 1 with COPIED_BODY + DOC_CONTRACT_VIOLATION', () => {
    const root = fixture({
        'docs/human.md': HUMAN_DOC,
        'docs/ai.md': `---\nrepresentation: agent\nhuman_sot: docs/human.md\n---\n# AI index\n\n${HUMAN_BODY}\n`,
    });

    const result = run(root);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /COPIED_BODY/);
    assert.match(result.stdout, /DOC_CONTRACT_VIOLATION/);
    assert.match(result.stdout, /FAIL — 2 error\(s\), 0 warning\(s\)/);

    const json = run(root, ['--json']);
    assert.equal(json.status, 1);
    assert.equal(json.json.status, 'fail');
    assert.deepEqual(json.json.findings.map((finding) => finding.code), ['DOC_CONTRACT_VIOLATION', 'COPIED_BODY']);
    assert.equal(json.json.findings.every((finding) => finding.path === 'docs/ai.md' && finding.severity === 'error'), true);
    assert.deepEqual(Object.keys(json.json.findings[0]).sort(), ['code', 'detail', 'path', 'severity']);
});

test('clean human/agent pair ⇒ exit 0 and no findings', () => {
    const root = fixture({
        'docs/human.md': HUMAN_DOC,
        'docs/ai.md': '---\nrepresentation: agent\nhuman_sot: docs/human.md\n---\n# AI index\n\nSee [the human source](human.md); this projection only points at it.\n',
    });

    const result = run(root, ['--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.status, 'pass');
    assert.deepEqual(result.json.findings, []);
    assert.deepEqual(result.json.counts, { errors: 0, warnings: 0 });
    assert.deepEqual(result.json.checked, { total: 2, human: 1, agent: 1, machine: 0, fresh: 2, stale: 0, unindexed: 0 });
});

test('agent projection without human_sot ⇒ MISSING_HUMAN_SOT, exit 1', () => {
    const root = fixture({
        'docs/orphan.md': '---\nrepresentation: agent\n---\n# Orphan\n\nNo human source is declared.\n',
    });

    const result = run(root, ['--json']);
    assert.equal(result.status, 1);
    assert.equal(result.json.status, 'fail');
    assert.deepEqual(result.json.findings.map((finding) => finding.code), ['MISSING_HUMAN_SOT']);
    assert.equal(result.json.findings[0].detail, 'agent projection has no human_sot pointer');
});

test('stale indexed hash ⇒ warning only, exit 0', () => {
    const root = fixture({
        'docs/human.md': HUMAN_DOC,
        'docs/ai.md': '---\nrepresentation: agent\nhuman_sot: docs/human.md\n---\n# AI index\n\nSee [the human source](human.md).\n',
    }, [
        { path: 'docs/human.md', content_hash: 'f'.repeat(64) },
        { path: 'docs/ai.md', content_hash: 'e'.repeat(64) },
    ]);

    const result = run(root, ['--json']);
    assert.equal(result.status, 0);
    assert.equal(result.json.status, 'warn');
    // Only projections are compared with their human source; a stale human doc is visible in `checked.stale`.
    assert.deepEqual(result.json.findings.map((finding) => finding.code), ['STALE_PROJECTION']);
    assert.deepEqual(result.json.counts, { errors: 0, warnings: 1 });
    assert.equal(result.json.checked.stale, 2);
});

test('missing manifest ⇒ manifestPresent false, no false finding, exit 0', () => {
    const root = fixture({ 'docs/human.md': HUMAN_DOC }, null);

    const result = run(root, ['--json']);
    assert.equal(result.status, 0);
    assert.equal(result.json.status, 'pass');
    assert.equal(result.json.manifestPresent, false);
    assert.deepEqual(result.json.findings, []);
    assert.equal(result.json.checked.unindexed, 1);

    const text = run(root);
    assert.match(text.stdout, /knowledge-manifest\.json missing or unreadable/);
});

test('--json shape is stable for CI', () => {
    const root = fixture({ 'docs/human.md': HUMAN_DOC });
    const result = run(root, ['--json']);

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(Object.keys(result.json).sort(), ['checked', 'consumerId', 'counts', 'findings', 'gate', 'manifestPresent', 'root', 'status', 'version']);
    assert.equal(result.json.gate, 'artifact-contract');
    assert.equal(result.json.version, 1);
    assert.equal(result.json.manifestPresent, true);
    assert.equal(result.json.consumerId, root.split('/').pop());
    assert.deepEqual(Object.keys(result.json.checked).sort(), ['agent', 'fresh', 'human', 'machine', 'stale', 'total', 'unindexed']);
    assert.deepEqual(Object.keys(result.json.counts).sort(), ['errors', 'warnings']);
});

test('one rulebook: service and gate both import the shared module', () => {
    const shared = readFileSync(SHARED, 'utf8');
    const service = readFileSync(SERVICE, 'utf8');
    const gate = readFileSync(GATE, 'utf8');

    assert.match(shared, /export const COPY_MIN_CHARS = 120;/);
    assert.match(service, /knowledge\/src\/artifact-contract\.mjs/);
    assert.match(gate, /knowledge\/src\/artifact-contract\.mjs/);
    assert.doesNotMatch(service, /COPY_MIN_CHARS/, 'threshold must live only in the shared module');
    assert.doesNotMatch(service, /DOC_CONTRACT_VIOLATION/, 'finding codes must live only in the shared module');
});

test('bad input ⇒ exit 2', () => {
    const missingRoot = run(null);
    assert.equal(missingRoot.status, 2);
    assert.match(missingRoot.stderr, /--root is required/);

    const unknown = run(fixture({}), ['--nope']);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown argument/);
});

/* ── P8-ORPHAN-1 (`ORPHAN_HUMAN_DOC`) — opt-in via manifest `mandatory_kinds` ────────────────── */

const TYPED_HUMAN = (type) => `---\nrepresentation: human\ntype: ${type}\n---\n${HUMAN_BODY}\n`;
const PROJECTION = '---\nrepresentation: agent\nhuman_sot: docs/human.md\n---\n# AI index\n\nSee [the human source](human.md); this projection only points at it.\n';

/** The `checked` key set is frozen by INV-3; assert it on every orphan case. */
function assertCheckedShape(json) {
    assert.deepEqual(Object.keys(json.checked).sort(), ['agent', 'fresh', 'human', 'machine', 'stale', 'total', 'unindexed']);
    for (const finding of json.findings) {
        assert.deepEqual(Object.keys(finding).sort(), ['code', 'detail', 'path', 'severity']);
    }
}

test('AC-1 positive: mandatory kind with no projection ⇒ exit 1, exactly one ORPHAN_HUMAN_DOC', () => {
    const root = fixture({ 'docs/human.md': TYPED_HUMAN('bip') }, [{ path: 'docs/human.md' }]);
    writeManifest(root, ['bip']);

    const result = run(root);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /ORPHAN_HUMAN_DOC/);
    assert.match(result.stdout, /FAIL — 1 error\(s\), 0 warning\(s\)/);

    const json = run(root, ['--json']);
    assert.equal(json.status, 1);
    assert.equal(json.json.status, 'fail');
    assert.deepEqual(json.json.findings.map((finding) => finding.code), ['ORPHAN_HUMAN_DOC']);
    assert.equal(json.json.findings[0].severity, 'error');
    assert.equal(json.json.findings[0].path, 'docs/human.md');
    assert.match(json.json.findings[0].detail, /mandatory kind 'bip'/);
    assertCheckedShape(json.json);
});

test('AC-1 negative: same fixture but projected ⇒ exit 0 and no findings', () => {
    const root = fixture({ 'docs/human.md': TYPED_HUMAN('bip'), 'docs/ai.md': PROJECTION }, [
        { path: 'docs/human.md' },
        { path: 'docs/ai.md' },
    ]);
    writeManifest(root, ['bip']);

    const result = run(root, ['--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.status, 'pass');
    assert.deepEqual(result.json.findings, []);
    assertCheckedShape(result.json);
});

test('AC-1 negative: same fixture but a non-mandatory kind ⇒ exit 0', () => {
    const root = fixture({ 'docs/human.md': TYPED_HUMAN('adr') }, [{ path: 'docs/human.md' }]);
    writeManifest(root, ['bip']);

    const result = run(root, ['--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.status, 'pass');
    assert.deepEqual(result.json.findings, []);
    assertCheckedShape(result.json);
});

test('AC-1 negative: no mandatory_kinds key ⇒ exit 0 (opt-in guarantee)', () => {
    const root = fixture({ 'docs/human.md': TYPED_HUMAN('bip') });

    const result = run(root, ['--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.status, 'pass');
    assert.deepEqual(result.json.findings, []);
    assertCheckedShape(result.json);
});

test("malformed mandatory_kinds ⇒ per-case measured behaviour, never a throw", () => {
    const cases = [
        { value: 'bip', kinds: [], exit: 0, codes: [] },
        { value: 42, kinds: [], exit: 0, codes: [] },
        { value: [null, {}], kinds: [], exit: 0, codes: [] },
        { value: ['bip', 42], kinds: ['bip'], exit: 1, codes: ['ORPHAN_HUMAN_DOC'] },
    ];
    for (const { value, kinds, exit, codes } of cases) {
        const label = JSON.stringify(value);
        const root = fixture({ 'docs/human.md': TYPED_HUMAN('bip') }, [{ path: 'docs/human.md' }]);
        writeManifest(root, value);

        const result = run(root, ['--json']);
        assert.equal(result.status, exit, label);
        assert.deepEqual(result.json.findings.map((finding) => finding.code), codes, label);
        assertCheckedShape(result.json);
        assert.doesNotMatch(result.stderr, /TypeError|at .*\.mjs:/, label);
    }
});

test('AC-3: root without manifest ⇒ manifestPresent false, stale 0, no orphan', () => {
    const root = fixture({ 'docs/human.md': TYPED_HUMAN('bip') }, null);

    const result = run(root, ['--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.manifestPresent, false);
    assert.equal(result.json.checked.stale, 0);
    assert.deepEqual(result.json.findings, []);
    assertCheckedShape(result.json);
});

test('AC-3: manifest ["BIP"] and frontmatter type bip ⇒ orphan fires (case-insensitive)', () => {
    const root = fixture({ 'docs/human.md': TYPED_HUMAN('bip') }, [{ path: 'docs/human.md' }]);
    writeManifest(root, ['BIP']);

    const result = run(root, ['--json']);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.json.status, 'fail');
    assert.deepEqual(result.json.findings.map((finding) => finding.code), ['ORPHAN_HUMAN_DOC']);
    assert.equal(result.json.findings[0].path, 'docs/human.md');
    assertCheckedShape(result.json);
});

test('AC-3: dangling human_sot ⇒ UNRESOLVED_HUMAN_SOT and ORPHAN_HUMAN_DOC together', () => {
    const root = fixture({
        'docs/human.md': TYPED_HUMAN('bip'),
        'docs/ai.md': '---\nrepresentation: agent\nhuman_sot: docs/missing.md\n---\n# AI index\n\nPoints at a document that does not exist.\n',
    }, [{ path: 'docs/human.md' }, { path: 'docs/ai.md' }]);
    writeManifest(root, ['bip']);

    const result = run(root, ['--json']);
    assert.equal(result.status, 1, result.stderr);
    // An unresolvable projection must NOT count as a projection of the human doc.
    assert.deepEqual(result.json.findings.map((finding) => finding.code).sort(), ['ORPHAN_HUMAN_DOC', 'UNRESOLVED_HUMAN_SOT']);
    assertCheckedShape(result.json);
});

test('AC-2: manifest present and content_hash differs ⇒ stale by hash, STALE_PROJECTION warning, exit 0', () => {
    const root = fixture({
        'docs/human.md': HUMAN_DOC,
        'docs/ai.md': '---\nrepresentation: agent\nhuman_sot: docs/human.md\n---\n# AI index\n\nSee [the human source](human.md); this projection only points at it.\n',
    }, [
        { path: 'docs/human.md', content_hash: 'f'.repeat(64) },
        { path: 'docs/ai.md', content_hash: 'e'.repeat(64) },
    ]);

    const result = run(root, ['--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.manifestPresent, true);
    assert.equal(result.json.status, 'warn');
    assert.equal(result.json.checked.stale, 2);
    assert.equal(result.json.checked.fresh, 0);
    assert.deepEqual(result.json.findings.map((finding) => finding.code), ['STALE_PROJECTION']);
    assert.deepEqual(result.json.counts, { errors: 0, warnings: 1 });
    assertCheckedShape(result.json);
});

test('P8-ORPHAN-1 fallback: no frontmatter kind + manifest row type ⇒ row arms the switch, ORPHAN_HUMAN_DOC fires', () => {
    // The manifest row's `type` is the fallback source for a document whose frontmatter declares no kind.
    const root = fixture({ 'docs/human.md': HUMAN_DOC }, [{ path: 'docs/human.md', content_hash: sha(HUMAN_DOC), type: 'bip' }]);
    writeManifest(root, ['bip']);

    const result = run(root, ['--json']);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.json.status, 'fail');
    assert.deepEqual(result.json.findings.map((finding) => finding.code), ['ORPHAN_HUMAN_DOC']);
    assert.equal(result.json.findings[0].path, 'docs/human.md');
    assert.match(result.json.findings[0].detail, /mandatory kind 'bip'/);
    assertCheckedShape(result.json);
});

test('M-4: human doc with no declared kind ⇒ exempt even when mandatory_kinds is armed, exit 0', () => {
    const root = fixture({ 'docs/human.md': HUMAN_DOC }, [{ path: 'docs/human.md', content_hash: sha(HUMAN_DOC) }]);
    writeManifest(root, ['bip']);

    const result = run(root, ['--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.status, 'pass');
    assert.equal(result.json.manifestPresent, true);
    assert.deepEqual(result.json.findings, []);
    assert.deepEqual(result.json.counts, { errors: 0, warnings: 0 });
    assertCheckedShape(result.json);
});

test('chained pointers: A → agent B → human h ⇒ h is projected by B, A alone is HUMAN_SOT_NOT_HUMAN', () => {
    const root = fixture({
        'docs/h.md': TYPED_HUMAN('bip'),
        'docs/a.md': '---\nrepresentation: agent\nhuman_sot: docs/b.md\n---\n# Index A\n\nPoints at another agent index.\n',
        'docs/b.md': '---\nrepresentation: agent\nhuman_sot: docs/h.md\n---\n# Index B\n\nPoints at the human source.\n',
    });
    writeManifest(root, ['bip']);

    const result = run(root, ['--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.status, 'warn');
    assert.deepEqual(result.json.findings.map((finding) => [finding.code, finding.path]), [['HUMAN_SOT_NOT_HUMAN', 'docs/a.md']]);
    assert.equal(result.json.findings.some((finding) => finding.code === 'ORPHAN_HUMAN_DOC'), false);
    assertCheckedShape(result.json);
});

test('mandatoryKinds normaliser: non-arrays are inert, non-strings inside an array are dropped', () => {
    assert.deepEqual(mandatoryKinds({ mandatory_kinds: 'bip' }), []);
    assert.deepEqual(mandatoryKinds({ mandatory_kinds: 42 }), []);
    assert.deepEqual(mandatoryKinds({ mandatory_kinds: [null, {}] }), []);
    assert.deepEqual(mandatoryKinds({ mandatory_kinds: [' BIP ', 'bip', 42] }), ['bip']);
    // Empty and whitespace-only entries are dropped here, which is why the orphan pass can rely on
    // `kind` being non-empty before comparing: `mandatory_kinds` can never contain ''.
    assert.deepEqual(mandatoryKinds({ mandatory_kinds: ['', '   '] }), []);
});

// QC-1 defect regression: the pointer spellings that `22` §2.4 declares canonical must resolve.
// The indexer normalises with `replace(/^\.\//, '').split('#')[0]`; before this fix a correctly
// referenced document was reported as BOTH dangling and orphaned — a false red on valid input.
for (const pointer of ['./docs/bip.md', 'docs/bip.md#overview', 'docs/bip.md#overview#extra']) {
    test(`P8-ORPHAN-1 pointer: human_sot "${pointer}" resolves ⇒ projection counts, no orphan`, () => {
        const root = fixture({
            'docs/bip.md': '---\ntype: bip\n---\n# Human bip\n\nThe human source body, long enough to be indexed.\n',
            'docs/ai.md': `---\nrepresentation: agent\nhuman_sot: ${pointer}\n---\n# Projection\n\nA distinct projection body that does not copy the source.\n`,
        });
        writeManifest(root, ['bip']);

        const result = run(root, ['--json']);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(result.json.findings, []);
        assert.equal(result.json.counts.errors, 0);
    });
}

// The fix must stay additive: spellings the indexer does NOT normalise keep failing.
for (const pointer of ['../docs/bip.md', '/docs/bip.md', 'DOCS/bip.md']) {
    test(`P8-ORPHAN-1 pointer: human_sot "${pointer}" does not resolve ⇒ dangling + orphan`, () => {
        const root = fixture({
            'docs/bip.md': '---\ntype: bip\n---\n# Human bip\n\nThe human source body, long enough to be indexed.\n',
            'docs/ai.md': `---\nrepresentation: agent\nhuman_sot: ${pointer}\n---\n# Projection\n\nA distinct projection body that does not copy the source.\n`,
        });
        writeManifest(root, ['bip']);

        const result = run(root, ['--json']);
        assert.equal(result.status, 1, result.stderr);
        assert.deepEqual(result.json.findings.map((finding) => finding.code), ['UNRESOLVED_HUMAN_SOT', 'ORPHAN_HUMAN_DOC']);
    });
}
