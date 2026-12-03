import { describe, expect, it } from 'bun:test';

import { runDispatch } from '../src/remote/dispatch';
import type { DispatchOptions } from '../src/remote/dispatch';
import { parseArgs, toDispatchOptions } from '../src/cli';
import { createNonce, signResult } from '../src/remote/envelope';
import type { ResultEnvelope } from '../src/remote/envelope';
import { AGY_RUNTIME_KEY, fakeEso, makeModeBSnapshot, REMOTE_SECRET, TEST_CONSUMER, TEST_RUNTIME_KEY, A_HOST_TOKEN } from './remote-fixtures';

/**
 * `P3` — the seam between CLI, `runDispatch` and the mailbox transport.
 *
 * `mailbox-transport.test.ts` proves the transport itself. This file proves the flag actually
 * reaches it: a parsed `--via-mailbox` used to be dropped by `toDispatchOptions`, and a mailbox
 * dispatch used to fail on a missing `remoteUrl` before it ever reached ESO. Both are silent
 * failures — the call would still "succeed" down the wrong path — so they are pinned here.
 */

const CONSUMER = TEST_CONSUMER;

interface Captured {
    posts: Array<{ url: string; body: any }>;
    gets: string[];
    jobsPosts: number;
}

/**
 * Fake ESO that serves the config snapshot, records mailbox traffic, and — when `deliver` is set —
 * answers the first `GET /mailbox` with a signed result for the dispatch under test.
 */
function fakeEsoWithMailbox(deliver: boolean) {
    return makeModeBSnapshot(null).then((snapshot) => {
        const eso = fakeEso(snapshot);
        const captured: Captured = { posts: [], gets: [], jobsPosts: 0 };
        const fetchImpl = async (url: string, init?: any) => {
            const method = init?.method ?? 'GET';
            if (url.includes('/mailbox')) {
                if (method === 'POST' && url.endsWith('/mailbox')) {
                    const body = JSON.parse(String(init?.body));
                    captured.posts.push({ url, body });
                    return new Response(JSON.stringify({ msgId: `job-${captured.posts.length}`, created: true, message: { msgId: `job-${captured.posts.length}` } }), { status: 202 });
                }
                if (method === 'GET') {
                    captured.gets.push(url);
                    const first = captured.posts[0];
                    if (!deliver || !first || captured.gets.length > 1) {
                        return new Response(JSON.stringify({ items: [] }), { status: 200 });
                    }
                    const result: ResultEnvelope = {
                        jobId: first.body.signedEnvelope.envelope.jobId,
                        dispatchId: first.body.signedEnvelope.envelope.dispatchId,
                        ok: true,
                        outcome: 'PASS',
                        evidence: { outcome: 'PASS', workerId: 'worker-build', adapter: 'dry', model: null, exitCode: 0, durationMs: 5 },
                        observationId: 'obs-remote',
                        remoteRuntimeKey: AGY_RUNTIME_KEY,
                        at: new Date().toISOString(),
                        nonce: createNonce(),
                    };
                    const signed = await signResult(result, REMOTE_SECRET);
                    return new Response(JSON.stringify({
                        items: [{
                            msgId: 'result-1',
                            fromRuntimeKey: AGY_RUNTIME_KEY,
                            toRuntimeKey: TEST_RUNTIME_KEY,
                            traceId: first.body.traceId,
                            dispatchId: first.body.dispatchId,
                            kind: 'result',
                            signedEnvelope: signed,
                        }],
                    }), { status: 200 });
                }
            }
            if (method === 'POST' && url.endsWith('/jobs')) {
                captured.jobsPosts += 1;
                return new Response(JSON.stringify({ code: 'UNEXPECTED', message: 'mailbox dispatch must not dial host B' }), { status: 599 });
            }
            return eso.fetchImpl(url, init);
        };
        return { eso, captured, fetchImpl };
    });
}

function baseOptions(fetchImpl: any): DispatchOptions {
    return {
        baseUrl: 'http://eso.test',
        authToken: A_HOST_TOKEN,
        authKind: 'host',
        consumer: CONSUMER,
        fromRuntimeKey: TEST_RUNTIME_KEY,
        toRuntimeKey: AGY_RUNTIME_KEY,
        prompt: 'do the thing',
        // The fixture publishes exactly one flow; `selectFlow` rejects any other id.
        flowId: 'that-tinh-tran',
        workerId: 'worker-build',
        adapter: 'dry',
        dryRun: true,
        maxSteps: 1,
        remoteToken: REMOTE_SECRET,
        workspaceRepo: '/tmp/remote-consumer-root',
        traceId: 'trace-p3',
        jobId: 'trace-p3-1-1',
        dispatchId: 1,
        deadlineAt: new Date(Date.now() + 5_000).toISOString(),
        fetchImpl,
        mailboxPollMs: 1,
        sleepImpl: async () => undefined,
    };
}

