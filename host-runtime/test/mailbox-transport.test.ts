import { describe, expect, it } from 'bun:test';

import { postJobToMailbox, listPendingFor, waitForResult, MailboxTransportError } from '../src/remote/mailbox-transport';
import { signJob, signResult, createNonce, ENVELOPE_DOMAIN } from '../src/remote/envelope';
import type { JobEnvelope, ResultEnvelope } from '../src/remote/envelope';
import { REMOTE_SECRET, TEST_RUNTIME_KEY, AGY_RUNTIME_KEY } from './remote-fixtures';

/**
 * `P3` — mailbox transport (host A side).
 *
 * These drive the transport against a fake ESO, so the parts that matter are covered without a
 * server: the job reaches the mailbox signed, the result is verified by A (not by ESO), a tampered
 * result is rejected, and `wait` gives up at `deadlineAt` instead of hanging.
 */

const CONSUMER = 'testeso';
const HOST_TOKEN = 'host-a-token-value';

const job = (overrides: Partial<JobEnvelope> = {}): JobEnvelope => ({
    jobId: 'trace-1-1-1',
    dispatchId: 1,
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    traceId: 'trace-1',
    fromRuntimeKey: TEST_RUNTIME_KEY,
    toRuntimeKey: AGY_RUNTIME_KEY,
    workspaceRef: { repo: '/tmp/ws' },
    workerId: 'worker-build',
    flowId: 'flow-1',
    prompt: 'do the thing',
    policy: { adapter: 'dry', dryRun: true },
    modelTier: 'standard',
    evidenceRequirements: {},
    createdAt: new Date().toISOString(),
    nonce: createNonce(),
    ...overrides,
});

const resultFor = (overrides: Partial<ResultEnvelope> = {}): ResultEnvelope => ({
    jobId: 'trace-1-1-1',
    dispatchId: 1,
    ok: true,
    outcome: 'PASS',
    evidence: {
        outcome: 'PASS',
        workerId: 'worker-build',
        adapter: 'dry',
        model: null,
        exitCode: 0,
        durationMs: 10,
    },
    observationId: 'obs-1',
    remoteRuntimeKey: AGY_RUNTIME_KEY,
    at: new Date().toISOString(),
    nonce: createNonce(),
    ...overrides,
});

const baseOptions = (fetchImpl: any) => ({
    baseUrl: 'http://eso.test',
    consumer: CONSUMER,
    authToken: HOST_TOKEN,
    secret: REMOTE_SECRET,
    fromRuntimeKey: TEST_RUNTIME_KEY,
    fetchImpl,
    pollMs: 1,
    sleepImpl: async () => undefined,
});

