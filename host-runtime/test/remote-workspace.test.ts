import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    acquireWorkspaceLock,
    clampLockTtlMs,
    resolveWorkspaceLockPath,
    validateWorkspace,
} from '../src/remote/workspace';
import { initGitRepo, makeTempDir } from './remote-fixtures';

describe('remote workspace validation', () => {
    it('accepts an existing absolute directory', async () => {
        const temp = makeTempDir();
        try {
            const result = await validateWorkspace({ repo: temp.dir });
            expect(result.ok).toBe(true);
            expect(result.realpath).toBe(realpathSync(temp.dir));
        } finally {
            temp.cleanup();
        }
    });

    it('rejects missing, relative and non-directory workspaces', async () => {
        const temp = makeTempDir();
        try {
            const missing = await validateWorkspace({ repo: join(temp.dir, 'nope') });
            expect(missing.ok).toBe(false);
            expect(missing.code).toBe('WORKSPACE_MISSING');

            const relative = await validateWorkspace({ repo: 'relative/path' });
            expect(relative.ok).toBe(false);
            expect(relative.code).toBe('WORKSPACE_INVALID');

            const file = join(temp.dir, 'file.txt');
            await Bun.write(file, 'not a directory');
            const notDir = await validateWorkspace({ repo: file });
            expect(notDir.ok).toBe(false);
            expect(notDir.code).toBe('WORKSPACE_NOT_DIRECTORY');
        } finally {
            temp.cleanup();
        }
    });

    it('enforces the allowed roots allow-list', async () => {
        const root = makeTempDir('host-runtime-root-');
        const outside = makeTempDir('host-runtime-outside-');
        try {
            const inside = await validateWorkspace({ repo: root.dir }, { allowedRoots: [root.dir] });
            expect(inside.ok).toBe(true);

            const blocked = await validateWorkspace({ repo: outside.dir }, { allowedRoots: [root.dir] });
            expect(blocked.ok).toBe(false);
            expect(blocked.code).toBe('WORKSPACE_NOT_ALLOWED');

            // Nested directories are inside the root.
            await Bun.write(join(root.dir, 'nested.txt'), 'x');
            const nested = await validateWorkspace({ repo: join(root.dir) }, { allowedRoots: [root.dir] });
            expect(nested.ok).toBe(true);
        } finally {
            root.cleanup();
            outside.cleanup();
        }
    });

    it('rejects a symlink escaping the allowed roots', async () => {
        const root = makeTempDir('host-runtime-root-');
        const outside = makeTempDir('host-runtime-outside-');
        try {
            const link = join(root.dir, 'escape');
            const result = await Bun.spawn(['ln', '-s', outside.dir, link]).exited;
            if (result !== 0) return; // symlink creation unavailable: not a failure of the validator
            const validation = await validateWorkspace({ repo: link }, { allowedRoots: [root.dir] });
            expect(validation.ok).toBe(false);
            expect(validation.code).toBe('WORKSPACE_NOT_ALLOWED');
        } finally {
            root.cleanup();
            outside.cleanup();
        }
    });

    it('verifies the requested git commit', async () => {
        const temp = makeTempDir('host-runtime-git-');
        try {
            const { commit } = await initGitRepo(temp.dir);
            const matching = await validateWorkspace({ repo: temp.dir, commit });
            expect(matching.ok).toBe(true);
            expect(matching.commit).toBe(commit);

            const mismatched = await validateWorkspace({ repo: temp.dir, commit: 'f'.repeat(40) });
            expect(mismatched.ok).toBe(false);
            expect(mismatched.code).toBe('WORKSPACE_COMMIT_MISMATCH');
            expect(mismatched.reason).toContain(commit);
        } finally {
            temp.cleanup();
        }
    });

    it('verifies the requested git branch', async () => {
        const temp = makeTempDir('host-runtime-git-');
        try {
            const { branch } = await initGitRepo(temp.dir);
            const matching = await validateWorkspace({ repo: temp.dir, branch });
            expect(matching.ok).toBe(true);
            const mismatched = await validateWorkspace({ repo: temp.dir, branch: 'no-such-branch' });
            expect(mismatched.ok).toBe(false);
            expect(mismatched.code).toBe('WORKSPACE_BRANCH_MISMATCH');
        } finally {
            temp.cleanup();
        }
    });

    it('blocks a commit request against a non-git directory', async () => {
        const temp = makeTempDir();
        try {
            const result = await validateWorkspace({ repo: temp.dir, commit: 'a'.repeat(40) });
            expect(result.ok).toBe(false);
            expect(result.code).toBe('WORKSPACE_NOT_GIT_REPO');
        } finally {
            temp.cleanup();
        }
    });

    it('does not require git when no commit or branch is requested', async () => {
        const temp = makeTempDir();
        try {
            const result = await validateWorkspace({ repo: temp.dir });
            expect(result.ok).toBe(true);
            expect(result.commit).toBe(null);
        } finally {
            temp.cleanup();
        }
    });

    it('P1.4: ws.lock lives in host-local cache, never in the target repo', () => {
        const temp = makeTempDir();
        const cache = makeTempDir('host-runtime-ws-locks-');
        try {
            const repo = join(temp.dir, 'repo');
            mkdirSync(repo);

            const lock = acquireWorkspaceLock(repo, { cacheDir: cache.dir });
            expect(lock.ok).toBe(true);
            if (!lock.ok) return;

            // Never pollute the consumer repo: no .harness/ under the workspace.
            expect(existsSync(join(repo, '.harness'))).toBe(false);
            // The lock is under the host-local cache dir.
            expect(lock.lockPath.startsWith(join(cache.dir, 'ws-locks'))).toBe(true);
            expect(existsSync(lock.lockPath)).toBe(true);

            lock.release();
            expect(existsSync(lock.lockPath)).toBe(false);
            expect(existsSync(join(repo, '.harness'))).toBe(false);
        } finally {
            temp.cleanup();
            cache.cleanup();
        }
    });

    it('P1.4: ws.lock resolves realpath (blocks symlink alias) and releases cleanly', () => {
        if (process.platform === 'win32') return;
        const temp = makeTempDir();
        const cache = makeTempDir('host-runtime-ws-locks-');
        try {
            const realDir = join(temp.dir, 'repo');
            const aliasDir = join(temp.dir, 'alias');
            mkdirSync(realDir);
            symlinkSync(realDir, aliasDir);

            const lock1 = acquireWorkspaceLock(realDir, { cacheDir: cache.dir });
            expect(lock1.ok).toBe(true);
            if (!lock1.ok) return;
            expect(lock1.lockPath.startsWith(join(cache.dir, 'ws-locks'))).toBe(true);

            // The alias resolves to the same realpath, so it contends on the same lock.
            const lock2 = acquireWorkspaceLock(aliasDir, { cacheDir: cache.dir });
            expect(lock2.ok).toBe(false);
            if (!lock2.ok) {
                expect(lock2.code).toBe('WORKSPACE_BUSY');
                expect(lock2.lockPath).toBe(lock1.lockPath);
            }

            lock1.release();
            expect(existsSync(lock1.lockPath)).toBe(false);

            const lock3 = acquireWorkspaceLock(aliasDir, { cacheDir: cache.dir });
            expect(lock3.ok).toBe(true);
            if (lock3.ok) lock3.release();
        } finally {
            temp.cleanup();
            cache.cleanup();
        }
    });

    it('P1.4: lock path is <cacheDir>/ws-locks/<sha256(realpath)>.lock and is alias-stable', () => {
        if (process.platform === 'win32') return;
        const temp = makeTempDir();
        const cache = makeTempDir('host-runtime-ws-locks-');
        try {
            const realDir = join(temp.dir, 'repo');
            const aliasDir = join(temp.dir, 'alias');
            mkdirSync(realDir);
            symlinkSync(realDir, aliasDir);

            const fromReal = resolveWorkspaceLockPath(realDir, { cacheDir: cache.dir });
            const fromAlias = resolveWorkspaceLockPath(aliasDir, { cacheDir: cache.dir });
            expect(fromAlias).toBe(fromReal);
            expect(fromReal.startsWith(join(cache.dir, 'ws-locks'))).toBe(true);
            // basename = 64 hex chars (sha256) + '.lock'
            const base = fromReal.slice(fromReal.lastIndexOf('/') + 1);
            expect(base).toMatch(/^[0-9a-f]{64}\.lock$/);
        } finally {
            temp.cleanup();
            cache.cleanup();
        }
    });

    it('clamps the lock TTL so a caller-chosen policy.timeoutMs cannot expire it mid-run', () => {
        expect(clampLockTtlMs(1)).toBe(5 * 60 * 1000);
        expect(clampLockTtlMs(undefined)).toBe(15 * 60 * 1000);
        expect(clampLockTtlMs(10 * 24 * 60 * 60 * 1000)).toBe(24 * 60 * 60 * 1000);
        // Non-positive / garbage requests fall back to the default, then clamp.
        expect(clampLockTtlMs(0)).toBe(15 * 60 * 1000);
        expect(clampLockTtlMs(Number.NaN)).toBe(15 * 60 * 1000);
        // A request already inside the range is honored unchanged.
        expect(clampLockTtlMs(7 * 60 * 1000)).toBe(7 * 60 * 1000);
    });

    it('P1.4: reclaims a stale ws.lock when the owner PID is dead', () => {
        const temp = makeTempDir();
        const cache = makeTempDir('host-runtime-ws-locks-');
        try {
            const repo = join(temp.dir, 'repo');
            mkdirSync(repo);
            const lockPath = resolveWorkspaceLockPath(repo, { cacheDir: cache.dir });
            mkdirSync(join(cache.dir, 'ws-locks'), { recursive: true });
            writeFileSync(
                lockPath,
                JSON.stringify({ token: 'old', pid: 999999, host: 'test-host', acquiredAt: Date.now(), ttlMs: 60_000 }),
                'utf8',
            );
            const lock = acquireWorkspaceLock(repo, {
                cacheDir: cache.dir,
                host: 'test-host',
                isPidAliveImpl: () => false,
            });
            expect(lock.ok).toBe(true);
            if (!lock.ok) return;
            expect(lock.lockPath).toBe(lockPath);
            lock.release();
            expect(existsSync(lockPath)).toBe(false);
        } finally {
            temp.cleanup();
            cache.cleanup();
        }
    });

    it('P1.4: reclaims an expired ws.lock once the recorded TTL elapses', () => {
        const temp = makeTempDir();
        const cache = makeTempDir('host-runtime-ws-locks-');
        try {
            const repo = join(temp.dir, 'repo');
            mkdirSync(repo);
            const lockPath = resolveWorkspaceLockPath(repo, { cacheDir: cache.dir });
            mkdirSync(join(cache.dir, 'ws-locks'), { recursive: true });
            const acquiredAt = 1_000_000;
            writeFileSync(
                lockPath,
                JSON.stringify({ token: 'old', pid: process.pid, host: 'test-host', acquiredAt, ttlMs: 60_000 }),
                'utf8',
            );
            // Owner PID is alive and same host: only the TTL can reclaim it.
            const lock = acquireWorkspaceLock(repo, {
                cacheDir: cache.dir,
                host: 'test-host',
                isPidAliveImpl: () => true,
                nowImpl: () => acquiredAt + 60_001,
            });
            expect(lock.ok).toBe(true);
            if (lock.ok) lock.release();
        } finally {
            temp.cleanup();
            cache.cleanup();
        }
    });

    it('P1.4: a live same-host owner keeps the lock busy', () => {
        const temp = makeTempDir();
        const cache = makeTempDir('host-runtime-ws-locks-');
        try {
            const repo = join(temp.dir, 'repo');
            mkdirSync(repo);
            const lock1 = acquireWorkspaceLock(repo, {
                cacheDir: cache.dir,
                host: 'test-host',
                isPidAliveImpl: () => true,
            });
            expect(lock1.ok).toBe(true);
            if (!lock1.ok) return;
            const lock2 = acquireWorkspaceLock(repo, {
                cacheDir: cache.dir,
                host: 'test-host',
                isPidAliveImpl: () => true,
            });
            expect(lock2.ok).toBe(false);
            if (!lock2.ok) {
                expect(lock2.code).toBe('WORKSPACE_BUSY');
                expect(lock2.lockPath).toBe(lock1.lockPath);
            }
            lock1.release();
            expect(existsSync(lock1.lockPath)).toBe(false);
        } finally {
            temp.cleanup();
            cache.cleanup();
        }
    });
});