describe('dispatch --via mailbox wiring (P3)', () => {
    it('--wait posts the job, polls for the result, and never dials host B', async () => {
        const { captured, fetchImpl } = await fakeEsoWithMailbox(true);
        const report = await runDispatch({ ...baseOptions(fetchImpl), viaMailbox: true, wait: true });

        expect(report.outcome).toBe('PASS');
        expect(report.ok).toBe(true);
        expect(report.pending).toBeUndefined();
        expect(captured.posts).toHaveLength(1);
        expect(captured.posts[0].body.kind).toBe('job');
        expect(captured.posts[0].body.toRuntimeKey).toBe(AGY_RUNTIME_KEY);
        expect(captured.gets.length).toBeGreaterThanOrEqual(1);
        // The whole point of the mailbox: host B is never dialled directly.
        expect(captured.jobsPosts).toBe(0);
        // A wrote its own observation; ESO only carried the envelope.
        expect(report.localObservationId).toBeTruthy();
    });

    it('--no-wait returns pending after a single POST', async () => {
        const { captured, fetchImpl } = await fakeEsoWithMailbox(false);
        const report = await runDispatch({ ...baseOptions(fetchImpl), viaMailbox: true, wait: false });

        expect(report.pending).toBe(true);
        expect(report.mailboxMsgId).toBe('job-1');
        expect(captured.posts).toHaveLength(1);
        expect(captured.gets ?? []).toEqual([]);
        expect(captured.jobsPosts).toBe(0);
    });

    it('a parsed --via-mailbox survives parseCli -> toDispatchOptions -> runDispatch', async () => {
        const { captured, fetchImpl } = await fakeEsoWithMailbox(true);
        const parsed = parseArgs([
            'dispatch',
            '--consumer', CONSUMER,
            '--from-runtime-key', TEST_RUNTIME_KEY,
            '--to-runtime-key', AGY_RUNTIME_KEY,
            '--prompt', 'do the thing',
            '--flow', 'that-tinh-tran',
            '--worker', 'worker-build',
            '--adapter', 'dry',
            '--dry-run',
            '--remote-token', REMOTE_SECRET,
            '--host-token', A_HOST_TOKEN,
            '--workspace-repo', '/tmp/remote-consumer-root',
            '--trace-id', 'trace-p3',
            '--job-id', 'trace-p3-1-1',
            '--dispatch-id', '1',
            '--via-mailbox',
        ]);
        // `parseArgs` returns a ParsedCli wrapper; the dispatch options live under `.options`.
        expect(parsed.command).toBe('dispatch');
        expect((parsed.options as any).kind).toBe('dispatch');
        const options = toDispatchOptions(parsed.options as any);
        // The two fields that were silently dropped before this test existed.
        expect((options as any).viaMailbox).toBe(true);
        expect((options as any).wait).toBe(true);

        const report = await runDispatch({ ...options, fetchImpl, mailboxPollMs: 1, sleepImpl: async () => undefined } as any);
        expect(report.outcome).toBe('PASS');
        expect(captured.jobsPosts).toBe(0);
        expect(captured.posts).toHaveLength(1);
    });

    it('--no-wait parses into wait:false', async () => {
        const parsed = parseArgs([
            'dispatch',
            '--consumer', CONSUMER,
            '--from-runtime-key', TEST_RUNTIME_KEY,
            '--to-runtime-key', AGY_RUNTIME_KEY,
            '--prompt', 'x',
            '--remote-token', REMOTE_SECRET,
            '--host-token', A_HOST_TOKEN,
            '--via-mailbox',
            '--no-wait',
        ]);
        const options = toDispatchOptions(parsed.options as any);
        expect((options as any).viaMailbox).toBe(true);
        expect((options as any).wait).toBe(false);
    });

    it('--no-wait without --via-mailbox is rejected', () => {
        expect(() => parseArgs([
            'dispatch',
            '--consumer', CONSUMER,
            '--from-runtime-key', TEST_RUNTIME_KEY,
            '--to-runtime-key', AGY_RUNTIME_KEY,
            '--prompt', 'x',
            '--remote-token', REMOTE_SECRET,
            '--host-token', A_HOST_TOKEN,
            '--no-wait',
        ])).toThrow(/--no-wait only applies with --via-mailbox/);
    });
});
