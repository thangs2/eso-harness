/**
 * Mode B mailbox transport (host A side, `P3`).
 *
 * Same contract as `client.ts` — sign a job, get a signed result back — but the envelope travels
 * through the ESO passive mailbox instead of a direct `POST /jobs`, so it works when host B is
 * behind NAT and cannot be dialled.
 *
 * What ESO does here: stores the envelope and routes it by `toRuntimeKey`. What it never does:
 * open the envelope, verify the HMAC, or advance anything. Both signature checks happen on hosts —
 * A signs, B verifies, B signs, A verifies (below).
 *
 * `--wait` polls for `kind:'result'` matching `(traceId, dispatchId)` until `deadlineAt`, which is
 * what `flow-orchestrate.mjs` needs: it consumes `outcome` to pick the next edge. `--no-wait`
 * returns as soon as the job is accepted, for callers that resume later.
 */

import type { FetchLike } from '../config-client';
import { constantTimeEqual, signJob, verifyResultSignature, EnvelopeError } from './envelope';
import type { JobEnvelope, ResultEnvelope, SignedResultEnvelope } from './envelope';

export type MailboxTransportErrorCode =
    | 'MAILBOX_UNREACHABLE'
    | 'MAILBOX_HTTP_ERROR'
    | 'MAILBOX_TIMEOUT'
    | 'MAILBOX_RESULT_INVALID'
    | 'MAILBOX_RESULT_MISMATCH'
    | 'MAILBOX_NOT_ENABLED';

export class MailboxTransportError extends Error {
    readonly code: MailboxTransportErrorCode;
    readonly status: number;
    readonly detail?: string;

    constructor(code: MailboxTransportErrorCode, message: string, status = 0, detail?: string) {
        super(message);
        this.name = 'MailboxTransportError';
        this.code = code;
        this.status = status;
        this.detail = detail;
    }
}

/** Shape of one mailbox message as ESO returns it. */
export interface MailboxMessage {
    msgId: string;
    fromRuntimeKey: string;
    toRuntimeKey: string;
    traceId: string;
    dispatchId: number;
    kind: 'job' | 'result';
    signedEnvelope: unknown;
    status: 'pending' | 'acked';
    createdAt: string | null;
    ttlAt: string | null;
}

export interface MailboxTransportOptions {
    /** ESO base URL, no trailing slash needed. */
    baseUrl: string;
    consumer: string;
    /** Host A bearer token (ESO_HOST_TOKEN); ESO uses it to authorise the mailbox call. */
    authToken: string;
    secret: string;
    /** Sender runtime key — must match the token's scope. */
    fromRuntimeKey: string;
    fetchImpl?: FetchLike;
    sleepImpl?: (ms: number) => Promise<void>;
    /** Poll interval while waiting for the result. */
    pollMs?: number;
    log?: (line: string) => void;
}

const DEFAULT_POLL_MS = 1000;

function mailboxBase(options: MailboxTransportOptions): string {
    return `${String(options.baseUrl).replace(/\/+$/, '')}/api/v1/consumers/${encodeURIComponent(options.consumer)}/mailbox`;
}

function authHeaders(token: string): Record<string, string> {
    return { accept: 'application/json', authorization: `Bearer ${token}` };
}

async function readJson(response: Response): Promise<any> {
    const text = await response.text();
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch {
        throw new MailboxTransportError('MAILBOX_HTTP_ERROR', `mailbox returned non-JSON (HTTP ${response.status})`, response.status, text.slice(0, 300));
    }
}

