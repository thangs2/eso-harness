/**
 * Mailbox listener (host B side, `P3`).
 *
 * Outbound-only: host B polls ESO for work, so it never needs an inbound port and works behind NAT.
 * Every pickup goes through `executeSignedJob` — the exact admission path `POST /jobs` uses — so the
 * two transports cannot drift apart.
 *
 * Ack policy is the whole subtlety here, and getting it wrong either loses work or loops forever:
 *
 *   200 (fresh run OR ledger replay) → push the signed result, then ack. A replay produces the same
 *        signed body, so resending it is safe and is what makes a lost response recoverable.
 *   409 (JOB_IN_FLIGHT / WORKSPACE_BUSY) → do NOT ack. The message stays pending and the next poll
 *        retries; acking would drop a job that is merely busy.
 *   401 / 422 (bad signature, bad workspace, expired, replay) → ack without running. Retrying cannot
 *        change the answer, so leaving these pending would spin forever on a dead letter.
 *   5xx → do NOT ack. That is an infrastructure failure (run failed, ESO down); the job is still
 *        worth retrying.
 */

import { executeSignedJob } from './server';
import type { RemoteServerDeps } from './server';
import { listPendingFor, postSignedEnvelopeToMailbox, ackMailboxMessage } from './mailbox-transport';
import type { MailboxTransportOptions, MailboxMessage } from './mailbox-transport';

export type ListenDecision = 'acked' | 'retry' | 'dead-letter';

/** Raised before the first poll when the loop would otherwise spin against ESO. */
export class ListenIntervalError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ListenIntervalError';
    }
}

export interface ListenOptions {
    deps: RemoteServerDeps;
    mailbox: MailboxTransportOptions;
    /** Called once per processed message, for logging or tests. */
    onMessage?: (message: MailboxMessage, decision: ListenDecision, status: number) => void;
    /**
     * Admission seam. Defaults to the shared `executeSignedJob`; tests inject it so the ack policy
     * can be exercised without a full snapshot/config stack. Production never passes it.
     */
    admit?: (payload: unknown, deps: RemoteServerDeps) => Promise<{ status: number; body: unknown }>;
}

/** Decide what to do with one message, from the admission status alone. */
export function ackDecision(status: number): ListenDecision {
    if (status === 200) return 'acked';
    if (status >= 500) return 'retry';
    if (status === 409) return 'retry';
    if (status === 401 || status === 422) return 'dead-letter';
    // Anything unexpected is treated as retryable: losing work is worse than re-delivering it.
    return 'retry';
}

/**
 * Process one `kind:'job'` message: run it through the shared admission path, publish the signed
 * result when there is one, and ack according to `ackDecision`.
 */
