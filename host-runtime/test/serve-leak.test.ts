import { describe, expect, it } from 'bun:test';

import { main } from '../src/cli';
import { makeTempDir } from './remote-fixtures';

/**
 * `serve` signal-handler leak.
 *
 * `serveCommand` attaches SIGINT/SIGTERM handlers to the process and, before the fix, never removed
 * them. `main()` is callable more than once in one process (tests, embedding), so every serve that
 * returned left a handler behind — and each leaked closure held a stopped server handle alive.
 *
 * The test drives the REAL `main()` rather than inspecting source: counting listeners before and
 * after is the only thing that proves the handler is gone. Removing the `finally { process.off }`
 * makes the after-count exceed the before-count and this test fails.
 */

/** Poll until `check()` passes; fails the test instead of silently proceeding on a timeout. */
async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (check()) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`condition not met within ${timeoutMs}ms`);
}

const argv = () => [
    'serve',
    '--consumer', 'testeso',
    '--runtime-key', 'cursor:serve-leak',
    '--host-token', 'host-token-value',
    '--remote-token', 'remote-secret-1234',
    '--allowed-workspace', '/tmp',
    // `--port 0` is rejected by the CLI (positive integer required), so pick a high port with a
    // per-call offset; two servers in one file must not collide.
    '--port', String(47_100 + nextPort()),
];

let portCounter = 0;
function nextPort(): number {
    portCounter += 1;
    return portCounter;
}

describe('serveCommand does not leak signal handlers', () => {
    it('SIGINT/SIGTERM listener count is unchanged after serve stops', async () => {
        const before = {
            sigint: process.listenerCount('SIGINT'),
            sigterm: process.listenerCount('SIGTERM'),
        };
        const out: string[] = [];
        const cache = makeTempDir('hr-serve-leak-');
        const previousCache = process.env.ESO_CONFIG_CACHE_DIR;
        process.env.ESO_CONFIG_CACHE_DIR = cache.dir;
        try {
            // Start the server, then stop it through its own signal path: `main()` resolves only
            // after `handle.stop()` finishes, so the assertions below run on a completed serve.
            const running = main(argv(), {}, {
                stdout: (text: string) => out.push(text),
                stderr: () => undefined,
            });
            // Wait for the real banner rather than guessing a sleep: signalling before the server
            // bound would test nothing (the handler is registered after startup succeeds).
            await waitFor(() => out.join('').includes('serving Mode B on'), 10_000);
            process.emit('SIGINT', 'SIGINT');
            await running;

            expect(out.join('')).toContain('serving Mode B on');
            expect(process.listenerCount('SIGINT')).toBe(before.sigint);
            expect(process.listenerCount('SIGTERM')).toBe(before.sigterm);
        } finally {
            if (previousCache === undefined) delete process.env.ESO_CONFIG_CACHE_DIR;
            else process.env.ESO_CONFIG_CACHE_DIR = previousCache;
            cache.cleanup();
        }
    }, 30_000);

    it('stays flat across two consecutive serve runs', async () => {
        const sigint = process.listenerCount('SIGINT');
        const cache = makeTempDir('hr-serve-leak-');
        const previousCache = process.env.ESO_CONFIG_CACHE_DIR;
        process.env.ESO_CONFIG_CACHE_DIR = cache.dir;
        try {
            let startedCount = 0;
            for (let i = 0; i < 2; i += 1) {
                const running = main(argv(), {}, {
                    stdout: (text: string) => { if (text.includes('serving Mode B on')) startedCount += 1; },
                    stderr: () => undefined,
                });
                await waitFor(() => startedCount >= i + 1, 10_000);
                process.emit('SIGINT', 'SIGINT');
                await running;
            }
            // Two serves must not add two handlers.
            expect(process.listenerCount('SIGINT')).toBe(sigint);
        } finally {
            if (previousCache === undefined) delete process.env.ESO_CONFIG_CACHE_DIR;
            else process.env.ESO_CONFIG_CACHE_DIR = previousCache;
            cache.cleanup();
        }
    }, 60_000);
});
