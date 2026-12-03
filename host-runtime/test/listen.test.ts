import { describe, expect, it } from 'bun:test';

import { ackDecision, pollOnce, listenLoop } from '../src/remote/listen';
import type { MailboxMessage } from '../src/remote/mailbox-transport';
import type { RemoteServerDeps } from '../src/remote/server';
import { AGY_RUNTIME_KEY, REMOTE_SECRET, TEST_CONSUMER, TEST_RUNTIME_KEY } from './remote-fixtures';

/**
 * `P3` — the receiver side of the mailbox.
 *
 * The interesting behaviour is the ack policy, so `admit` is injected with a chosen status and the
 * tests assert what `pollOnce` does with it. Acking is pinned in both directions: a busy job must
 * stay pending (losing it is worse than retrying), and a dead letter must be acked (or the poll
 * spins on it forever). The result must be published BEFORE the ack.
 */

const CONSUMER = TEST_CONSUMER;
const HOST_TOKEN = 'host-b-token-value';
const RESULT_SIGNATURE = 'b'.repeat(64);

function deps(): RemoteServerDeps {
    return {
        options: {
            runtimeKey: AGY_RUNTIME_KEY,
            port: 0,
            secret: REMOTE_SECRET,
            esoBaseUrl: 'http://eso.test',
            consumer: CONSUMER,
            hostToken: HOST_TOKEN,
            allowedWorkspaces: ['/tmp'],
        },
        log: () => undefined,
        ledger: { getState: () => null, markInFlight: () => true, clearInFlight: () => undefined, set: () => undefined } as any,
        nonces: new Map<string, number>(),
    } as any;
}

const message = (overrides: Partial<MailboxMessage> = {}): MailboxMessage => ({
    msgId: 'job-1',
    fromRuntimeKey: TEST_RUNTIME_KEY,
    toRuntimeKey: AGY_RUNTIME_KEY,
    traceId: 'trace-1',
    dispatchId: 1,
    kind: 'job',
    signedEnvelope: { envelope: { jobId: 'trace-1-1-1' }, signature: 'a'.repeat(64) },
    status: 'pending',
    createdAt: null,
    ttlAt: null,
    ...overrides,
});

interface Traffic {
    events: string[];
    posted: any[];
    acked: string[];
    fetchImpl: any;
}

/** Fake ESO that serves `messages` once, then records POST /mailbox and /ack calls in order. */
function eso(messages: MailboxMessage[]): Traffic {
    const traffic: Traffic = { events: [], posted: [], acked: [], fetchImpl: null };
    let served = false;
    traffic.fetchImpl = async (url: string, init?: any) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
            traffic.events.push('GET');
            if (served) return new Response(JSON.stringify({ items: [] }), { status: 200 });
            served = true;
            return new Response(JSON.stringify({ items: messages }), { status: 200 });
        }
        if (url.includes('/ack')) {
            const id = url.split('/').slice(-2)[0];
            traffic.acked.push(id);
            traffic.events.push(`ACK:${id}`);
            return new Response(JSON.stringify({ msgId: id, status: 'acked' }), { status: 200 });
        }
        const body = JSON.parse(String(init.body));
        traffic.posted.push(body);
        traffic.events.push(`POST:${body.kind}`);
        return new Response(JSON.stringify({ msgId: `posted-${traffic.posted.length}` }), { status: 202 });
    };
    return traffic;
}

function options(traffic: Traffic, status: number, body: unknown = { envelope: {}, signature: RESULT_SIGNATURE }) {
    return {
        deps: deps(),
        mailbox: {
            baseUrl: 'http://eso.test',
            consumer: CONSUMER,
            authToken: HOST_TOKEN,
            secret: REMOTE_SECRET,
            fromRuntimeKey: AGY_RUNTIME_KEY,
            fetchImpl: traffic.fetchImpl,
        },
        admit: async () => ({ status, body }),
    };
}

describe('ack policy (P3)', () => {
    it('200 → acked', () => expect(ackDecision(200)).toBe('acked'));
    it('409 → retry: a busy job must stay pending', () => expect(ackDecision(409)).toBe('retry'));
    it('401/422 → dead-letter: retrying cannot change the answer', () => {
        expect(ackDecision(401)).toBe('dead-letter');
        expect(ackDecision(422)).toBe('dead-letter');
    });
    it('5xx → retry: infrastructure failure is worth retrying', () => {
        expect(ackDecision(500)).toBe('retry');
        expect(ackDecision(502)).toBe('retry');
    });
});

