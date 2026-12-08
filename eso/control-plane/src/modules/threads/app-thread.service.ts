import { PlatformError } from '../../platform/registry/errors.js';
import { assertConsumerId, type PlatformStore } from '../../platform/registry/store.js';

/**
 * AppThread ledger (D-131 / `P2.3`).
 *
 * One thread is one conversation; its turns are the canonical record of what each hop said, so a
 * later hop on another host can continue with the right context. ESO stores what a host already
 * decided and never decides what comes next — it holds no `ProviderThread` and no native session id.
 *
 * `seq` is HOST-ISSUED, exactly like `dispatchId`: ESO does not allocate or manage turn order. That
 * is what lets `UNIQUE (thread_id, seq)` + `ON CONFLICT DO NOTHING` make a retried append idempotent
 * instead of writing the same turn twice.
 */

export const APP_THREAD_LIMITS = {
    idMax: 200,
    runtimeKeyMax: 200,
    modelMax: 200,
    digestMax: 128,
    summaryMax: 8000,
    artifactsMaxBytes: 256 * 1024,
    turnsPerPageMax: 2000,
} as const;

const RUNTIME_KEY_PATTERN = /^[^:\s]+:[^:\s]+$/;
const THREAD_ID_PATTERN = /^[A-Za-z0-9._:-]+$/;

export interface ThreadActor {
    kind?: string;
    hostId?: string;
    runtimeId?: string;
    consumerId?: string;
}

function requiredText(value: unknown, field: string, max: number): string {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) throw new PlatformError('THREAD_INVALID', `${field} is required`);
    if (text.length > max) throw new PlatformError('THREAD_INVALID', `${field} must be at most ${max} characters`);
    return text;
}

function optionalText(value: unknown, field: string, max: number): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string') throw new PlatformError('THREAD_INVALID', `${field} must be a string`);
    const text = value.trim();
    if (!text) return null;
    if (text.length > max) throw new PlatformError('THREAD_INVALID', `${field} must be at most ${max} characters`);
    return text;
}

function threadDto(row: any): any {
    return {
        threadId: row.thread_id ?? row.threadId,
        traceId: row.trace_id ?? row.traceId,
        title: row.title ?? null,
        createdAt: row.created_at ?? row.createdAt ?? null,
        updatedAt: row.updated_at ?? row.updatedAt ?? null,
    };
}

function turnDto(row: any): any {
    return {
        threadId: row.thread_id ?? row.threadId,
        seq: Number(row.seq),
        runtimeKey: row.runtime_key ?? row.runtimeKey,
        workerId: row.worker_id ?? row.workerId ?? null,
        model: row.model ?? null,
        promptDigest: row.prompt_digest ?? row.promptDigest ?? null,
        resultSummary: row.result_summary ?? row.resultSummary ?? null,
        artifacts: row.artifacts ?? row.artifacts ?? [],
        outcome: row.outcome ?? null,
        createdAt: row.created_at ?? row.createdAt ?? null,
    };
}

export interface AppThreadStore {
    getConsumer(...args: any[]): any;
    upsertAppThread(...args: any[]): any;
    getAppThread(...args: any[]): any;
    appendAppThreadTurn(...args: any[]): any;
    listAppThreadTurns(...args: any[]): any;
}

export class AppThreadService {
    constructor(private readonly store: AppThreadStore) {}

