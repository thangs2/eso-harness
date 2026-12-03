import { describe, expect, it } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { AgyAdapter, AGY_ENV_VAR } from '../src/adapters/agy';
import { acquireNamedLock, waitNamedLock, namedLockHeld } from '../src/named-lock';
import { makeTempDir } from './remote-fixtures';

/**
 * `agy` serialize (`P4` debt, `P5` prerequisite).
 *
 * `P1.5` measured that two concurrent NEW `agy` runs make one fail with `empty conversation id`
 * (the `agy --hub` daemon serialises its store). Resuming the SAME conversation concurrently was
 * measured safe. So the lock must cover creating only — taking it on resume would serialise work
 * that is already safe and slow every fan-out down for nothing.
 */

const request = { workerId: 'w1', model: 'auto', prompt: 'work', timeoutMs: 30_000 };

describe('named lock (P4/P5)', () => {
    it('is exclusive: a second acquire fails while the first holds it', () => {
        const temp = makeTempDir('hr-lock-');
        try {
            const first = acquireNamedLock('t', { lockDir: temp.dir });
            expect(first.ok).toBe(true);
            const second = acquireNamedLock('t', { lockDir: temp.dir });
            expect(second.ok).toBe(false);
            expect(second.reason).toContain('held by pid');
            first.release();
            expect(acquireNamedLock('t', { lockDir: temp.dir }).ok).toBe(true);
        } finally {
            temp.cleanup();
        }
    });

    it('reclaims a lock whose holder PID is gone (a crash must not wedge the host)', () => {
        const temp = makeTempDir('hr-lock-');
        try {
            writeFileSync(join(temp.dir, 't.lock'), JSON.stringify({
                token: 'dead', pid: 999_999, host: 'local', acquiredAt: Date.now(), ttlMs: 60_000,
            }), 'utf8');
            const got = acquireNamedLock('t', { lockDir: temp.dir, host: 'local', isPidAliveImpl: () => false });
            expect(got.ok).toBe(true);
        } finally {
            temp.cleanup();
        }
    });

    it('reclaims an expired lock', () => {
        const temp = makeTempDir('hr-lock-');
        try {
            writeFileSync(join(temp.dir, 't.lock'), JSON.stringify({
                token: 'old', pid: 1, host: 'local', acquiredAt: 0, ttlMs: 1,
            }), 'utf8');
            const got = acquireNamedLock('t', { lockDir: temp.dir, host: 'local', nowImpl: () => 1_000_000, isPidAliveImpl: () => true });
            expect(got.ok).toBe(true);
        } finally {
            temp.cleanup();
        }
    });

    it('release is token-scoped: a stale holder cannot free the new owner\'s lock', () => {
        const temp = makeTempDir('hr-lock-');
        try {
            const first = acquireNamedLock('t', { lockDir: temp.dir });
            first.release();
            const second = acquireNamedLock('t', { lockDir: temp.dir });
            expect(second.ok).toBe(true);
            // Releasing the old handle again must not remove the new lock.
            first.release();
            expect(namedLockHeld('t', { lockDir: temp.dir })).toBe(true);
            second.release();
        } finally {
            temp.cleanup();
        }
    });

    it('waitNamedLock gives up at its deadline instead of hanging', async () => {
        const temp = makeTempDir('hr-lock-');
        try {
            const held = acquireNamedLock('t', { lockDir: temp.dir });
            let now = 0;
            const result = await waitNamedLock('t', {
                lockDir: temp.dir,
                nowImpl: () => now,
                timeoutMs: 100,
                pollMs: 10,
                sleepImpl: async () => { now += 50; },
            });
            expect(result.ok).toBe(false);
            held.release();
        } finally {
            temp.cleanup();
        }
    });
});

describe('agy create serialization (P4 debt)', () => {
    /** Two adapters, one shared lock dir: two "processes" contending on the same host. */
    const adapterAt = (dir: string) => new AgyAdapter({
        // ESO_CONFIG_CACHE_DIR here is what puts the lock under this temp dir; the adapter merges its own
        // options env with the request env so the lock lands where the host's state lives.
        env: { [AGY_ENV_VAR]: '/bin/echo', PATH: '', ESO_CONFIG_CACHE_DIR: dir },
        homeDir: '/nonexistent',
    });

    it('serialises two concurrent NEW conversations (no empty-conversation-id race)', async () => {
        const temp = makeTempDir('hr-agy-lock-');
        const previous = process.env.ESO_CONFIG_CACHE_DIR;
        process.env.ESO_CONFIG_CACHE_DIR = temp.dir;
        try {
            // Grab the lock first, as a "concurrent" creator would; then the adapter must not have
            // created anything while the lock is free.
            const held = acquireNamedLock('agy-create', { lockDir: join(temp.dir, 'locks') });
            expect(held.ok).toBe(true);

            let finished = false;
            const adapter = adapterAt(temp.dir);
            const pending = adapter.run({ ...request, timeoutMs: 1_000 })
                .then((r) => { finished = true; return r; });

            // While the lock is held the create must not complete.
            await new Promise((resolve) => setTimeout(resolve, 120));
            expect(finished).toBe(false);

            held.release();
            const result = await pending;
            expect(finished).toBe(true);
            // Waited for the lock, then ran: the prompt reached agy.
            expect(result.stdout).toContain('-p=');
        } finally {
            if (previous === undefined) delete process.env.ESO_CONFIG_CACHE_DIR;
            else process.env.ESO_CONFIG_CACHE_DIR = previous;
            temp.cleanup();
        }
    });

    it('does NOT lock when resuming: concurrent resume runs proceed in parallel', async () => {
        const temp = makeTempDir('hr-agy-lock-');
        const previous = process.env.ESO_CONFIG_CACHE_DIR;
        process.env.ESO_CONFIG_CACHE_DIR = temp.dir;
        try {
            // Hold the create lock the whole time.
            const held = acquireNamedLock('agy-create', { lockDir: join(temp.dir, 'locks') });
            expect(held.ok).toBe(true);

            const adapter = adapterAt(temp.dir);
            // With a sessionId there is no create, so the held lock must NOT block this run.
            const result = await adapter.run({ ...request, sessionId: 'conv-existing', timeoutMs: 1_000 });
            expect(result.stdout).toContain('--conversation conv-existing');
            held.release();
        } finally {
            if (previous === undefined) delete process.env.ESO_CONFIG_CACHE_DIR;
            else process.env.ESO_CONFIG_CACHE_DIR = previous;
            temp.cleanup();
        }
    });
});
