import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { KnowledgeMappingCheckService } from '../src/modules/knowledge/knowledge-mapping-check.service.js';
import { MemoryPlatformStore } from '../src/platform/registry/store.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture() {
    const store = new MemoryPlatformStore();
    const root = mkdtempSync(join(tmpdir(), 'eso-p8-'));
    roots.push(root);
    mkdirSync(join(root, 'docs'), { recursive: true });
    mkdirSync(join(root, '.harness'), { recursive: true });
    writeFileSync(join(root, 'docs', 'human.md'), '---\nrepresentation: human\n---\n# Human\nThis is the source body that must not be copied into an AI projection. It is long enough for the checker to compare normalized bodies reliably.');
    writeFileSync(join(root, 'docs', 'ai.md'), '---\nrepresentation: agent\nhuman_sot: docs/human.md\n---\n# AI\n# Human\nThis is the source body that must not be copied into an AI projection. It is long enough for the checker to compare normalized bodies reliably.');
    writeFileSync(join(root, 'docs', 'orphan.md'), '---\nrepresentation: agent\n---\n# Orphan\nNo human source.');
    writeFileSync(join(root, '.harness', 'knowledge-manifest.json'), JSON.stringify({ documents: [] }));
    await store.insertConsumer({
        id: 'p8-consumer', name: 'P8', root, sdlcRoot: 'sdlc', schemaName: 'c_p8', status: 'ready', version: 1,
        storageMode: 'schema', materializedHash: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    return new KnowledgeMappingCheckService(store);
}

describe('Phase 5 P8 mapping checker', () => {
    it('fails copied body and missing human_sot', async () => {
        const service = await fixture();
        const result = await service.check('p8-consumer');
        assert.equal(result.status, 'fail');
        assert.equal(result.findings.some((finding) => finding.code === 'COPIED_BODY'), true);
        assert.equal(result.findings.some((finding) => finding.code === 'MISSING_HUMAN_SOT'), true);
    });
});

describe('Phase 5 P8 — mandatory_kinds flows through the HTTP checker (AC-R1)', () => {
    const MANDATORY_HUMAN = '---\nrepresentation: human\ntype: bip\n---\n# BIP\nThe mandatory human document. It has no agent projection yet, so the checker must report it as an orphan rather than pass silently.';

    async function rootWith(files: Record<string, string>, manifest: object | null) {
        const store = new MemoryPlatformStore();
        const root = mkdtempSync(join(tmpdir(), 'eso-p8-kind-'));
        roots.push(root);
        for (const [relative, text] of Object.entries(files)) {
            mkdirSync(join(root, dirname(relative)), { recursive: true });
            writeFileSync(join(root, relative), text);
        }
        if (manifest) {
            mkdirSync(join(root, '.harness'), { recursive: true });
            writeFileSync(join(root, '.harness', 'knowledge-manifest.json'), JSON.stringify(manifest));
        }
        await store.insertConsumer({
            id: 'p8-kind', name: 'P8 kind', root, sdlcRoot: 'sdlc', schemaName: 'c_p8_kind', status: 'ready', version: 1,
            storageMode: 'schema', materializedHash: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        });
        return new KnowledgeMappingCheckService(store);
    }

    it('reports ORPHAN_HUMAN_DOC for a mandatory kind with no projection', async () => {
        const service = await rootWith(
            { 'docs/human.md': MANDATORY_HUMAN },
            { documents: [{ path: 'docs/human.md' }], mandatory_kinds: ['BIP'] },
        );
        const result = await service.check('p8-kind');

        assert.equal(result.status, 'fail');
        assert.deepEqual(result.findings.map((finding) => finding.code), ['ORPHAN_HUMAN_DOC']);
        assert.equal(result.findings[0].path, 'docs/human.md');
        // INV-3: the frozen report shape is unchanged by the new finding.
        assert.deepEqual(Object.keys(result.checked).sort(), ['agent', 'fresh', 'human', 'machine', 'stale', 'total', 'unindexed']);
        assert.deepEqual(Object.keys(result.findings[0]).sort(), ['code', 'detail', 'path', 'severity']);
    });

    it('a consumer without a manifest passes and does not throw', async () => {
        const service = await rootWith({ 'docs/human.md': MANDATORY_HUMAN }, null);
        const result = await service.check('p8-kind');

        assert.equal(result.status, 'pass');
        assert.deepEqual(result.findings, []);
        assert.equal(result.counts.errors, 0);
        // Without a manifest nothing is indexed, so the document is visible as unindexed — not as an orphan.
        assert.equal(result.checked.unindexed, 1);
        assert.equal(result.checked.stale, 0);
        // `manifestPresent` is the gate script's field, not part of the shared report (INV-3 frozen shape).
        assert.deepEqual(Object.keys(result).sort(), ['checked', 'consumerId', 'counts', 'findings', 'status']);
    });
});