describe('mailbox transport (P3)', () => {
    it('posts the signed job and returns the msgId', async () => {
        let captured: any = null;
        const fetchImpl = async (url: string, init: any) => {
            captured = { url, body: JSON.parse(init.body), headers: init.headers };
            return new Response(JSON.stringify({ msgId: 'job-1', created: true, message: { msgId: 'job-1' } }), {
                status: 202,
                headers: { 'content-type': 'application/json' },
            });
        };
        const posted = await postJobToMailbox(job(), baseOptions(fetchImpl));
        expect(posted.msgId).toBe('job-1');
        expect(posted.httpStatus).toBe(202);
        expect(captured.url).toBe(`http://eso.test/api/v1/consumers/${CONSUMER}/mailbox`);
        expect(captured.headers.authorization).toBe(`Bearer ${HOST_TOKEN}`);
        expect(captured.body.kind).toBe('job');
        expect(captured.body.dispatchId).toBe(1);
        expect(captured.body.toRuntimeKey).toBe(AGY_RUNTIME_KEY);
        // The envelope travels signed and untouched: ESO never opens it.
        expect(typeof captured.body.signedEnvelope.signature).toBe('string');
        expect(captured.body.signedEnvelope.signature).toHaveLength(64);
    });

    it('lists pending messages for the receiving runtime', async () => {
        let url = '';
        const fetchImpl = async (u: string) => {
            url = u;
            return new Response(JSON.stringify({ items: [{ msgId: 'm1', kind: 'job' }] }), { status: 200 });
        };
        const items = await listPendingFor(TEST_RUNTIME_KEY, baseOptions(fetchImpl));
        expect(items).toHaveLength(1);
        expect(url).toContain(`runtimeKey=${encodeURIComponent(TEST_RUNTIME_KEY)}`);
        expect(url).toContain('status=pending');
    });

    it('returns the result once it appears, verifying the signature itself', async () => {
        const signed = await signResult(resultFor(), REMOTE_SECRET);
        const fetchImpl = async () => new Response(JSON.stringify({
            items: [{
                msgId: 'r1',
                fromRuntimeKey: AGY_RUNTIME_KEY,
                toRuntimeKey: TEST_RUNTIME_KEY,
                traceId: 'trace-1',
                dispatchId: 1,
                kind: 'result',
                signedEnvelope: signed,
                status: 'pending',
            }],
        }), { status: 200 });
        const jobEnvelope = job();
        const found = await waitForResult(jobEnvelope, { ...baseOptions(fetchImpl), deadlineAt: jobEnvelope.deadlineAt });
        expect(found.result.outcome).toBe('PASS');
        expect(found.msgId).toBe('r1');
    });

    it('rejects a tampered result: ESO holds no secret, so A must verify', async () => {
        const signed = await signResult(resultFor(), REMOTE_SECRET);
        const tampered = {
            ...signed,
            envelope: { ...signed.envelope, outcome: 'FAIL' },
        };
        const fetchImpl = async () => new Response(JSON.stringify({
            items: [{
                msgId: 'r1',
                fromRuntimeKey: AGY_RUNTIME_KEY,
                toRuntimeKey: TEST_RUNTIME_KEY,
                traceId: 'trace-1',
                dispatchId: 1,
                kind: 'result',
                signedEnvelope: tampered,
            }],
        }), { status: 200 });
        const jobEnvelope = job();
        await expect(
            waitForResult(jobEnvelope, { ...baseOptions(fetchImpl), deadlineAt: jobEnvelope.deadlineAt }),
        ).rejects.toBeInstanceOf(MailboxTransportError);
    });

    it('ignores a result for a different dispatchId and times out at deadlineAt', async () => {
        const signed = await signResult(resultFor({ dispatchId: 99 }), REMOTE_SECRET);
        const fetchImpl = async () => new Response(JSON.stringify({
            items: [{
                msgId: 'r-other',
                fromRuntimeKey: AGY_RUNTIME_KEY,
                toRuntimeKey: TEST_RUNTIME_KEY,
                traceId: 'trace-1',
                dispatchId: 99,
                kind: 'result',
                signedEnvelope: signed,
            }],
        }), { status: 200 });
        const jobEnvelope = job({ deadlineAt: new Date(Date.now() - 1).toISOString() });
        await expect(
            waitForResult(jobEnvelope, { ...baseOptions(fetchImpl), deadlineAt: jobEnvelope.deadlineAt }),
        ).rejects.toThrow(/no mailbox result/);
    });

    it('surfaces an ESO rejection instead of pretending the job was queued', async () => {
        const fetchImpl = async () => new Response(JSON.stringify({ code: 'MAILBOX_INVALID', message: "kind must be one of job | result" }), {
            status: 422,
        });
        await expect(postJobToMailbox(job(), baseOptions(fetchImpl))).rejects.toThrow(/MAILBOX_INVALID/);
    });

    it('the signed envelope is bound to the v2 domain', async () => {
        // A silent domain regression would make old envelopes verify again; pin it here.
        expect(ENVELOPE_DOMAIN).toBe('eso-modeb-v2');
        const signed = await signJob(job(), REMOTE_SECRET);
        expect(signed.signature).toHaveLength(64);
    });
});
