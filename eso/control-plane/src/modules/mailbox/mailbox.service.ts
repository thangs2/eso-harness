import { randomUUID } from 'node:crypto';

import { PlatformError } from '../../platform/registry/errors.js';
import { assertConsumerId, type PlatformStore } from '../../platform/registry/store.js';

/**
 * Passive mailbox (D-131 / `P2.1`–`P2.2`).
 *
 * ESO stores an envelope a host already signed and routes it by `to_runtime_key`. It does not open
 * the envelope, hold `ESO_REMOTE_TOKEN`, verify the HMAC, queue work or advance anything: the
 * receiving host verifies the signature before it runs. This file therefore enforces exactly three
 * things, and nothing more:
 *
 *   1. `kind` is whitelisted BEFORE insert. A `'JOB'` written straight through would otherwise
 *      bypass the four-column unique index, which is `P2.2`.
 *   2. A host token may only speak for its own runtime (`fromRuntimeKey`), only read its own inbox
 *      (`to_runtime_key`), and only acknowledge its own messages.
 *   3. A message lives until `ttl_at`. Reads filter expired rows; the control plane's interval
 *      sweep deletes them, so `GET` never writes.
 */

export const MAILBOX_KINDS = ['job', 'result'] as const;
export type MailboxKind = (typeof MAILBOX_KINDS)[number];
export const MAILBOX_STATUSES = ['pending', 'acked'] as const;

export const MAILBOX_LIMITS = {
    runtimeKeyMax: 200,
    traceIdMax: 200,
    msgIdMax: 128,
    envelopeMaxBytes: 512 * 1024,
    defaultTtlMs: 24 * 60 * 60 * 1000,
} as const;

const RUNTIME_KEY_PATTERN = /^[^:\s]+:[^:\s]+$/;

export interface MailboxActor {
    kind?: string;
    hostId?: string;
    runtimeId?: string;
    consumerId?: string;
}

function actorRuntimeKey(actor: MailboxActor): string | null {
    if (actor?.kind !== 'host') return null;
    const hostId = String(actor.hostId ?? '');
    const runtimeId = String(actor.runtimeId ?? '');
    if (!hostId || !runtimeId) return null;
    return `${hostId}:${runtimeId}`;
}

function requiredText(value: unknown, field: string, max: number): string {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) throw new PlatformError('MAILBOX_INVALID', `${field} is required`);
    if (text.length > max) throw new PlatformError('MAILBOX_INVALID', `${field} must be at most ${max} characters`);
    return text;
}

function mailboxDto(row: any): any {
    return {
        msgId: row.msg_id ?? row.msgId,
        fromRuntimeKey: row.from_runtime_key ?? row.fromRuntimeKey,
        toRuntimeKey: row.to_runtime_key ?? row.toRuntimeKey,
        traceId: row.trace_id ?? row.traceId,
        dispatchId: Number(row.dispatch_id ?? row.dispatchId),
        kind: row.kind,
        signedEnvelope: row.signed_envelope ?? row.signedEnvelope ?? {},
        status: row.status,
        createdAt: row.created_at ?? row.createdAt ?? null,
        ackedAt: row.acked_at ?? row.ackedAt ?? null,
        ttlAt: row.ttl_at ?? row.ttlAt ?? null,
    };
}

export interface MailboxStore {
    getConsumer(...args: any[]): any;
    insertMailboxMessage(...args: any[]): any;
    listMailboxMessages(...args: any[]): any;
    ackMailboxMessage(...args: any[]): any;
}

export class MailboxService {
    constructor(private readonly store: MailboxStore) {}

    /** Store a signed envelope addressed to `to_runtime_key`. Returns the stored row and whether it was new. */
    async post(consumerId: string, body: any, actor: MailboxActor = {}): Promise<{ message: any; created: boolean }> {
        const id = assertConsumerId(consumerId);
        const consumer = await this.store.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);

        // `P2.2`: whitelist before insert. `kind` is closed vocabulary, so `'JOB'` cannot slip past
        // the unique index by differing only in case.
        const rawKind = typeof body?.kind === 'string' ? body.kind.trim() : '';
        if (!(MAILBOX_KINDS as readonly string[]).includes(rawKind)) {
            throw new PlatformError('MAILBOX_INVALID', `kind must be one of ${MAILBOX_KINDS.join(' | ')}`);
        }
        const kind = rawKind as MailboxKind;

        const fromRuntimeKey = requiredText(body?.fromRuntimeKey, 'fromRuntimeKey', MAILBOX_LIMITS.runtimeKeyMax);
        if (!RUNTIME_KEY_PATTERN.test(fromRuntimeKey)) {
            throw new PlatformError('MAILBOX_INVALID', 'fromRuntimeKey must be hostId:runtimeId');
        }
        const caller = actorRuntimeKey(actor);
        // A host token is bound to one runtime: it must not post on another host's behalf.
        if (caller !== null && caller !== fromRuntimeKey) {
            throw new PlatformError('AUTH_INVALID', 'Host token cannot post as another runtime');
        }

