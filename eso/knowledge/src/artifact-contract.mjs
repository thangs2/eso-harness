/**
 * P7/P8 — artifact contract rules, in ONE place.
 *
 * One source, two projections: the human document is the source of truth; an agent document is an
 * index plus a `human_sot` pointer, never a copy of the body. This module owns the scan, the
 * classification, the copy threshold and the findings, so these rules cannot drift:
 *
 *   - `eso/control-plane` KnowledgeMappingService / KnowledgeMappingCheckService (HTTP route)
 *   - `scripts/check-artifact-contract.mjs` (CI merge gate — plain Node ESM, no TS build)
 *
 * Plain ESM on purpose: the gate must run without a TypeScript build. It lives in the pure-ESM
 * knowledge package (not in `control-plane/src`) because that package is the shared rules home the
 * control-plane already imports from (`eso/core`, `eso/learn`, `eso/iam`, `eso/graph` do the same).
 *
 * Rulebook:
 *   - representation `agent` (or any `human_sot`) must point at a resolvable human document
 *     → `MISSING_HUMAN_SOT`, `UNRESOLVED_HUMAN_SOT`, `HUMAN_SOT_NOT_HUMAN`
 *   - an agent body that contains its human body (normalized, >= COPY_MIN_CHARS) is a copy
 *     → `DOC_CONTRACT_VIOLATION` + `COPIED_BODY`
 *   - indexed hash differs from the current file → `STALE_PROJECTION`
 *   - a mandatory human kind with no agent projection pointing at it → `ORPHAN_HUMAN_DOC`
 *     — OPT-IN: only manifests that declare a non-empty `mandatory_kinds` are checked
 *
 * A missing manifest is reported as `manifestPresent: false`, not as a finding: the service has
 * always treated it as "nothing indexed", and the CI gate prints the same fact without changing the
 * verdict (findings stay identical between the two callers).
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** Normalized chars a body must reach before an overlap counts as plagiarism. */
export const COPY_MIN_CHARS = 120;

export const SKIP_DIRS = new Set([
    '.git', 'node_modules', 'dist', '.harness', '.cursor', '.agents', '.claude', 'coverage',
]);