describe('pollOnce (P3)', () => {
    it('200: posts the signed result VERBATIM, then acks — result before ack', async () => {
        const traffic = eso([message()]);
        const result = await pollOnce(options(traffic, 200));

        expect(result.handled).toBe(1);
        expect(result.acked).toBe(1);
        expect(traffic.posted).toHaveLength(1);
        const posted = traffic.posted[0];
        expect(posted.kind).toBe('result');
        expect(posted.fromRuntimeKey).toBe(AGY_RUNTIME_KEY);
        expect(posted.toRuntimeKey).toBe(TEST_RUNTIME_KEY);
        expect(posted.traceId).toBe('trace-1');
        expect(posted.dispatchId).toBe(1);
        // Not re-signed: the exact body admission produced.
        expect(posted.signedEnvelope.signature).toBe(RESULT_SIGNATURE);
        expect(traffic.acked).toEqual(['job-1']);
        expect(traffic.events.indexOf('POST:result')).toBeLessThan(traffic.events.indexOf('ACK:job-1'));
    });

    it('409: does NOT ack and does not post a result', async () => {
        const traffic = eso([message()]);
        const result = await pollOnce(options(traffic, 409));
        expect(result.handled).toBe(1);
        expect(result.retried).toBe(1);
        expect(traffic.acked).toEqual([]);
        expect(traffic.posted).toEqual([]);
    });

    it('422: acks WITHOUT running (dead letter, no result posted)', async () => {
        const traffic = eso([message()]);
        const result = await pollOnce(options(traffic, 422));
        expect(result.deadLettered).toBe(1);
        expect(traffic.acked).toEqual(['job-1']);
        expect(traffic.posted).toEqual([]);
    });

    it('401: acks as a dead letter too', async () => {
        const traffic = eso([message()]);
        const result = await pollOnce(options(traffic, 401));
        expect(result.deadLettered).toBe(1);
        expect(traffic.acked).toEqual(['job-1']);
    });

    it('5xx: does NOT ack (retry later)', async () => {
        const traffic = eso([message()]);
        const result = await pollOnce(options(traffic, 502));
        expect(result.retried).toBe(1);
        expect(traffic.acked).toEqual([]);
    });

    it('does not ack a result message: those belong to host A', async () => {
        const traffic = eso([message({ kind: 'result' })]);
        const result = await pollOnce(options(traffic, 200));
        expect(result.handled).toBe(1);
        expect(result.acked).toBe(0);
        expect(traffic.acked).toEqual([]);
    });

    it('200 WITHOUT a signed body does not ack (there is nothing to hand back)', async () => {
        const traffic = eso([message()]);
        // Admission said 200 but produced no signature: acking would lose the job silently.
        const result = await pollOnce(options(traffic, 200, { envelope: {} }));
        expect(result.acked).toBe(0);
        expect(result.retried).toBe(1);
        expect(traffic.acked).toEqual([]);
        expect(traffic.posted).toEqual([]);
    });

    it('a failed result post keeps the message pending (the job is not lost)', async () => {
        const traffic = eso([message()]);
        const opts = options(traffic, 200);
        opts.mailbox.fetchImpl = async (url: string, init?: any) => {
            const method = init?.method ?? 'GET';
            if (method === 'GET') return traffic.fetchImpl(url, init);
            // ESO rejects the result: the ack must not happen.
            return new Response(JSON.stringify({ code: 'MAILBOX_INVALID', message: 'nope' }), { status: 422 });
        };
        const result = await pollOnce(opts);
        expect(result.retried).toBe(1);
        expect(traffic.acked).toEqual([]);
    });
});

describe('listenLoop (P3)', () => {
    it('stops after maxCycles', async () => {
        const traffic = eso([]);
        await listenLoop({
            ...options(traffic, 200),
            intervalMs: 1,
            maxCycles: 3,
        });
        expect(traffic.events.filter((e) => e === 'GET')).toHaveLength(3);
    });

    it('survives a poll failure and keeps going', async () => {
        let calls = 0;
        const opts = options(eso([]), 200);
        opts.mailbox.fetchImpl = async () => {
            calls += 1;
            throw new Error('ESO down');
        };
        await listenLoop({ ...opts, intervalMs: 1, maxCycles: 2 });
        expect(calls).toBe(2);
    });
});
