/**
 * Workspace validation for Mode B.
 *
 * Host B must never execute a remote worker in a directory it did not expect:
 *   - repo must be an absolute path to an existing directory (realpath'd, symlinks resolved);
 *   - if allowed roots are configured, the realpath must live inside one of them;
 *   - optional branch/commit must match the actual checkout (git rev-parse).
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { WorkspaceRef } from './envelope';
import { resolveCacheDir } from '../offline-cache';
import { sanitizeChildEnv, spawnProcess } from '../adapters/types';

/**
 * `node:crypto` surface used here (`createHash`). The package has zero npm dependencies — no
 * `@types/node` — so `shims.d.ts` covers `node:fs`/`node:os`/`node:path`, and this module declares
 * only the small crypto slice it needs, matching the `answer-collector.ts` pattern.
 */
interface NodeCryptoHash {
    update(data: string): NodeCryptoHash;
    digest(encoding: 'hex'): string;
}
interface NodeCryptoModule {
    createHash(algorithm: string): NodeCryptoHash;
}
const nodeCrypto = (await import('node:crypto' as string)) as NodeCryptoModule;

export type WorkspaceErrorCode =
    | 'WORKSPACE_INVALID'
    | 'WORKSPACE_MISSING'
    | 'WORKSPACE_NOT_DIRECTORY'
    | 'WORKSPACE_NOT_ALLOWED'
    | 'WORKSPACE_NOT_GIT_REPO'
    | 'WORKSPACE_COMMIT_MISMATCH'
    | 'WORKSPACE_BRANCH_MISMATCH';

export interface WorkspaceValidation {
    ok: boolean;
    code?: WorkspaceErrorCode;
    reason?: string;
    repo: string;
    realpath?: string;
    commit?: string | null;
    branch?: string | null;
}

export interface ValidateWorkspaceOptions {
    allowedRoots?: string[];
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
}

const DEFAULT_GIT_TIMEOUT_MS = 10_000;