        const toRuntimeKey = requiredText(body?.toRuntimeKey, 'toRuntimeKey', MAILBOX_LIMITS.runtimeKeyMax);
        if (!RUNTIME_KEY_PATTERN.test(toRuntimeKey)) {
            throw new PlatformError('MAILBOX_INVALID', 'toRuntimeKey must be hostId:runtimeId');
        }
        if (toRuntimeKey === fromRuntimeKey) {
            throw new PlatformError('MAILBOX_INVALID', 'toRuntimeKey must differ from fromRuntimeKey');
        }

        const traceId = requiredText(body?.traceId, 'traceId', MAILBOX_LIMITS.traceIdMax);
        // `D-131`: `dispatchId` is a positive integer on the wire. `Number("1")` would silently
        // accept a string, so the type is checked before the value.
        const dispatchId = body?.dispatchId;
        if (typeof dispatchId !== 'number' || !Number.isSafeInteger(dispatchId) || dispatchId < 1) {
            throw new PlatformError('MAILBOX_INVALID', 'dispatchId must be a positive safe integer');
        }

        const signedEnvelope = body?.signedEnvelope;
        if (!signedEnvelope || typeof signedEnvelope !== 'object' || typeof signedEnvelope.signature !== 'string') {
            throw new PlatformError('MAILBOX_INVALID', 'signedEnvelope must carry a signature');
        }
        if (JSON.stringify(signedEnvelope).length > MAILBOX_LIMITS.envelopeMaxBytes) {
            throw new PlatformError('MAILBOX_INVALID', `signedEnvelope must be at most ${MAILBOX_LIMITS.envelopeMaxBytes} bytes`);
        }

        const ttlMs = Number(body?.ttlMs);
        const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : MAILBOX_LIMITS.defaultTtlMs;
        const ttlAt = new Date(Date.now() + effectiveTtl).toISOString();
        const result = await this.store.insertMailboxMessage(id, {
            msgId: `${kind}-${randomUUID()}`,
            fromRuntimeKey,
            toRuntimeKey,
            traceId,
            dispatchId,
            kind,
            signedEnvelope,
            ttlAt,
        });
        if (!result.message) throw new PlatformError('MAILBOX_INVALID', 'message could not be stored');
        return { message: mailboxDto(result.message), created: result.created };
    }

    /** Pending (or filtered) messages addressed to one runtime. Host callers may only read their own inbox. */
    async list(consumerId: string, query: any, actor: MailboxActor = {}): Promise<{ items: any[] }> {
        const id = assertConsumerId(consumerId);
        const caller = actorRuntimeKey(actor);
        const requested = typeof query?.runtimeKey === 'string' ? query.runtimeKey.trim() : '';
        if (caller !== null) {
            if (!requested) throw new PlatformError('AUTH_INVALID', 'runtimeKey is required for a host token');
            if (requested !== caller) throw new PlatformError('AUTH_INVALID', 'Host token cannot read another runtime mailbox');
        } else if (!requested) {
            throw new PlatformError('MAILBOX_INVALID', 'runtimeKey is required');
        }
        if (!RUNTIME_KEY_PATTERN.test(requested)) {
            throw new PlatformError('MAILBOX_INVALID', 'runtimeKey must be hostId:runtimeId');
        }
        const status = typeof query?.status === 'string' && query.status.trim() ? query.status.trim() : undefined;
        if (status !== undefined && !(MAILBOX_STATUSES as readonly string[]).includes(status)) {
            throw new PlatformError('MAILBOX_INVALID', `status must be one of ${MAILBOX_STATUSES.join(' | ')}`);
        }
        const rows = await this.store.listMailboxMessages(id, requested, { status, limit: query?.limit });
        return { items: rows.map(mailboxDto) };
    }

    /**
     * Acknowledge a message. Scoped to the receiver; a mismatch answers 404 rather than 403 so the
     * caller cannot probe whether another host's message exists.
     */
    async ack(consumerId: string, msgId: string, actor: MailboxActor = {}): Promise<any> {
        const id = assertConsumerId(consumerId);
        const caller = actorRuntimeKey(actor);
        if (caller === null) throw new PlatformError('AUTH_INVALID', 'acknowledging requires a host token');
        const messageId = requiredText(msgId, 'msgId', MAILBOX_LIMITS.msgIdMax);
        const row = await this.store.ackMailboxMessage(id, caller, messageId);
        if (!row) throw new PlatformError('MAILBOX_NOT_FOUND', 'Message not found');
        return mailboxDto(row);
    }
}
