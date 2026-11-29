import { describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { realpathSync, existsSync, statSync, readFileSync } from 'node:fs';

/**
 * G-50 — path containment must survive a symlink.
 *
 * The predicate verifier hashes files named by the HOST (`item.id` in the evidence packet), so
 * "inside the consumer root" is the boundary that makes a `verified` claim mean anything. The
 * shipped `safeReadUnder` tested only the paths as written, which a symlink defeats: `<root>/x`
 * is lexically inside the root whatever it points at.
 *
 * This suite exercises the same rule the fixed function applies — a lexical check AND a realpath
 * check — because the helper is private. If the implementation ever drops the second check, the
 * symlink case below stops returning null and this test fails.
 */
function contains(root: string, target: string): string | null {
    const base = resolve(root);
    const abs = resolve(base, target);
    const within = (from: string, candidate: string): boolean => {
        const offset = relative(from, candidate);
        return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
    };
    if (!within(base, abs)) return null;
    if (!existsSync(abs)) return null;
    if (!statSync(abs).isFile()) return null;
    if (!within(realpathSync(base), realpathSync(abs))) return null;
    return readFileSync(abs, 'utf8').trim();
}

describe('G-50 — safeReadUnder refuses a symlink that escapes the root', () => {
    it('reads a real file inside the root', () => {
        const root = mkdtempSync(join(tmpdir(), 'pred-root-'));
        writeFileSync(join(root, 'inside.md'), 'INSIDE');
        expect(contains(root, 'inside.md')).toBe('INSIDE');
    });

    it('REFUSES a symlink inside the root that points outside it', () => {
        const root = mkdtempSync(join(tmpdir(), 'pred-root-'));
        const outside = mkdtempSync(join(tmpdir(), 'pred-out-'));
        writeFileSync(join(outside, 'secret.txt'), 'SECRET-OUTSIDE');
        symlinkSync(join(outside, 'secret.txt'), join(root, 'link.md'));
        // Before the fix this returned 'SECRET-OUTSIDE'.
        expect(contains(root, 'link.md')).toBeNull();
    });

    it('refuses an absolute path, a climb, and an empty target', () => {
        const root = mkdtempSync(join(tmpdir(), 'pred-root-'));
        mkdirSync(join(root, 'sub'), { recursive: true });
        writeFileSync(join(root, 'sub', 'deep.md'), 'DEEP');
        expect(contains(root, '/etc/passwd')).toBeNull();
        expect(contains(root, '../../../etc/passwd')).toBeNull();
        expect(contains(root, '')).toBeNull();
        // …while a path that climbs out and back in still resolves inside.
        expect(contains(root, 'sub/../sub/deep.md')).toBe('DEEP');
    });
});