function insideRoot(target: string, root: string): boolean {
    return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

async function gitValue(
    realpath: string,
    args: string[],
    options: ValidateWorkspaceOptions,
): Promise<string | null> {
    const result = await spawnProcess('git', ['-C', realpath, ...args], {
        timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
        env: sanitizeChildEnv(options.env ?? process.env),
    });
    if (!result.ok) return null;
    const value = result.stdout.trim();
    return value || null;
}

/**
 * Validate a remote workspace reference. Never throws for a bad workspace: returns
 * `{ ok:false, code, reason }` so the server can answer with a typed error.
 */
export async function validateWorkspace(
    ref: WorkspaceRef,
    options: ValidateWorkspaceOptions = {},
): Promise<WorkspaceValidation> {
    const repo = typeof ref?.repo === 'string' ? ref.repo.trim() : '';
    if (!repo) return { ok: false, code: 'WORKSPACE_INVALID', reason: 'workspaceRef.repo is required', repo };
    if (!isAbsolute(repo)) {
        return { ok: false, code: 'WORKSPACE_INVALID', reason: 'workspaceRef.repo must be an absolute path', repo };
    }
    if (!existsSync(repo)) {
        return { ok: false, code: 'WORKSPACE_MISSING', reason: 'workspaceRef.repo does not exist', repo };
    }
    let realpath: string;
    try {
        const stats = statSync(repo);
        if (!stats.isDirectory()) {
            return { ok: false, code: 'WORKSPACE_NOT_DIRECTORY', reason: 'workspaceRef.repo is not a directory', repo };
        }
        realpath = realpathSync(repo);
    } catch (error) {
        return {
            ok: false,
            code: 'WORKSPACE_INVALID',
            reason: `workspaceRef.repo cannot be resolved: ${error instanceof Error ? error.message : String(error)}`,
            repo,
        };
    }

    const roots = (options.allowedRoots ?? []).map((root) => root.trim()).filter(Boolean);
    if (roots.length) {
        const resolvedRoots: string[] = [];
        for (const root of roots) {
            const absolute = isAbsolute(root) ? root : resolve(root);
            try {
                if (existsSync(absolute)) resolvedRoots.push(realpathSync(absolute));
            } catch {
                // A misconfigured root is ignored rather than granting access to something else.
            }
        }
        if (!resolvedRoots.some((root) => insideRoot(realpath, root))) {
            return {
                ok: false,
                code: 'WORKSPACE_NOT_ALLOWED',
                reason: 'workspaceRef.repo is outside ESO_REMOTE_ALLOWED_WS',
                repo,
                realpath,
            };
        }
    }

    const wantsCommit = typeof ref.commit === 'string' && ref.commit.trim().length > 0;
    const wantsBranch = typeof ref.branch === 'string' && ref.branch.trim().length > 0;
    let actualCommit: string | null = null;
    let actualBranch: string | null = null;

    if (wantsCommit || wantsBranch) {
        actualCommit = await gitValue(realpath, ['rev-parse', 'HEAD'], options);
        if (!actualCommit) {
            return {
                ok: false,
                code: 'WORKSPACE_NOT_GIT_REPO',
                reason: 'workspaceRef.repo is not a git checkout',
                repo,
                realpath,
            };
        }
        actualBranch = await gitValue(realpath, ['rev-parse', '--abbrev-ref', 'HEAD'], options);
        if (wantsCommit) {
            const wantedCommit = String(ref.commit).trim();
            if (actualCommit !== wantedCommit) {
                return {
                    ok: false,
                    code: 'WORKSPACE_COMMIT_MISMATCH',
                    reason: `workspace commit is ${actualCommit}, job requires ${wantedCommit}`,
                    repo,
                    realpath,
                    commit: actualCommit,
                };
            }
        }
        if (wantsBranch) {
            const wantedBranch = String(ref.branch).trim();
            if (actualBranch !== wantedBranch) {
                return {
                    ok: false,
                    code: 'WORKSPACE_BRANCH_MISMATCH',
                    reason: `workspace branch is ${actualBranch ?? 'unknown'}, job requires ${wantedBranch}`,
                    repo,
                    realpath,
                    branch: actualBranch,
                };
            }
        }
    }

    return {
        ok: true,
        repo,
        realpath,
        commit: actualCommit,
        branch: actualBranch,
    };
}

export const DEFAULT_WS_LOCK_TTL_MS = 15 * 60 * 1000;
/**
 * Floor for the lock TTL. The caller (`server.ts`) passes `policy.timeoutMs`, which comes from a
 * signed but caller-chosen envelope and may be as low as 1ms; a job can run `maxSteps` steps, so a
 * short TTL could expire mid-run and let a second job in. The clamp lives here, so it is safe no
 * matter what the caller passes.
 */
export const MIN_WS_LOCK_TTL_MS = 5 * 60 * 1000;
/** Ceiling so a stale lock still self-heals even if the owner host died. */
export const MAX_WS_LOCK_TTL_MS = 24 * 60 * 60 * 1000;

/** Clamp a requested lock TTL into `[MIN_WS_LOCK_TTL_MS, MAX_WS_LOCK_TTL_MS]`. */
export function clampLockTtlMs(requested?: number): number {
    const value =
        typeof requested === 'number' && Number.isFinite(requested) && requested > 0
            ? requested
            : DEFAULT_WS_LOCK_TTL_MS;
    return Math.min(Math.max(value, MIN_WS_LOCK_TTL_MS), MAX_WS_LOCK_TTL_MS);
}

export interface WorkspaceLockOptions {
    ttlMs?: number;
    nowImpl?: () => number;
    pid?: number;
    host?: string;
    isPidAliveImpl?: (pid: number) => boolean;
    /** Explicit lock directory (tests); otherwise `<cacheDir>/ws-locks`. */
    lockDir?: string;
    /** Cache root for `resolveCacheDir`; otherwise ESO_CONFIG_CACHE_DIR / <consumer>/.harness/runtime. */
    cacheDir?: string;
    env?: Record<string, string | undefined>;
}

export type WorkspaceLockResult =
    | { ok: true; lockPath: string; release: () => void }
    | { ok: false; code: 'WORKSPACE_BUSY'; reason: string; lockPath: string };

interface WorkspaceLockRecord {
    token: string;
    pid: number;
    host: string;
    acquiredAt: number;
    ttlMs: number;
}

function defaultIsPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        const code = (error as { code?: string })?.code;
        return code === 'EPERM';
    }
}

