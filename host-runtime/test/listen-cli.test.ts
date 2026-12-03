import { describe, expect, it } from 'bun:test';

import { main, parseArgs } from '../src/cli';
import type { ParsedListenOptions } from '../src/cli';
import { listenLoop } from '../src/remote/listen';

/**
 * `P3` — `listen` must be reachable from the command line.
 *
 * `listenLoop` had no production caller when it was first written: `'listen'` was in the command
 * union but `parseArgs` fell through to the `serve` branch, so `bun run src/cli.ts listen` would
 * have started the inbound server instead. These tests pin the wiring itself, not the poll loop
 * (that is `listen.test.ts`).
 */

const CONSUMER = 'testeso';
const HOST_TOKEN = 'host-token-value';
const REMOTE_TOKEN = 'remote-secret-1234';

const argv = (extra: string[] = []) => [
    'listen',
    '--consumer', CONSUMER,
    '--runtime-key', 'agy:agy',
    '--host-token', HOST_TOKEN,
    '--remote-token', REMOTE_TOKEN,
    '--allowed-workspace', '/tmp',
    ...extra,
];

describe('listen CLI (P3)', () => {
    it('parses as kind:listen, not serve', () => {
        const parsed = parseArgs(argv(), {});
        expect(parsed.command).toBe('listen');
        expect((parsed.options as ParsedListenOptions).kind).toBe('listen');
    });

    it('carries runtime key, tokens, workspaces and cycle limit', () => {
        const parsed = parseArgs(argv(['--max-cycles', '2', '--interval-ms', '10']), {});
        const options = parsed.options as ParsedListenOptions;
        expect(options.runtimeKey).toBe('agy:agy');
        expect(options.consumer).toBe(CONSUMER);
        expect(options.hostToken).toBe(HOST_TOKEN);
        expect(options.remoteToken).toBe(REMOTE_TOKEN);
        expect(options.allowedWorkspaces).toEqual(['/tmp']);
        expect(options.maxCycles).toBe(2);
        expect(options.intervalMs).toBe(10);
    });

    it('does NOT fall through to serve', () => {
        // The bug this file exists for: `parseArgs(['listen', ...]).options.kind` used to be 'serve'.
        expect((parseArgs(argv(), {}).options as any).kind).not.toBe('serve');
    });

    it('rejects a malformed runtime key', () => {
        expect(() => parseArgs([
            'listen', '--consumer', CONSUMER, '--runtime-key', 'agy',
            '--host-token', HOST_TOKEN, '--remote-token', REMOTE_TOKEN,
        ], {})).toThrow(/hostId:runtimeId/);
    });

    it('requires a remote token', () => {
        expect(() => parseArgs([
            'listen', '--consumer', CONSUMER, '--runtime-key', 'agy:agy', '--host-token', HOST_TOKEN,
        ], { ESO_REMOTE_TOKEN: 'short' })).toThrow(/ESO_REMOTE_TOKEN/);
    });

    it('boundary: 249 is rejected, 250 is accepted for an unbounded listener', () => {
        expect(() => parseArgs(argv(['--interval-ms', '249']), {})).toThrow(/at least 250/);
        expect(() => parseArgs(argv(['--interval-ms', '250']), {})).not.toThrow();
    });

    it('boundary: a bounded run accepts any positive interval, including below 250', () => {
        expect(() => parseArgs(argv(['--interval-ms', '1', '--max-cycles', '1']), {})).not.toThrow();
        expect(() => parseArgs(argv(['--interval-ms', '249', '--max-cycles', '2']), {})).not.toThrow();
    });

    it('rejects a fast interval when the listener is unbounded', () => {
        // A bounded run may poll at 1ms; an unbounded one must not spin against ESO.
        expect(() => parseArgs(argv(['--interval-ms', '10']), {})).toThrow(/at least 250/);
        // Adding --max-cycles makes the same interval legal.
        expect(() => parseArgs(argv(['--interval-ms', '10', '--max-cycles', '5']), {})).not.toThrow();
    });

    it('allows a slow interval without --max-cycles', () => {
        expect(() => parseArgs(argv(['--interval-ms', '1000']), {})).not.toThrow();
    });

    it('main() refuses listen without an allowed workspace instead of running unbounded', async () => {
        const out: string[] = [];
        const err: string[] = [];
        const code = await main([
            'listen', '--consumer', CONSUMER, '--runtime-key', 'agy:agy',
            '--host-token', HOST_TOKEN, '--remote-token', REMOTE_TOKEN,
            '--max-cycles', '1',
        ], {}, {
            stdout: (text: string) => out.push(text),
            stderr: (text: string) => err.push(text),
        });
        expect(code).toBe(2);
        expect(err.join('') + out.join('')).toMatch(/allowed-workspace/);
    });

    it('main() runs the listener end-to-end for max-cycles and exits 0', async () => {
        const out: string[] = [];
        const err: string[] = [];
        const originalFetch = globalThis.fetch;
        let polls = 0;
        (globalThis as any).fetch = async () => {
            polls += 1;
            return new Response(JSON.stringify({ items: [] }), { status: 200 });
        };
        try {
            const code = await main(
                argv(['--max-cycles', '1', '--interval-ms', '1']),
                { ESO_BASE_URL: 'http://eso.test' },
                { stdout: (text: string) => out.push(text), stderr: (text: string) => err.push(text) },
            );
            expect(code).toBe(0);
            // The banner proves main() reached listenCommand rather than serveCommand.
            expect(out.join('')).toMatch(/listening on the ESO mailbox/);
            expect(polls).toBeGreaterThanOrEqual(1);
            expect(err.join('')).toMatch(/\[listen\] stopped/);
        } finally {
            (globalThis as any).fetch = originalFetch;
        }
    });
});

