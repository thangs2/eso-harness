import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { ProviderThreadStore, PROVIDER_THREAD_FILE } from '../src/provider-thread';
import { makeTempDir } from './remote-fixtures';

/**
 * `P4` — ProviderThread store.
 *
 * The store exists so a resumed native session id survives a coordinator restart. That makes three
 * properties load-bearing, and each has a test that fails if it is dropped:
 *
 *   durability  — a second instance (a new process) reads what the first wrote
 *   monotonic   — `lastSyncedSeq` never moves backwards, or the next delta re-sends consumed turns
 *   corruption  — a damaged file must not take the host down
 */

const TRACE = 'trace-p4';

describe('ProviderThread (P4)', () => {
    it('writes and reads back across instances (survives a restart)', () => {
        const temp = makeTempDir('hr-pt-');
        try {
            const first = new ProviderThreadStore({ cacheDir: temp.dir });
            first.setSession(TRACE, 'agy:agy', 'conv-1');
            first.markSynced(TRACE, 'agy:agy', 7);

            // A NEW instance, not the same object: this is what a coordinator restart does.
            const second = new ProviderThreadStore({ cacheDir: temp.dir });
            const entry = second.get(TRACE, 'agy:agy');
            expect(entry).not.toBeNull();
            expect(entry!.nativeSessionId).toBe('conv-1');
            expect(entry!.lastSyncedSeq).toBe(7);
            expect(existsSync(join(temp.dir, PROVIDER_THREAD_FILE))).toBe(true);
        } finally {
            temp.cleanup();
        }
    });

    it('keeps a separate entry per runtimeKey so one trace can resume on two hosts', () => {
        const temp = makeTempDir('hr-pt-');
        try {
            const store = new ProviderThreadStore({ cacheDir: temp.dir });
            store.setSession(TRACE, 'agy:agy', 'conv-agy');
            store.setSession(TRACE, 'cursor:cursor-agent', 'chat-cursor');
            const reread = new ProviderThreadStore({ cacheDir: temp.dir });
            expect(reread.get(TRACE, 'agy:agy')!.nativeSessionId).toBe('conv-agy');
            expect(reread.get(TRACE, 'cursor:cursor-agent')!.nativeSessionId).toBe('chat-cursor');
        } finally {
            temp.cleanup();
        }
    });

    it('never moves lastSyncedSeq backwards (a replayed step must not rewind the cursor)', () => {
        const temp = makeTempDir('hr-pt-');
        try {
            const store = new ProviderThreadStore({ cacheDir: temp.dir });
            store.setSession(TRACE, 'agy:agy', 'conv-1');
            store.markSynced(TRACE, 'agy:agy', 10);
            const after = store.markSynced(TRACE, 'agy:agy', 4);
            expect(after!.lastSyncedSeq).toBe(10);
            // And it survives a reload, so a restart cannot resurrect the lower value either.
            expect(new ProviderThreadStore({ cacheDir: temp.dir }).get(TRACE, 'agy:agy')!.lastSyncedSeq).toBe(10);
        } finally {
            temp.cleanup();
        }
    });

    it('forget drops only that runtime, leaving the other host\'s session intact', () => {
        const temp = makeTempDir('hr-pt-');
        try {
            const store = new ProviderThreadStore({ cacheDir: temp.dir });
            store.setSession(TRACE, 'agy:agy', 'conv-agy');
            store.setSession(TRACE, 'cursor:cursor-agent', 'chat-cursor');
            expect(store.forget(TRACE, 'agy:agy')).toBe(true);
            expect(store.get(TRACE, 'agy:agy')).toBeNull();
            expect(store.get(TRACE, 'cursor:cursor-agent')!.nativeSessionId).toBe('chat-cursor');
            expect(store.forget(TRACE, 'agy:agy')).toBe(false);
        } finally {
            temp.cleanup();
        }
    });

    it('a corrupt file does not take the host down', () => {
        const temp = makeTempDir('hr-pt-');
        try {
            writeFileSync(join(temp.dir, PROVIDER_THREAD_FILE), '{ this is not json', 'utf8');
            const store = new ProviderThreadStore({ cacheDir: temp.dir });
            expect(store.get(TRACE, 'agy:agy')).toBeNull();
            // And the store still works: the next write repairs the file.
            store.setSession(TRACE, 'agy:agy', 'conv-new');
            const reread = JSON.parse(readFileSync(join(temp.dir, PROVIDER_THREAD_FILE), 'utf8'));
            expect(reread.threads[TRACE]['agy:agy'].nativeSessionId).toBe('conv-new');
        } finally {
            temp.cleanup();
        }
    });

    it('drops malformed entries instead of crashing every later lookup', () => {
        const temp = makeTempDir('hr-pt-');
        try {
            writeFileSync(join(temp.dir, PROVIDER_THREAD_FILE), JSON.stringify({
                threads: {
                    [TRACE]: {
                        'agy:agy': { nativeSessionId: '', lastSyncedSeq: 3 },
                        'cursor:cursor-agent': { nativeSessionId: 'chat-ok', lastSyncedSeq: 'nonsense' },
                        'bad:row': 'not-an-object',
                    },
                },
            }), 'utf8');
            const store = new ProviderThreadStore({ cacheDir: temp.dir });
            // Empty id and non-object rows are gone; the usable row survives with a sane default.
            expect(store.get(TRACE, 'agy:agy')).toBeNull();
            expect(store.get(TRACE, 'bad:row')).toBeNull();
            expect(store.get(TRACE, 'cursor:cursor-agent')!.lastSyncedSeq).toBe(0);
        } finally {
            temp.cleanup();
        }
    });

    it('rejects an empty native session id rather than binding the trace to nothing', () => {
        const temp = makeTempDir('hr-pt-');
        try {
            const store = new ProviderThreadStore({ cacheDir: temp.dir });
            expect(() => store.setSession(TRACE, 'agy:agy', '   ')).toThrow(/nativeSessionId/);
        } finally {
            temp.cleanup();
        }
    });
});