function readLockRecord(lockPath: string): WorkspaceLockRecord | null {
    try {
        const raw = readFileSync(lockPath, 'utf8');
        // A 0-byte record is a lock still being written (wx-then-write), not an expired one.
        if (!raw.trim()) return null;
        const parsed = JSON.parse(raw) as Partial<WorkspaceLockRecord>;
        if (!parsed || typeof parsed.token !== 'string' || typeof parsed.acquiredAt !== 'number') return null;
        return {
            token: parsed.token,
            pid: typeof parsed.pid === 'number' ? parsed.pid : -1,
            host: typeof parsed.host === 'string' ? parsed.host : '',
            acquiredAt: parsed.acquiredAt,
            ttlMs: typeof parsed.ttlMs === 'number' && parsed.ttlMs > 0 ? parsed.ttlMs : DEFAULT_WS_LOCK_TTL_MS,
        };
    } catch {
        return null;
    }
}

function resolveLockDir(options: WorkspaceLockOptions): string {
    const explicitDir = (options.lockDir ?? '').trim();
    if (explicitDir) return explicitDir;
    return join(resolveCacheDir(options.cacheDir, options.env), 'ws-locks');
}

/** Lock file stem: `sha256(realpath)` — every alias of one repo maps to the same name. */
function lockFileName(workspacePath: string): string {
    const real = realpathSync(workspacePath);
    return nodeCrypto.createHash('sha256').update(real).digest('hex');
}

/**
 * Host-local lock path for a workspace: `<cacheDir>/ws-locks/<sha256(realpath)>.lock`.
 * The lock is keyed on the realpath (so symlink aliases to one repo contend) but never written
 * inside the target consumer repo — a worker's `git clean -fdx` must not delete its own lock.
 */
export function resolveWorkspaceLockPath(
    workspacePath: string,
    options: WorkspaceLockOptions = {},
): string {
    return join(resolveLockDir(options), `${lockFileName(workspacePath)}.lock`);
}

/**
 * Exclusive per-workspace lock at `<cacheDir>/ws-locks/<sha256(realpath)>.lock` (P1.4).
 * Resolves symlinks via `realpathSync` so aliases to the same repo contend on one lock.
 * The TTL is clamped (`clampLockTtlMs`) so a caller-chosen `policy.timeoutMs` cannot expire a
 * lock mid-run. Nothing is ever created inside the workspace.
 */
export function acquireWorkspaceLock(
    workspacePath: string,
    options: WorkspaceLockOptions = {},
): WorkspaceLockResult {
    const dir = resolveLockDir(options);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lockPath = join(dir, `${lockFileName(workspacePath)}.lock`);
    const nowImpl = options.nowImpl ?? (() => Date.now());
    const ttlMs = clampLockTtlMs(options.ttlMs);
    const pid = options.pid ?? process.pid;
    const host = options.host ?? hostname();
    const isPidAlive = options.isPidAliveImpl ?? defaultIsPidAlive;
    const token = crypto.randomUUID();
    const record: WorkspaceLockRecord = { token, pid, host, acquiredAt: nowImpl(), ttlMs };

    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            writeFileSync(lockPath, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
            return {
                ok: true,
                lockPath,
                release: () => {
                    try {
                        const current = readLockRecord(lockPath);
                        if (current && current.token === token) unlinkSync(lockPath);
                    } catch {
                        // Lock already removed or replaced.
                    }
                },
            };
        } catch (error) {
            const code = (error as { code?: string })?.code;
            if (code !== 'EEXIST') throw error;
            const existing = readLockRecord(lockPath);
            const now = nowImpl();
            const expired = !existing || now - existing.acquiredAt > existing.ttlMs;
            const deadOwner = Boolean(existing && existing.host === host && !isPidAlive(existing.pid));
            if (expired || deadOwner) {
                try {
                    unlinkSync(lockPath);
                } catch {
                    // Another process may have already reclaimed it.
                }
                continue;
            }
            return {
                ok: false,
                code: 'WORKSPACE_BUSY',
                reason: `workspace is locked by pid=${existing.pid} host=${existing.host}`,
                lockPath,
            };
        }
    }

    return {
        ok: false,
        code: 'WORKSPACE_BUSY',
        reason: 'workspace lock contention',
        lockPath,
    };
}