/** POST the signed job to the mailbox. `202` means stored, not delivered. */
export async function postJobToMailbox(
    job: JobEnvelope,
    options: MailboxTransportOptions,
): Promise<{ msgId: string; created: boolean; httpStatus: number }> {
    const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
    const signed = await signJob(job, options.secret);
    let response: Response;
    try {
        response = await fetchImpl(mailboxBase(options), {
            method: 'POST',
            headers: { ...authHeaders(options.authToken), 'content-type': 'application/json' },
            body: JSON.stringify({
                fromRuntimeKey: options.fromRuntimeKey,
                toRuntimeKey: job.toRuntimeKey,
                traceId: job.traceId ?? job.jobId,
                dispatchId: job.dispatchId,
                kind: 'job',
                signedEnvelope: signed,
                // The envelope's own deadline is the authority; the mailbox TTL only has to outlive it.
                ttlMs: Math.max(0, Date.parse(job.deadlineAt) - Date.now()) + 5 * 60_000,
            }),
        } as any);
    } catch (error) {
        throw new MailboxTransportError(
            'MAILBOX_UNREACHABLE',
            `cannot reach ESO mailbox: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    const body = await readJson(response);
    if (!response.ok) {
        throw new MailboxTransportError(
            'MAILBOX_HTTP_ERROR',
            `${body?.code ?? `HTTP_${response.status}`}: ${body?.message ?? 'mailbox rejected the job'}`,
            response.status,
            body?.detail,
        );
    }
    const msgId = body?.msgId ?? body?.message?.msgId;
    if (!msgId) throw new MailboxTransportError('MAILBOX_HTTP_ERROR', 'mailbox did not return a msgId', response.status);
    return { msgId: String(msgId), created: body?.created === true || body?.result?.created === true, httpStatus: response.status };
}

/**
 * POST an already-signed envelope verbatim (the `kind:'result'` path on host B).
 *
 * Deliberately does NOT re-sign: the result was signed by host B inside `executeSignedJob`, and its
 * signature must survive the mailbox untouched — that is exactly what host A verifies.
 */
export async function postSignedEnvelopeToMailbox(
    meta: { fromRuntimeKey: string; toRuntimeKey: string; traceId: string; dispatchId: number; kind: 'job' | 'result' },
    signedEnvelope: unknown,
    options: MailboxTransportOptions,
    ttlMs = 24 * 60 * 60 * 1000,
): Promise<{ msgId: string; created: boolean; httpStatus: number }> {
    const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
    const response = await fetchImpl(mailboxBase(options), {
        method: 'POST',
        headers: { ...authHeaders(options.authToken), 'content-type': 'application/json' },
        body: JSON.stringify({
            fromRuntimeKey: meta.fromRuntimeKey,
            toRuntimeKey: meta.toRuntimeKey,
            traceId: meta.traceId,
            dispatchId: meta.dispatchId,
            kind: meta.kind,
            signedEnvelope,
            ttlMs,
        }),
    } as any);
    const body = await readJson(response);
    if (!response.ok) {
        throw new MailboxTransportError(
            'MAILBOX_HTTP_ERROR',
            `${body?.code ?? `HTTP_${response.status}`}: ${body?.message ?? 'mailbox rejected the envelope'}`,
            response.status,
            body?.detail,
        );
    }
    const msgId = body?.msgId ?? body?.message?.msgId;
    if (!msgId) throw new MailboxTransportError('MAILBOX_HTTP_ERROR', 'mailbox did not return a msgId', response.status);
    return { msgId: String(msgId), created: body?.created === true, httpStatus: response.status };
}

/** Fetch pending messages addressed to `toRuntimeKey`. */
export async function listPendingFor(
    toRuntimeKey: string,
    options: MailboxTransportOptions,
): Promise<MailboxMessage[]> {
    const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
    const url = `${mailboxBase(options)}?runtimeKey=${encodeURIComponent(toRuntimeKey)}&status=pending`;
    const response = await fetchImpl(url, { method: 'GET', headers: authHeaders(options.authToken) } as any);
    const body = await readJson(response);
    if (!response.ok) {
        throw new MailboxTransportError(
            'MAILBOX_HTTP_ERROR',
            `${body?.code ?? `HTTP_${response.status}`}: ${body?.message ?? 'cannot read mailbox'}`,
            response.status,
        );
    }
    const items = Array.isArray(body?.items) ? body.items : [];
    return items.filter((item: any) => item && typeof item === 'object') as MailboxMessage[];
}

/**
 * Wait for the signed result of `(traceId, dispatchId)`.
 *
 * The result is verified here, not by ESO: `verifyResultSignature` rejects anything whose HMAC does
 * not match, so a mailbox that was tampered with in transit cannot forge an outcome.
 */
export async function waitForResult(
    job: JobEnvelope,
    options: MailboxTransportOptions & { deadlineAt: string; pollMs?: number },
): Promise<{ result: ResultEnvelope; signed: SignedResultEnvelope; durationMs: number; msgId: string }> {
    const startedAt = Date.now();
    const sleep = options.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const pollMs = Math.max(50, options.pollMs ?? DEFAULT_POLL_MS);
    const traceId = job.traceId ?? job.jobId;
    const deadlineMs = Date.parse(options.deadlineAt);

    for (;;) {
        const messages = await listPendingFor(options.fromRuntimeKey, options);
        const candidate = messages.find(
            (item) => item.kind === 'result'
                && item.traceId === traceId
                && Number(item.dispatchId) === job.dispatchId
                && item.fromRuntimeKey === job.toRuntimeKey,
        );
        if (candidate) {
            let result: ResultEnvelope;
            try {
                result = await verifyResultSignature(candidate.signedEnvelope, options.secret);
            } catch (error) {
                const code = error instanceof EnvelopeError ? error.code : 'MAILBOX_RESULT_INVALID';
                throw new MailboxTransportError(code === 'ENVELOPE_SIGNATURE_INVALID' ? 'MAILBOX_RESULT_MISMATCH' : 'MAILBOX_RESULT_INVALID', `mailbox result is not trusted: ${error instanceof Error ? error.message : String(error)}`);
            }
            if (result.jobId !== job.jobId) {
                throw new MailboxTransportError(
                    'MAILBOX_RESULT_MISMATCH',
                    `mailbox result jobId ${result.jobId} does not match dispatched job ${job.jobId}`,
                );
            }
            return {
                result,
                signed: candidate.signedEnvelope as SignedResultEnvelope,
                durationMs: Date.now() - startedAt,
                msgId: candidate.msgId,
            };
        }
        if (Date.now() >= deadlineMs) {
            throw new MailboxTransportError('MAILBOX_TIMEOUT', `no mailbox result for dispatch ${job.dispatchId} before ${options.deadlineAt}`);
        }
        await sleep(pollMs);
    }
}

/** Ack a processed message. Best effort: a failed ack must not lose a completed result. */
export async function ackMailboxMessage(msgId: string, options: MailboxTransportOptions): Promise<boolean> {
    const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init));
    try {
        const response = await fetchImpl(`${mailboxBase(options)}/${encodeURIComponent(msgId)}/ack`, {
            method: 'POST',
            headers: { ...authHeaders(options.authToken), 'content-type': 'application/json' },
            body: '{}',
        } as any);
        return response.ok;
    } catch {
        return false;
    }
}

/** Constant-time compare of two signatures (re-exported so callers do not reach into envelope.ts). */
export function signatureMatches(left: string, right: string): boolean {
    return constantTimeEqual(left, right);
}
