/**
 * Persistent Mode B job ledger (P1.2 / D-131).
 *
 * Host B remembers in-flight and completed jobs keyed by `(fromRuntimeKey, traceId, dispatchId)`
 * so:
 *   - two different dispatches never collide or return stale cached results,
 *   - concurrent duplicate requests while a job is running return `409 JOB_IN_FLIGHT`,
 *   - completed jobs return the stored signed result even after the replay window expires.
 *
 * Ledger schema v2: v1 or corrupt files are quarantined (`*.corrupt-<ts>`) instead of crashing.
 */

import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { JobEnvelope, SignedResultEnvelope } from './envelope';
import { atomicWriteFile, readTextFile, resolveCacheDir } from '../offline-cache';

export const DEFAULT_LEDGER_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_LEDGER_MAX_ENTRIES = 200;
export const DEFAULT_LEDGER_FILE_NAME = 'modeb-jobs.json';

export interface JobLedgerOptions {
    /** Explicit file path; otherwise ESO_REMOTE_LEDGER or <cacheDir>/modeb-jobs.json. */
    filePath?: string;
    cacheDir?: string;
    ttlMs?: number;
    maxEntries?: number;
    nowImpl?: () => number;
    /**
     * Env used to resolve the path. Defaults to `process.env`; a caller that received an explicit
     * env (tests, or a CLI that was handed one) must pass it here or the ledger silently binds to
     * the real process environment.
     */
    env?: Record<string, string | undefined>;
}

/** Ledger path: explicit → ESO_REMOTE_LEDGER → <cacheDir>/modeb-jobs.json. */
export function resolveLedgerPath(
    explicit?: string,
    cacheDir?: string,
    env: Record<string, string | undefined> = process.env,
): string {
    const fromOption = (explicit ?? '').trim();
    if (fromOption) return fromOption;
    const fromEnv = (env.ESO_REMOTE_LEDGER ?? '').trim();
    if (fromEnv) return fromEnv;
    return join(resolveCacheDir(cacheDir, env), DEFAULT_LEDGER_FILE_NAME);
}

/** Canonical composite key `(fromRuntimeKey, traceId, dispatchId)` for Mode B ledger & nonce scope. */
export function ledgerKey(fromRuntimeKey: string, traceId: string, dispatchId: number): string {
    return JSON.stringify([fromRuntimeKey, traceId, dispatchId]);
}

export function jobLedgerKey(job: Pick<JobEnvelope, 'fromRuntimeKey' | 'traceId' | 'jobId' | 'dispatchId'>): string {
    return ledgerKey(job.fromRuntimeKey, job.traceId ?? job.jobId, job.dispatchId);
}

export type LedgerEntryState =
    | { status: 'in_flight'; at: number }
    | { status: 'completed'; signed: SignedResultEnvelope; at: number };

interface LedgerFile {
    ledgerVersion: 2;
    entries: Record<string, LedgerEntryState>;
}

const LEDGER_VERSION = 2;

function isCompletedEntry(value: unknown): value is { status: 'completed'; signed: SignedResultEnvelope; at: number } {
    if (!value || typeof value !== 'object') return false;
    const record = value as Record<string, unknown>;
    if (record.status !== 'completed') return false;
    const signed = record.signed as Record<string, unknown> | undefined;
    if (!signed || typeof signed.signature !== 'string') return false;
    const envelope = signed.envelope as Record<string, unknown> | undefined;
    if (!envelope || typeof envelope.jobId !== 'string') return false;
    return typeof record.at === 'number' && Number.isFinite(record.at);
}

export class JobLedger {
    readonly filePath: string;
    readonly ttlMs: number;
    readonly maxEntries: number;
    private readonly nowImpl: () => number;
    private entries = new Map<string, LedgerEntryState>();

    constructor(options: JobLedgerOptions = {}) {
        // Passing `options.env` through is what makes `ESO_REMOTE_LEDGER` and the cache dir follow
        // the caller's environment instead of whatever `process.env` happens to hold.
        this.filePath = resolveLedgerPath(options.filePath, options.cacheDir, options.env ?? process.env);
        this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_LEDGER_TTL_MS);
        this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_LEDGER_MAX_ENTRIES);
        this.nowImpl = options.nowImpl ?? (() => Date.now());
        this.load();
    }

    getState(key: string): LedgerEntryState | null {
        const entry = this.entries.get(key);
        if (!entry) return null;
        // TTL applies to completions only: an in_flight entry blocks a concurrent duplicate until the job ends.
        if (entry.status !== 'in_flight' && this.nowImpl() - entry.at > this.ttlMs) {
            this.entries.delete(key);
            this.persist();
            return null;
        }
        return entry;
    }

    get(key: string): SignedResultEnvelope | null {
        const entry = this.getState(key);
        return entry?.status === 'completed' ? entry.signed : null;
    }

    /** Marks a key as in_flight before execution; returns false if already in_flight or completed. */
    markInFlight(key: string): boolean {
        const existing = this.getState(key);
        if (existing) return false;
        this.entries.set(key, { status: 'in_flight', at: this.nowImpl() });
        return true;
    }

    clearInFlight(key: string): void {
        const existing = this.entries.get(key);
        if (existing?.status === 'in_flight') this.entries.delete(key);
    }

    set(key: string, signed: SignedResultEnvelope): void {
        this.entries.set(key, { status: 'completed', signed, at: this.nowImpl() });
        this.prune();
        this.persist();
    }

    size(): number {
        this.prune();
        return this.entries.size;
    }

    private prune(): void {
        const now = this.nowImpl();
        for (const [key, entry] of this.entries) {
            if (entry.status !== 'in_flight' && now - entry.at > this.ttlMs) this.entries.delete(key);
        }
        if (this.entries.size <= this.maxEntries) return;
        // Evict oldest completions only; live in_flight jobs are kept even if that leaves the map over the cap.
        const oldestCompletionsFirst = [...this.entries.entries()]
            .filter(([, entry]) => entry.status !== 'in_flight')
            .sort((left, right) => left[1].at - right[1].at);
        for (const [key] of oldestCompletionsFirst) {
            if (this.entries.size <= this.maxEntries) break;
            this.entries.delete(key);
        }
    }

    private load(): void {
        const text = readTextFile(this.filePath);
        if (text === null) return;
        if (!text.trim()) return;
        let parsed: LedgerFile;
        try {
            parsed = JSON.parse(text) as LedgerFile;
        } catch {
            this.quarantineCorrupt('not valid JSON');
            return;
        }
        if (!parsed || parsed.ledgerVersion !== LEDGER_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
            this.quarantineCorrupt('unsupported ledger shape');
            return;
        }
        for (const [key, entry] of Object.entries(parsed.entries)) {
            if (isCompletedEntry(entry)) this.entries.set(key, entry);
        }
        this.prune();
    }

    private quarantineCorrupt(reason: string): void {
        this.entries.clear();
        try {
            if (existsSync(this.filePath)) renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
        } catch {
            // Quarantine is best effort; the next write replaces the file atomically.
        }
        void reason;
    }

    private persist(): void {
        const completed: Record<string, LedgerEntryState> = {};
        for (const [key, entry] of this.entries) {
            if (entry.status === 'completed') completed[key] = entry;
        }
        const file: LedgerFile = { ledgerVersion: LEDGER_VERSION, entries: completed };
        atomicWriteFile(this.filePath, JSON.stringify(file));
    }
}
