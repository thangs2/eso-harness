/**
 * `ProviderThread` — native session ids per `(traceId, runtimeKey)` (`P4` / D-131).
 *
 * Mode B resumes a provider's own conversation (`agy --conversation <id>`,
 * `cursor-agent --resume <chatId>`) instead of replaying the whole history on every step. That works
 * only if the id survives between steps — and between processes: a coordinator restart must still
 * know which native session the trace is bound to. Hence a file on the host, never on ESO.
 *
 * Why the id cannot be recomputed: `agy` hands out `conversation_id` and Cursor hands out the
 * `create-chat` uuid. Guessing one, or reusing an id from a different trace, resumes somebody
 * else's conversation. `P1.5` measured that both providers keep CONTENT across processes, so the
 * id plus `lastSyncedSeq` is enough to know what the agent already knows.
 *
 * Atomicity: the file is written to a temp sibling and renamed, so a crash mid-write leaves the
 * previous map intact rather than a truncated one that would silently drop every thread.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveCacheDir } from './offline-cache';

export const PROVIDER_THREAD_FILE = 'provider-threads.json';

export interface ProviderThreadEntry {
    /** Provider-native session id (`agy` conversation uuid / cursor chat uuid). */
    nativeSessionId: string;
    /** Highest AppThread `seq` already delivered to this provider. */
    lastSyncedSeq: number;
    /** ISO timestamp of the last successful sync. */
    updatedAt: string;
}

export interface ProviderThreadState {
    /** `traceId -> runtimeKey -> entry`. A trace may be resumed on a different host. */
    threads: Record<string, Record<string, ProviderThreadEntry>>;
}

export interface ProviderThreadOptions {
    cacheDir?: string;
    env?: Record<string, string | undefined>;
    nowImpl?: () => number;
    /** Explicit file path; otherwise `<cacheDir>/provider-threads.json`. */
    filePath?: string;
}

export class ProviderThreadStore {
    readonly filePath: string;
    private state: ProviderThreadState;
    private readonly nowImpl: () => number;

    constructor(options: ProviderThreadOptions = {}) {
        // One cache-dir rule for the whole host: reusing `resolveCacheDir` keeps the ledger, the
        // workspace locks and these threads under the same root instead of inventing a fourth.
        const cacheDir = resolveCacheDir(options.cacheDir, options.env ?? process.env);
        const explicit = (options.filePath ?? '').trim();
        this.filePath = explicit || join(cacheDir, PROVIDER_THREAD_FILE);
        this.nowImpl = options.nowImpl ?? (() => Date.now());
        this.state = this.load();
    }

    private load(): ProviderThreadState {
        if (!existsSync(this.filePath)) return { threads: {} };
        try {
            const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as ProviderThreadState;
            const threads = parsed && typeof parsed.threads === 'object' && parsed.threads ? parsed.threads : {};
            // Drop malformed entries rather than letting a bad row crash every later lookup.
            const clean: ProviderThreadState['threads'] = {};
            for (const [traceId, byRuntime] of Object.entries(threads)) {
                if (!byRuntime || typeof byRuntime !== 'object') continue;
                const inner: Record<string, ProviderThreadEntry> = {};
                for (const [runtimeKey, entry] of Object.entries(byRuntime)) {
                    if (!entry || typeof entry !== 'object') continue;
                    const nativeSessionId = String((entry as ProviderThreadEntry).nativeSessionId ?? '').trim();
                    if (!nativeSessionId) continue;
                    const lastSyncedSeq = Number((entry as ProviderThreadEntry).lastSyncedSeq);
                    inner[runtimeKey] = {
                        nativeSessionId,
                        lastSyncedSeq: Number.isSafeInteger(lastSyncedSeq) && lastSyncedSeq >= 0 ? lastSyncedSeq : 0,
                        updatedAt: String((entry as ProviderThreadEntry).updatedAt ?? ''),
                    };
                }
                if (Object.keys(inner).length) clean[traceId] = inner;
            }
            return { threads: clean };
        } catch {
            // A corrupt file must not take the host down: start clean and let the next write fix it.
            return { threads: {} };
        }
    }

    private persist(): void {
        mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
        const tmp = `${this.filePath}.tmp-${process.pid}-${this.nowImpl()}`;
        writeFileSync(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
        // Rename is atomic on the same filesystem: readers see the old map or the new one, never half.
        renameSync(tmp, this.filePath);
    }

    get(traceId: string, runtimeKey: string): ProviderThreadEntry | null {
        const entry = this.state.threads[traceId]?.[runtimeKey];
        return entry ? { ...entry } : null;
    }

    /** Bind a native session to this trace on this runtime. */
    setSession(traceId: string, runtimeKey: string, nativeSessionId: string): ProviderThreadEntry {
        const id = String(nativeSessionId ?? '').trim();
        if (!id) throw new Error('nativeSessionId is required');
        const existing = this.state.threads[traceId]?.[runtimeKey];
        const entry: ProviderThreadEntry = {
            nativeSessionId: id,
            lastSyncedSeq: existing?.lastSyncedSeq ?? 0,
            updatedAt: new Date(this.nowImpl()).toISOString(),
        };
        this.state.threads[traceId] = { ...(this.state.threads[traceId] ?? {}), [runtimeKey]: entry };
        this.persist();
        return { ...entry };
    }

    /**
     * Record how much of the AppThread this provider has consumed.
     *
     * `seq` only moves forward: a late write from a replayed step must never rewind the cursor and
     * make the next delta re-send turns the agent already has.
     */
    markSynced(traceId: string, runtimeKey: string, seq: number): ProviderThreadEntry | null {
        const existing = this.state.threads[traceId]?.[runtimeKey];
        if (!existing) return null;
        const next = Number.isSafeInteger(seq) && seq >= 0 ? seq : existing.lastSyncedSeq;
        const entry: ProviderThreadEntry = {
            nativeSessionId: existing.nativeSessionId,
            lastSyncedSeq: Math.max(existing.lastSyncedSeq, next),
            updatedAt: new Date(this.nowImpl()).toISOString(),
        };
        this.state.threads[traceId] = { ...this.state.threads[traceId], [runtimeKey]: entry };
        this.persist();
        return { ...entry };
    }

    /** Forget a thread whose native session died, so the next step starts a fresh one. */
    forget(traceId: string, runtimeKey: string): boolean {
        const byRuntime = this.state.threads[traceId];
        if (!byRuntime || !byRuntime[runtimeKey]) return false;
        const rest = { ...byRuntime };
        delete rest[runtimeKey];
        if (Object.keys(rest).length) this.state.threads[traceId] = rest;
        else delete this.state.threads[traceId];
        this.persist();
        return true;
    }
}