export async function processJobMessage(
    message: MailboxMessage,
    options: ListenOptions,
): Promise<{ decision: ListenDecision; status: number }> {
    const { deps, mailbox } = options;
    const log = deps.log;

    if (message.kind !== 'job') {
        // Results are host A's to consume, not B's; ignore rather than ack so they stay readable.
        return { decision: 'retry', status: 0 };
    }

    const admit = options.admit ?? executeSignedJob;
    const outcome = await admit(message.signedEnvelope, deps);
    const status = outcome.status;
    const decision = ackDecision(status);

    if (status === 200) {
        // `executeSignedJob` already signed the result; it must reach A byte-identical, so it is
        // posted verbatim rather than re-signed (re-signing would produce a different envelope).
        const signedResult = outcome.body as { signature?: string; envelope?: { jobId?: string; dispatchId?: number } };
        const job = (message.signedEnvelope as any)?.envelope ?? {};
        if (signedResult?.signature) {
            const posted = await postSignedEnvelopeToMailbox(
                {
                    fromRuntimeKey: deps.options.runtimeKey,
                    toRuntimeKey: message.fromRuntimeKey,
                    traceId: message.traceId,
                    dispatchId: message.dispatchId,
                    kind: 'result',
                },
                signedResult,
                { ...mailbox, fromRuntimeKey: deps.options.runtimeKey },
            ).catch((error) => {
                log(`[listen] result post failed for ${message.msgId}: ${error instanceof Error ? error.message : String(error)}`);
                return null;
            });
            if (!posted) {
                // The result never left B: do not ack, or the job is lost.
                options.onMessage?.(message, 'retry', status);
                return { decision: 'retry', status };
            }
        } else {
            // 200 with nothing to publish means there is no result to hand back. Acking here would
            // drop the job on the floor; leaving it pending lets the next poll try again.
            log(`[listen] admission returned 200 without a signed body for ${message.msgId}; not acking`);
            options.onMessage?.(message, 'retry', status);
            return { decision: 'retry', status };
        }
        const acked = await ackMailboxMessage(message.msgId, { ...mailbox, fromRuntimeKey: deps.options.runtimeKey });
        if (!acked) log(`[listen] ack failed for ${message.msgId} (result already published)`);
        options.onMessage?.(message, 'acked', status);
        return { decision: 'acked', status };
    }

    if (decision === 'dead-letter') {
        await ackMailboxMessage(message.msgId, { ...mailbox, fromRuntimeKey: deps.options.runtimeKey });
        log(`[listen] dead-letter ${message.msgId} status=${status}`);
    }

    options.onMessage?.(message, decision, status);
    return { decision, status };
}

/** One poll cycle. Returns how many messages were handled and how they were decided. */
export async function pollOnce(options: ListenOptions): Promise<{ handled: number; acked: number; retried: number; deadLettered: number }> {
    const runtimeKey = options.deps.options.runtimeKey;
    const messages = await listPendingFor(runtimeKey, { ...options.mailbox, fromRuntimeKey: runtimeKey });
    let acked = 0;
    let retried = 0;
    let deadLettered = 0;
    for (const message of messages) {
        const { decision } = await processJobMessage(message, options);
        if (decision === 'acked') acked += 1;
        else if (decision === 'dead-letter') deadLettered += 1;
        else retried += 1;
    }
    return { handled: messages.length, acked, retried, deadLettered };
}

/**
 * Minimum poll interval for an UNBOUNDED listener.
 *
 * A bounded run (`maxCycles`) may poll as fast as it likes — tests rely on it. An unbounded one has
 * no other brake, so a 1ms interval would hammer ESO forever. The rule lives here, next to the loop
 * that enforces it, because a guard only in the CLI is bypassed by any direct `listenLoop` caller.
 */
export const MIN_LISTEN_INTERVAL_MS = 250;

/**
 * Poll until `signal` aborts. Sequential by design: one workspace is one lock, so running several
 * jobs from the same poll pass would only queue behind `ws.lock` anyway.
 */
export async function listenLoop(
    options: ListenOptions & { intervalMs?: number; signal?: AbortSignal; maxCycles?: number },
): Promise<void> {
    const bounded = options.maxCycles !== undefined;
    const requested = options.intervalMs ?? 2000;
    if (!bounded && requested < MIN_LISTEN_INTERVAL_MS) {
        throw new ListenIntervalError(
            `intervalMs must be at least ${MIN_LISTEN_INTERVAL_MS} for an unbounded listener (got ${requested}); ` +
            'pass maxCycles to bound the run',
        );
    }
    // Clamp only to 1ms: a caller that asks for 50ms must get 50ms.
    const interval = Math.max(1, requested);
    const sleep = options.mailbox.sleepImpl ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let cycles = 0;
    for (;;) {
        if (options.signal?.aborted) return;
        try {
            await pollOnce(options);
        } catch (error) {
            options.deps.log(`[listen] poll failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        cycles += 1;
        if (options.maxCycles !== undefined && cycles >= options.maxCycles) return;
        if (options.signal?.aborted) return;
        await sleep(interval);
    }
}