    private async assertConsumer(consumerId: string): Promise<string> {
        const id = assertConsumerId(consumerId);
        const consumer = await this.store.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);
        return id;
    }

    private threadIdOf(raw: unknown): string {
        const threadId = requiredText(raw, 'threadId', APP_THREAD_LIMITS.idMax);
        if (!THREAD_ID_PATTERN.test(threadId)) {
            throw new PlatformError('THREAD_INVALID', 'threadId may only contain letters, digits, . _ : -');
        }
        return threadId;
    }

    /** Create-or-touch a thread. The trace it belongs to is fixed at creation. */
    async upsertThread(consumerId: string, body: any): Promise<any> {
        const id = await this.assertConsumer(consumerId);
        const threadId = this.threadIdOf(body?.threadId);
        const traceId = requiredText(body?.traceId, 'traceId', APP_THREAD_LIMITS.idMax);
        const title = optionalText(body?.title, 'title', APP_THREAD_LIMITS.summaryMax);
        const row = await this.store.upsertAppThread(id, { threadId, traceId, title });
        if (!row) throw new PlatformError('THREAD_NOT_FOUND', 'Thread could not be stored');
        return threadDto(row);
    }

    async getThread(consumerId: string, threadIdRaw: string): Promise<any> {
        const id = await this.assertConsumer(consumerId);
        const threadId = this.threadIdOf(threadIdRaw);
        const row = await this.store.getAppThread(id, threadId);
        if (!row) throw new PlatformError('THREAD_NOT_FOUND', `Thread not found: ${threadId}`);
        return threadDto(row);
    }

    /** Append one turn. A repeat of the same `(threadId, seq)` is a no-op that echoes the stored turn. */
    async appendTurn(consumerId: string, threadIdRaw: string, body: any): Promise<{ turn: any; created: boolean }> {
        const id = await this.assertConsumer(consumerId);
        const threadId = this.threadIdOf(threadIdRaw);
        const thread = await this.store.getAppThread(id, threadId);
        if (!thread) throw new PlatformError('THREAD_NOT_FOUND', `Thread not found: ${threadId}`);

        // Host-issued, mirroring `dispatchId`: a string or a zero is not a turn number.
        const seqRaw = body?.seq;
        if (typeof seqRaw !== 'number' || !Number.isSafeInteger(seqRaw) || seqRaw < 1) {
            throw new PlatformError('THREAD_INVALID', 'seq must be a positive safe integer');
        }
        const runtimeKey = requiredText(body?.runtimeKey, 'runtimeKey', APP_THREAD_LIMITS.runtimeKeyMax);
        if (!RUNTIME_KEY_PATTERN.test(runtimeKey)) {
            throw new PlatformError('THREAD_INVALID', 'runtimeKey must be hostId:runtimeId');
        }
        const artifacts = body?.artifacts ?? [];
        if (!Array.isArray(artifacts)) throw new PlatformError('THREAD_INVALID', 'artifacts must be an array');
        if (JSON.stringify(artifacts).length > APP_THREAD_LIMITS.artifactsMaxBytes) {
            throw new PlatformError('THREAD_INVALID', `artifacts must be at most ${APP_THREAD_LIMITS.artifactsMaxBytes} bytes`);
        }

        const result = await this.store.appendAppThreadTurn(id, threadId, {
            seq: seqRaw,
            runtimeKey,
            workerId: optionalText(body?.workerId, 'workerId', APP_THREAD_LIMITS.idMax),
            model: optionalText(body?.model, 'model', APP_THREAD_LIMITS.modelMax),
            promptDigest: optionalText(body?.promptDigest, 'promptDigest', APP_THREAD_LIMITS.digestMax),
            resultSummary: optionalText(body?.resultSummary, 'resultSummary', APP_THREAD_LIMITS.summaryMax),
            artifacts,
            outcome: optionalText(body?.outcome, 'outcome', 32),
        });
        if (!result.turn) throw new PlatformError('THREAD_INVALID', 'turn could not be stored');
        return { turn: turnDto(result.turn), created: result.created };
    }

    /** Turns with `seq > afterSeq`, ascending. Pure read: nothing is written. */
    async listTurns(consumerId: string, threadIdRaw: string, query: any): Promise<{ threadId: string; turns: any[] }> {
        const id = await this.assertConsumer(consumerId);
        const threadId = this.threadIdOf(threadIdRaw);
        const thread = await this.store.getAppThread(id, threadId);
        if (!thread) throw new PlatformError('THREAD_NOT_FOUND', `Thread not found: ${threadId}`);

        const rawAfter = query?.afterSeq;
        const afterSeq = rawAfter === undefined || rawAfter === '' ? 0 : Number(rawAfter);
        if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
            throw new PlatformError('THREAD_INVALID', 'afterSeq must be a non-negative integer');
        }
        const limit = Number(query?.limit) || undefined;
        const rows = await this.store.listAppThreadTurns(id, threadId, afterSeq, limit as any);
        return { threadId, turns: rows.map(turnDto) };
    }
}