export const FINDING_CODES = Object.freeze({
    MISSING_HUMAN_SOT: 'MISSING_HUMAN_SOT',
    UNRESOLVED_HUMAN_SOT: 'UNRESOLVED_HUMAN_SOT',
    HUMAN_SOT_NOT_HUMAN: 'HUMAN_SOT_NOT_HUMAN',
    DOC_CONTRACT_VIOLATION: 'DOC_CONTRACT_VIOLATION',
    COPIED_BODY: 'COPIED_BODY',
    STALE_PROJECTION: 'STALE_PROJECTION',
    ORPHAN_HUMAN_DOC: 'ORPHAN_HUMAN_DOC',
});

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/** Minimal YAML-ish frontmatter reader: `key: value` lines, quotes stripped. */
export function parseFrontmatter(text) {
    const match = FRONTMATTER.exec(text);
    if (!match) return {};
    const header = {};
    for (const line of match[1].split(/\r?\n/)) {
        const index = line.indexOf(':');
        if (index <= 0) continue;
        header[line.slice(0, index).trim()] = line.slice(index + 1).trim().replace(/^['"]|['"]$/g, '');
    }
    return header;
}

export function withoutFrontmatter(text) {
    return text.replace(FRONTMATTER, '');
}

/** Body used for copy comparison: no frontmatter, whitespace collapsed. */
export function normalizeBody(text) {
    return withoutFrontmatter(text).replace(/\s+/g, ' ').trim();
}

export function contentHash(text) {
    return createHash('sha256').update(text).digest('hex');
}

/** `human_sot` wins over an explicit `representation`; `machine` stays machine. */
export function classifyRepresentation(header) {
    if (header.representation === 'agent' || header.human_sot) return 'agent';
    if (header.representation === 'machine') return 'machine';
    return 'human';
}

/**
 * Read `.harness/knowledge-manifest.json`.
 * @returns {{ manifest: { documents?: Array<{ path?: string, content_hash?: string }> }, present: boolean }}
 */
export function readManifest(root) {
    try {
        const parsed = JSON.parse(readFileSync(join(root, '.harness', 'knowledge-manifest.json'), 'utf8'));
        return { manifest: parsed && typeof parsed === 'object' ? parsed : {}, present: true };
    } catch {
        return { manifest: {}, present: false };
    }
}

/**
 * `mandatory_kinds` from the manifest: the opt-in switch for `ORPHAN_HUMAN_DOC`.
 * Absent / empty / malformed ⇒ `[]` ⇒ no orphan findings at all.
 * @returns {string[]} lowercased, trimmed, non-empty, de-duplicated kinds
 */
export function mandatoryKinds(manifest) {
    const declared = manifest?.mandatory_kinds;
    if (!Array.isArray(declared)) return [];
    const kinds = [];
    for (const entry of declared) {
        if (typeof entry !== 'string') continue;
        const kind = entry.trim().toLowerCase();
        if (kind && !kinds.includes(kind)) kinds.push(kind);
    }
    return kinds;
}

/**
 * A document's declared kind, raw (un-normalised).
 *
 * Source precedence is part of the approved contract (`P8-ORPHAN-1`, §3.1 of
 * `22.knowledge-manifest-and-index.md`): the frontmatter `type` (or its `kind` alias) is authored and
 * wins; the manifest row's `type` is the fallback for documents whose frontmatter declares no kind.
 *
 * The fallback is ADVISORY ONLY and is currently unreachable, honestly stated: the indexer writes
 * `(header.type || 'doc')`, so a frontmatter-typeless document's row type is the literal string
 * `'doc'`, which can never be a user-declared mandatory kind. It is kept for forward compatibility
 * (a future indexer that records `kind`) and so a hand-authored manifest is not silently ignored.
 *
 * Known split, deliberately tolerated: the indexer reads `header.type` only, while this function also
 * honours the `kind` alias. A document declaring `kind: brd` is therefore seen as `brd` here but
 * recorded as `doc` in its row. Deleting either side is tracked as `G-6` in `qc/GAPS.md`.
 */
function documentType(rowType, header) {
    return header.type || header.kind || (typeof rowType === 'string' && rowType.trim() ? rowType : null);
}

function walk(dir, out) {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        const absolute = join(dir, entry.name);
        if (entry.isDirectory()) walk(absolute, out);
        else if (entry.isFile() && entry.name.endsWith('.md')) out.push(absolute);
    }
}

export function summarize(docs) {
    return {
        total: docs.length,
        human: docs.filter((doc) => doc.representation === 'human').length,
        agent: docs.filter((doc) => doc.representation === 'agent').length,
        machine: docs.filter((doc) => doc.representation === 'machine').length,
        fresh: docs.filter((doc) => doc.freshness === 'fresh').length,
        stale: docs.filter((doc) => doc.freshness === 'stale').length,
        unindexed: docs.filter((doc) => doc.freshness === 'unindexed').length,
    };
}

/**
 * Scan every markdown document under `root` and classify it against the manifest.
 * Documents are sorted by path so the gate's JSON output is stable across filesystems.
 *
 * @param {string} root
 * @param {{ documents?: any[] }} [manifest] defaults to the consumer's manifest
 * @returns {{ docs: Array<{ path: string, status: string, representation: string, humanSot: string | null, sourceOfTruth: string | null, type: string | null, currentHash: string, indexedHash: string | null, freshness: string }>, summary: object, manifestPresent: boolean }}
 *   `type` is the document's kind (frontmatter `type`/`kind`, else the manifest row's `type`) — never written into `findings[]`.
 */
export function collectDocuments(root, manifest) {
    const loaded = manifest === undefined ? readManifest(root) : { manifest, present: true };
    const indexed = new Map();
    const manifestRows = new Map();
    for (const doc of Array.isArray(loaded.manifest.documents) ? loaded.manifest.documents : []) {
        if (doc?.path && doc?.content_hash) indexed.set(String(doc.path), String(doc.content_hash));
        // Retained for the returned doc (`type`), independent of `content_hash`: a row without a hash
        // still describes the document's declared kind.
        if (doc?.path && !manifestRows.has(String(doc.path))) manifestRows.set(String(doc.path), doc);
    }

    const absolutePaths = [];
    walk(root, absolutePaths);
    const docs = absolutePaths.map((absolute) => {
        const path = relative(root, absolute).split(sep).join('/');
        const text = readFileSync(absolute, 'utf8');
        const header = parseFrontmatter(text);
        const representation = classifyRepresentation(header);
        const currentHash = contentHash(text);
        const indexedHash = indexed.get(path) ?? null;
        const freshness = !indexedHash ? 'unindexed' : indexedHash === currentHash ? 'fresh' : 'stale';
        const freshnessStatus = freshness === 'fresh' ? 'current' : freshness === 'stale' ? 'stale' : 'unknown';
        const row = manifestRows.get(path);
        return {
            path,
            status: freshnessStatus,
            representation,
            humanSot: header.human_sot || null,
            sourceOfTruth: header.source_of_truth || null,
            type: documentType(row?.type, header),
            currentHash,
            indexedHash,
            freshness,
        };
    });
    docs.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));

    return { docs, summary: summarize(docs), manifestPresent: loaded.present };
}

/** Cached, normalized body reader for one consumer root. Unreadable files yield `''`. */
export function createBodyReader(root) {
    const cache = new Map();
    return (path) => {
        if (!cache.has(path)) {
            try { cache.set(path, normalizeBody(readFileSync(join(root, path), 'utf8'))); }
            catch { cache.set(path, ''); }
        }
        return cache.get(path) ?? '';
    };
}

