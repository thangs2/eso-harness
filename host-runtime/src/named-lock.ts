/**
 * Named host-local lock (`P1.4` pattern, generalised for `P4`/`P5`).
 *
 * One reason to exist: `agy` cannot create two conversations at once. An `P1.5` measurement showed
 * two concurrent *new* runs produced one `empty conversation id` failure, because the `agy --hub`
 * daemon serialises the store and the loser gets nothing. Resuming an existing conversation is safe
 * concurrently, so the lock is taken only when a NEW conversation is being created.
 *
 * Same guarantees as the workspace lock it is modelled on: `wx` create (atomic), a TTL so a crashed
 * holder cannot wedge the host forever, and reclaim when the recorded PID is gone.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { resolveCacheDir } from './offline-cache';

export interface NamedLockRecord {
    token: string;
    pid: number;
    host: string;
    acquiredAt: number;
    ttlMs: number;
}

export interface NamedLockOptions {
    cacheDir?: string;
    env?: Record<string, string | undefined>;
    ttlMs?: number;
    nowImpl?: () => number;
    pid?: number;
    host?: string;
    isPidAliveImpl?: (pid: number) => boolean;
    /** Explicit directory (tests); otherwise `<cacheDir>/locks`. */
    lockDir?: string;
}

export interface NamedLockResult {
    ok: boolean;
    lockPath: string;
    reason?: string;
    release: () => void;
}

const DEFAULT_TTL_MS = 20_000;
const MIN_TTL_MS = 5_000;

function readRecord(lockPath: string): NamedLockRecord | null {
    try {
        const raw = readFileSync(lockPath, 'utf8');
        // A 0-byte record is a lock mid-write (wx-then-write), not an expired one.
        if (!raw.trim()) return null;
        const parsed = JSON.parse(raw) as Partial<NamedLockRecord>;
        if (!parsed || typeof parsed.token !== 'string' || typeof parsed.acquiredAt !== 'number') return null;
        return {
            token: parsed.token,
            pid: Number(parsed.pid) || 0,
            host: String(parsed.host ?? ''),
            acquiredAt: parsed.acquiredAt,
            ttlMs: Number(parsed.ttlMs) || DEFAULT_TTL_MS,
        };
    } catch {
        return null;
    }
}

function defaultIsPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as { code?: string })?.code === 'EPERM';
    }
}

function lockPathFor(name: string, options: NamedLockOptions): string {
    const dir = options.lockDir
        ?? join(resolveCacheDir(options.cacheDir, options.env ?? process.env), 'locks');
    return join(dir, `${name}.lock`);
}

/**
 * Try once to take `name`. Returns `ok: false` with a reason when another live holder owns it —
 * the caller decides whether to wait, retry, or fail; this function never blocks.
 */
export function acquireNamedLock(name: string, options: NamedLockOptions = {}): NamedLockResult {
    const lockPath = lockPathFor(name, options);
    mkdirSync(join(lockPath, '..'), { recursive: true, mode: 0o700 });
    const nowImpl = options.nowImpl ?? (() => Date.now());
    const ttlMs = Math.max(MIN_TTL_MS, options.ttlMs ?? DEFAULT_TTL_MS);
    const pid = options.pid ?? process.pid;
    const host = options.host ?? hostname();
    const isAlive = options.isPidAliveImpl ?? defaultIsPidAlive;
    const token = crypto.randomUUID();
    const release = () => {
        try {
            const current = readRecord(lockPath);
            if (current && current.token === token) unlinkSync(lockPath);
        } catch {
            // Already removed or replaced: nothing to release.
        }
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            writeFileSync(lockPath, JSON.stringify({ token, pid, host, acquiredAt: nowImpl(), ttlMs }), { flag: 'wx', mode: 0o600 });
            return { ok: true, lockPath, release };
        } catch (error) {
            const code = (error as { code?: string })?.code;
            if (code !== 'EEXIST') throw error;
            const existing = readRecord(lockPath);
            const now = nowImpl();
            const expired = !existing || now - existing.acquiredAt > existing.ttlMs;
            const deadOwner = Boolean(existing && existing.host === host && !isAlive(existing.pid));
            if (expired || deadOwner) {
                try {
                    unlinkSync(lockPath);
                } catch {
                    // Someone else reclaimed it first.
                }
                continue;
            }
            return { ok: false, lockPath, reason: `held by pid ${existing?.pid ?? '?'} on ${existing?.host ?? '?'}`, release: () => undefined };
        }
    }
    return { ok: false, lockPath, reason: 'lock contended after reclaim attempt', release: () => undefined };
}

export async function waitNamedLock(
    name: string,
    options: NamedLockOptions & { timeoutMs?: number; pollMs?: number; sleepImpl?: (ms: number) => Promise<void> },
): Promise<NamedLockResult> {
    const deadline = (options.nowImpl ?? (() => Date.now()))() + (options.timeoutMs ?? 10_000);
    const pollMs = Math.max(10, options.pollMs ?? 200);
    const sleep = options.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (;;) {
        const result = acquireNamedLock(name, options);
        if (result.ok) return result;
        // Re-check time from the injected clock so tests control it without real waiting.
        if ((options.nowImpl ?? (() => Date.now()))() >= deadline) return result;
        await sleep(pollMs);
    }
}

/** True when the lock file exists and its holder is still live. Diagnostics only. */
export function namedLockHeld(name: string, options: NamedLockOptions = {}): boolean {
    const lockPath = lockPathFor(name, options);
    if (!existsSync(lockPath)) return false;
    const record = readRecord(lockPath);
    if (!record) return true;
    const now = (options.nowImpl ?? (() => Date.now()))();
    return now - record.acquiredAt <= record.ttlMs;
}