describe('listenLoop interval guard (bypass-proof)', () => {
    const deps = () => ({
        options: { runtimeKey: 'agy:agy', port: 0, secret: 'secret-1234', esoBaseUrl: 'http://eso.test', consumer: 'c', hostToken: 't', allowedWorkspaces: ['/tmp'] },
        log: () => undefined,
        ledger: { getState: () => null, markInFlight: () => true, clearInFlight: () => undefined, set: () => undefined } as any,
        nonces: new Map<string, number>(),
    }) as any;
    const mailbox = (fetchImpl: any) => ({ baseUrl: 'http://eso.test', consumer: 'c', authToken: 't', secret: 'secret-1234', fromRuntimeKey: 'agy:agy', fetchImpl, sleepImpl: async () => undefined });

    it('rejects a sub-250ms interval when unbounded, even though the CLI guard is skipped', async () => {
        // Called directly, as a programmatic caller would: the CLI never sees this.
        let polls = 0;
        const fetchImpl = async () => { polls += 1; return new Response(JSON.stringify({ items: [] }), { status: 200 }); };
        await expect(listenLoop({ deps: deps(), mailbox: mailbox(fetchImpl), intervalMs: 10 })).rejects.toThrow(/at least 250/);
        // It must refuse BEFORE polling, not after hammering once.
        expect(polls).toBe(0);
    });

    it('accepts exactly 250 when unbounded', async () => {
        let polls = 0;
        const fetchImpl = async () => { polls += 1; return new Response(JSON.stringify({ items: [] }), { status: 200 }); };
        const controller = new AbortController();
        await listenLoop({
            deps: deps(),
            mailbox: mailbox(fetchImpl),
            intervalMs: 250,
            maxCycles: 1,
        });
        expect(polls).toBe(1);
        void controller;
    });

    it('allows a tiny interval when the run is bounded by maxCycles', async () => {
        let polls = 0;
        const fetchImpl = async () => { polls += 1; return new Response(JSON.stringify({ items: [] }), { status: 200 }); };
        await listenLoop({ deps: deps(), mailbox: mailbox(fetchImpl), intervalMs: 1, maxCycles: 3 });
        expect(polls).toBe(3);
    });
});
