#!/usr/bin/env node
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
// The root is overridable so the rules can be tested against a fixture tree; the default stays the real app.
const APP_ROOT = process.env.ESO_UI_APP_ROOT
    ? resolve(process.env.ESO_UI_APP_ROOT)
    : resolve(__dirname, '../apps/control-plane/src/app');

const errors = [];

function scanDir(dir) {
    const entries = readdirSync(dir);
    for (const entry of entries) {
        const fullPath = join(dir, entry);
        const stat = statSync(fullPath);
        if (stat.isDirectory()) {
            scanDir(fullPath);
        } else if (stat.isFile() && (entry.endsWith('.ts') || entry.endsWith('.js') || entry.endsWith('.html'))) {
            validateFile(fullPath);
        }
    }
}

function validateFile(filePath) {
    const rel = relative(APP_ROOT, filePath).replace(/\\/g, '/');
    const content = readFileSync(filePath, 'utf-8');

    // Strip comments for code check
    const codeOnly = content.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '').replace(/<!--[\s\S]*?-->/g, '');

    // Forbidden interaction/Template escapes. Ratchet: enforce on the consumer slice now; legacy
    // pages outside it are migrated separately rather than silently grandfathered by this gate.
    const guarded = rel === 'features/consumers/pages/consumers.page.ts'
        || rel === 'features/consumers/pages/consumers.page.html'
        || rel === 'features/consumers/pages/consumer-detail.page.ts'
        || rel === 'features/consumers/pages/architecture.page.ts'
        || rel === 'features/consumers/pages/architecture.page.html'
        || rel === 'features/consumers/pages/learning.page.ts'
        || rel === 'features/consumers/pages/learning.page.html'
        || rel === 'features/consumers/pages/consumer-detail.page.html'
        || /^core\/consumers\//.test(rel)
        || rel === 'layout/shell/shell.component.html';
    if (guarded) {
        if (/\b(?:globalThis|window)\.(?:confirm|alert|prompt)\s*\(/.test(codeOnly)) {
            errors.push(`[Rule] ${rel} uses native confirm/alert/prompt — use a dialog component`);
        }
        if (/\$any\s*\(/.test(content)) {
            errors.push(`[Rule] ${rel} uses $any( — type the event handler instead`);
        }
    }
    if (filePath.endsWith('.html')) return;

    // Rule INV-UI-03: Never import packages/harness-*
    if (content.includes('packages/harness-')) {
        errors.push(`[INV-UI-03] ${rel} imports v1 packages/harness-*`);
    }

    // 1. Placement checks: *.page.ts only in features/<f>/pages/
    if (rel.endsWith('.page.ts')) {
        if (!rel.match(/^features\/[^/]+\/pages\/[^/]+\.page\.ts$/)) {
            errors.push(`[Placement] ${rel} must be inside features/<feature>/pages/`);
        }
        if (/HttpClient/.test(codeOnly)) {
            errors.push(`[Rule] ${rel} (page) must not call HttpClient directly`);
        }
    }

    // 2. *.component.ts in features/<f>/components/ (any depth), a page's own components/,
    //    shared/, or layout/. G-71: the old rule required exactly ONE level under components/, so the
    //    two shapes Angular apps actually use — `components/<sub>/` for a domain group and
    //    `pages/<page>/components/` for co-location — were both reported as violations (21 files).
    //    Widened, not abandoned: the component must still be inside a feature, shared/, or layout/, and
    //    the tests in test/check-structure.test.mjs now pin each accepted shape and each rejected one.
    if (rel.endsWith('.component.ts')) {
        const validPlacement =
            rel.match(/^features\/[^/]+\/components\/(?:[^/]+\/)*[^/]+\.component\.ts$/) ||
            rel.match(/^features\/[^/]+\/pages\/(?:[^/]+\/)*components\/(?:[^/]+\/)*[^/]+\.component\.ts$/) ||
            rel.startsWith('shared/') ||
            rel.startsWith('layout/');
        if (!validPlacement) {
            errors.push(`[Placement] ${rel} must be inside features/<feature>/components/ (any depth), features/<feature>/pages/<page>/components/, shared/, or layout/`);
        }
    }

    // 3. *.service.ts in features/<f>/data/ or features/<f>/services/ (any depth), or core/.
    //    G-71: `services/` was never accepted even though the tree already had one, so the rule
    //    described a layout nobody wrote. Both names are kept because both are in use.
    if (rel.endsWith('.service.ts')) {
        const validPlacement =
            rel.match(/^features\/[^/]+\/(?:data|services)\/(?:[^/]+\/)*[^/]+\.service\.ts$/) ||
            rel.startsWith('core/');
        if (!validPlacement) {
            errors.push(`[Placement] ${rel} must be inside features/<feature>/data/, features/<feature>/services/, or core/`);
        }
    }

    // 4. *.store.ts in features/<f>/state/ or shared/. G-71: `shared/` was accepted for COMPONENTS
    //    only, so the one place a cross-feature store legitimately lives — the app shell reads state a
    //    feature publishes, and `layout/` may not import `features/` — had no legal home at all.
    if (rel.endsWith('.store.ts')) {
        if (!rel.match(/^features\/[^/]+\/state\/[^/]+\.store\.ts$/) && !rel.startsWith('shared/')) {
            errors.push(`[Placement] ${rel} must be inside features/<feature>/state/ or shared/`);
        }
        if (content.includes('fetch(') || content.includes('HttpClient')) {
            errors.push(`[Rule] ${rel} (store) must not make HTTP requests directly`);
        }
    }

    // 5. *.model.ts in features/<f>/models/
    if (rel.endsWith('.model.ts')) {
        if (!rel.match(/^features\/[^/]+\/models\/[^/]+\.model\.ts$/)) {
            errors.push(`[Placement] ${rel} must be inside features/<feature>/models/`);
        }
        if (content.includes('api-client/types')) {
            errors.push(`[Rule] ${rel} (model) must not import API DTO directly`);
        }
    }

    // 6. *.routes.ts in feature root or app root
    if (rel.endsWith('.routes.ts')) {
        const validPlacement =
            rel.match(/^features\/[^/]+\/[^/]+\.routes\.ts$/) ||
            rel === 'routes.ts';
        if (!validPlacement) {
            errors.push(`[Placement] ${rel} must be at feature root or app root`);
        }
    }

    // 7. *.guard.ts and *.interceptor.ts only in core/
    if (rel.endsWith('.guard.ts') || rel.endsWith('.interceptor.ts')) {
        if (!rel.startsWith('core/')) {
            errors.push(`[Placement] ${rel} must be inside core/`);
        }
    }

    // 8. Cross-boundary import checks — resolved, not string-matched.
    // The defect this replaces: matching the literal text `features/<x>` missed every relative import, so
    // `consumers.page.ts` reached into another feature while the check stayed green.
    const zoneOf = (relPath) => {
        const m = relPath.match(/^features\/([^/]+)\//);
        if (m) return { zone: 'feature', name: m[1] };
        if (/^layout\//.test(relPath)) return { zone: 'layout' };
        if (/^shared\//.test(relPath)) return { zone: 'shared' };
        if (/^core\//.test(relPath)) return { zone: 'core' };
        return { zone: 'other' };
    };
    const self = zoneOf(rel);

    const specifiers = [...content.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of specifiers) {
        let targetRel = null;
        if (spec.startsWith('.')) {
            targetRel = relative(APP_ROOT, resolve(dirname(filePath), spec)).replace(/\\/g, '/');
        } else if (/^(features|layout|shared|core)\//.test(spec)) {
            targetRel = spec;
        }
        if (targetRel === null) continue;           // bare package specifier (§1.2 does not govern those)
        const target = zoneOf(targetRel);
        const where = `${rel} → ${targetRel}`;

        // B-cross: one feature must not import another, whatever the spelling.
        if (self.zone === 'feature' && target.zone === 'feature' && target.name !== self.name) {
            errors.push(`[Boundary] ${where}: a feature must not import another feature`);
        }
        // B-1: features ↛ layout.
        if (self.zone === 'feature' && target.zone === 'layout') {
            errors.push(`[Boundary] ${where}: features must not import layout/`);
        }
        // B-2: layout ↛ features.
        if (self.zone === 'layout' && target.zone === 'feature') {
            errors.push(`[Boundary] ${where}: layout/ must not import features/`);
        }
        // B-3: shared ↛ features, shared ↛ layout.
        if (self.zone === 'shared' && (target.zone === 'feature' || target.zone === 'layout')) {
            errors.push(`[Boundary] ${where}: shared/ must not import features/ or layout/`);
        }
        // core ↛ features.
        if (self.zone === 'core' && target.zone === 'feature') {
            errors.push(`[Boundary] ${where}: core/ must not import features/`);
        }
    }

    // B-4: the layout mode is published once; only the shell may read it.
    if (/\bLAYOUT_MODE\b/.test(content) && !/^layout\//.test(rel) && !/^core\/layout\//.test(rel)) {
        errors.push(`[Boundary] ${rel} reads LAYOUT_MODE — only layout/ and core/layout/ may`);
    }
}

try {
    scanDir(APP_ROOT);
    if (errors.length > 0) {
        console.error('❌ Structure Check Failed:');
        for (const err of errors) {
            console.error(' -', err);
        }
        process.exit(1);
    } else {
        console.log('✅ Structure check passed! All files adhere to angular-standard/SKILL.md.');
    }
} catch (err) {
    console.error('Error running structure check:', err);
    process.exit(1);
}