/**
 * Resolve a `human_sot` pointer to a repo-relative document path — the legacy path spelling only.
 *
 * Must stay byte-identical in behaviour to the indexer's `pointer()` normalisation
 * (`knowledge-index.service.ts`, `value.replace(/^\.\//, '').split('#')[0]`), because `22` §2.4 declares
 * `relative/path.md` and `relative/path.md#section` canonical. Without this, a document that IS correctly
 * referenced via `./docs/x.md` or `docs/x.md#overview` was reported as both dangling and orphaned — a
 * false red on valid input. `doc:<id>` pointers stay unresolved here by design: this rulebook only has
 * paths, so an id pointer is reported as unresolved rather than guessed.
 *
 * Every other spelling (`../`, absolute, backslash, case difference, surrounding whitespace) is intentionally
 * NOT normalised — the indexer does not trim either — so it keeps failing exactly as it did before. The fix is
 * additive and cannot mask a genuinely bad pointer.
 */
function resolveHumanSotPath(pointer) {
    if (typeof pointer !== 'string' || !pointer) return null;
    return pointer.replace(/^\.\//, '').split('#')[0];
}

/**
 * Apply the rulebook to already-collected documents.
 * @param {object} input
 * @param {Array<any>} input.docs
 * @param {(path: string) => string} input.bodyOf
 * @param {string[]} [input.mandatoryKinds] manifest `mandatory_kinds`; empty ⇒ no `ORPHAN_HUMAN_DOC`
 * @returns {{ status: 'pass' | 'warn' | 'fail', findings: Array<{ code: string, severity: 'error' | 'warning', path: string, detail: string }>, counts: { errors: number, warnings: number } }}
 */
export function evaluateArtifactContract({ docs, bodyOf, mandatoryKinds: kinds = [] }) {
    const byPath = new Map(docs.map((doc) => [doc.path, doc]));
    const findings = [];

    for (const doc of docs) {
        if (doc.representation === 'agent' && !doc.humanSot) {
            findings.push({ code: FINDING_CODES.MISSING_HUMAN_SOT, severity: 'error', path: doc.path, detail: 'agent projection has no human_sot pointer' });
            continue;
        }
        if (!doc.humanSot) continue;
        const human = byPath.get(resolveHumanSotPath(doc.humanSot));
        if (!human) {
            findings.push({ code: FINDING_CODES.UNRESOLVED_HUMAN_SOT, severity: 'error', path: doc.path, detail: `human_sot does not resolve: ${doc.humanSot}` });
            continue;
        }
        if (human.representation !== 'human') {
            findings.push({ code: FINDING_CODES.HUMAN_SOT_NOT_HUMAN, severity: 'warning', path: doc.path, detail: `human_sot target is ${human.representation}` });
        }
        const aiBody = bodyOf(doc.path);
        const humanBody = bodyOf(human.path);
        if (humanBody.length >= COPY_MIN_CHARS && aiBody.includes(humanBody)) {
            findings.push({ code: FINDING_CODES.DOC_CONTRACT_VIOLATION, severity: 'error', path: doc.path, detail: `body duplicates ${human.path} (copied_body)` });
            findings.push({ code: FINDING_CODES.COPIED_BODY, severity: 'error', path: doc.path, detail: `body duplicates ${human.path}` });
        }
        if (doc.freshness === 'stale') {
            findings.push({ code: FINDING_CODES.STALE_PROJECTION, severity: 'warning', path: doc.path, detail: 'indexed hash differs from current file' });
        }
    }

    // P8-ORPHAN-1 — the reverse direction: a mandatory human kind must have an agent projection.
    // Opt-in: an absent/empty `mandatory_kinds` emits nothing, so existing consumers are unaffected.
    if (kinds.length > 0) {
        const projected = new Set();
        for (const doc of docs) {
            const target = resolveHumanSotPath(doc.humanSot);
            if (doc.representation === 'agent' && target && byPath.has(target)) projected.add(target);
        }
        for (const doc of docs) {
            if (doc.representation !== 'human' || projected.has(doc.path)) continue;
            const kind = typeof doc.type === 'string' ? doc.type.trim().toLowerCase() : '';
            if (!kind || !kinds.includes(kind)) continue;
            findings.push({
                code: FINDING_CODES.ORPHAN_HUMAN_DOC,
                severity: 'error',
                path: doc.path,
                detail: `mandatory kind '${kind}' has no agent projection (human_sot) pointing at this document`,
            });
        }
    }

    const errors = findings.filter((finding) => finding.severity === 'error').length;
    return {
        status: errors > 0 ? 'fail' : findings.length > 0 ? 'warn' : 'pass',
        findings,
        counts: { errors, warnings: findings.length - errors },
    };
}

/**
 * The report shape shared by the HTTP checker and the CI gate.
 * @returns {{ consumerId: string, status: 'pass' | 'warn' | 'fail', checked: object, findings: any[], counts: { errors: number, warnings: number } }}
 */
export function buildContractReport({ consumerId, docs, summary, bodyOf, mandatoryKinds: kinds = [] }) {
    const evaluation = evaluateArtifactContract({ docs, bodyOf, mandatoryKinds: kinds });
    return {
        consumerId,
        status: evaluation.status,
        checked: summary ?? summarize(docs),
        findings: evaluation.findings,
        counts: evaluation.counts,
    };
}
