import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JobLedger, DEFAULT_LEDGER_MAX_ENTRIES, ledgerKey, resolveLedgerPath } from '../src/remote/job-ledger';
import { signResult } from '../src/remote/envelope';
import type { ResultEnvelope, SignedResultEnvelope } from '../src/remote/envelope';
import { AGY_RUNTIME_KEY, REMOTE_SECRET, makeTempDir } from './remote-fixtures';

async function signedResult(jobId: string): Promise<SignedResultEnvelope> {
    const result: ResultEnvelope = {
        jobId,
        dispatchId: 1,
        ok: true,
        outcome: 'PASS',
        evidence: {
            outcome: 'PASS',
            workerId: 'worker-build',
            adapter: 'dry',
            model: 'gemini-4-argon-high',
            effort: 'high',
            exitCode: 0,
            durationMs: 0,
            timedOut: false,
        },
        observationId: `obs-worker-build-1-${jobId}`,
        remoteRuntimeKey: AGY_RUNTIME_KEY,
        at: '2026-11-17T00:00:00.000Z',
        nonce: `nonce-${jobId}`,
    };
    return signResult(result, REMOTE_SECRET);
}

describe('persistent Mode B job ledger', () => {
    it('stores and reloads a signed result from disk', async () => {
        const temp = makeTempDir('hr-ledger-');
        try {
            const filePath = join(temp.dir, 'modeb-jobs.json');
            const ledger = new JobLedger({ filePath });
            expect(ledger.get('job-1')).toBe(null);
            ledger.set('job-1', await signedResult('job-1'));
            expect(ledger.get('job-1')?.envelope.jobId).toBe('job-1');

            const reloaded = new JobLedger({ filePath });
            expect(reloaded.get('job-1')?.envelope.observationId).toBe('obs-worker-build-1-job-1');
            expect(reloaded.size()).toBe(1);
            const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { ledgerVersion: number; entries: Record<string, unknown> };
            expect(parsed.ledgerVersion).toBe(2);
            expect(Object.keys(parsed.entries)).toEqual(['job-1']);
            // The ledger stores signed results, never prompts or tokens.
            const text = readFileSync(filePath, 'utf8');
            expect(text.includes(REMOTE_SECRET)).toBe(false);
        } finally {
            temp.cleanup();
        }
    });

    it('expires entries after the TTL', async () => {
        const temp = makeTempDir('hr-ledger-');
        try {
            let now = 1_000_000;
            const filePath = join(temp.dir, 'modeb-jobs.json');
            const ledger = new JobLedger({ filePath, ttlMs: 1000, nowImpl: () => now });
            ledger.set('job-1', await signedResult('job-1'));
            now += 999;
            expect(ledger.get('job-1')).not.toBe(null);
            now += 10;
            expect(ledger.get('job-1')).toBe(null);
            expect(new JobLedger({ filePath, ttlMs: 1000, nowImpl: () => now }).size()).toBe(0);
        } finally {
            temp.cleanup();
        }
    });

    it('caps entries at maxEntries, keeping the newest', async () => {
        const temp = makeTempDir('hr-ledger-');
        try {
            let now = 1_000_000;
            const ledger = new JobLedger({ filePath: join(temp.dir, 'l.json'), maxEntries: 3, nowImpl: () => now });
            for (let index = 0; index < 5; index += 1) {
                now += 1000;
                ledger.set(`job-${index}`, await signedResult(`job-${index}`));
            }
            expect(ledger.size()).toBe(3);
            expect(ledger.get('job-0')).toBe(null);
            expect(ledger.get('job-1')).toBe(null);
            expect(ledger.get('job-4')).not.toBe(null);
            expect(DEFAULT_LEDGER_MAX_ENTRIES).toBe(200);
        } finally {
            temp.cleanup();
        }
    });

    it('recovers from a corrupt ledger file', async () => {
        const temp = makeTempDir('hr-ledger-');
        try {
            const filePath = join(temp.dir, 'modeb-jobs.json');
            writeFileSync(filePath, '{broken', 'utf8');
            const ledger = new JobLedger({ filePath });
            expect(ledger.size()).toBe(0);
            expect(readdirSync(temp.dir).some((name) => name.startsWith('modeb-jobs.json.corrupt-'))).toBe(true);
            expect(existsSync(filePath)).toBe(false);
            ledger.set('job-1', await signedResult('job-1'));
            expect(new JobLedger({ filePath }).get('job-1')).not.toBe(null);
        } finally {
            temp.cleanup();
        }
    });

    it('writes the ledger file 0600 and its directory 0700 (R7f)', async () => {
        if (process.platform === 'win32') return;
        const temp = makeTempDir('hr-ledger-');
        try {
            const filePath = join(temp.dir, 'private', 'modeb-jobs.json');
            const ledger = new JobLedger({ filePath });
            ledger.set('job-perms', await signedResult('job-perms'));
            expect(statSync(filePath).mode & 0o777).toBe(0o600);
            expect(statSync(join(temp.dir, 'private')).mode & 0o777).toBe(0o700);
        } finally {
            temp.cleanup();
        }
    });

    it('resolves the ledger path from option, env and cache dir', () => {
        expect(resolveLedgerPath('/tmp/ledger.json', '/tmp/cache', {})).toBe('/tmp/ledger.json');
        expect(resolveLedgerPath(undefined, '/tmp/cache', { ESO_REMOTE_LEDGER: '/tmp/env-ledger.json' })).toBe('/tmp/env-ledger.json');
        expect(resolveLedgerPath(undefined, '/tmp/cache', {})).toBe(join('/tmp/cache', 'modeb-jobs.json'));
    });

    it('P1.2: keys by (fromRuntimeKey, traceId, dispatchId) so different dispatches do not collide', async () => {
        const temp = makeTempDir('hr-ledger-');
        try {
            const ledger = new JobLedger({ filePath: join(temp.dir, 'modeb-jobs.json') });
            const k1 = ledgerKey('cursor:cursor-agent', 'trace-x', 1);
            const k2 = ledgerKey('cursor:cursor-agent', 'trace-x', 2);
            const k3 = ledgerKey('dsh:default', 'trace-x', 1);
            ledger.set(k1, await signedResult('job-1'));
            ledger.set(k2, await signedResult('job-2'));
            ledger.set(k3, await signedResult('job-3'));
            expect(ledger.get(k1)?.envelope.jobId).toBe('job-1');
            expect(ledger.get(k2)?.envelope.jobId).toBe('job-2');
            expect(ledger.get(k3)?.envelope.jobId).toBe('job-3');
        } finally {
            temp.cleanup();
        }
    });

    it('P1.2: quarantines v1 ledger files without crashing and starts empty', async () => {
        const temp = makeTempDir('hr-ledger-');
        try {
            const filePath = join(temp.dir, 'modeb-jobs.json');
            writeFileSync(filePath, JSON.stringify({ ledgerVersion: 1, entries: { 'job-1': { at: Date.now() } } }), 'utf8');
            const ledger = new JobLedger({ filePath });
            expect(ledger.size()).toBe(0);
            expect(readdirSync(temp.dir).some((name) => name.startsWith('modeb-jobs.json.corrupt-'))).toBe(true);
            expect(existsSync(filePath)).toBe(false);
        } finally {
            temp.cleanup();
        }
    });

    it('P1.2: tracks in_flight state before completion', async () => {
        const temp = makeTempDir('hr-ledger-');
        try {
            const ledger = new JobLedger({ filePath: join(temp.dir, 'modeb-jobs.json') });
            const k = ledgerKey('cursor:cursor-agent', 'trace-y', 1);
            expect(ledger.markInFlight(k)).toBe(true);
            expect(ledger.markInFlight(k)).toBe(false);
            expect(ledger.getState(k)?.status).toBe('in_flight');
            expect(ledger.get(k)).toBe(null);
            ledger.set(k, await signedResult('job-y'));
            expect(ledger.getState(k)?.status).toBe('completed');
        } finally {
            temp.cleanup();
        }
    });

    it('keeps an in_flight entry past the TTL so a duplicate is still rejected', async () => {
        const temp = makeTempDir('hr-ledger-');
        try {
            let now = 1_000_000;
            const ttlMs = 24 * 60 * 60 * 1000;
            const ledger = new JobLedger({ filePath: join(temp.dir, 'modeb-jobs.json'), ttlMs, nowImpl: () => now });
            const k = ledgerKey('cursor:cursor-agent', 'trace-long', 1);
            expect(ledger.markInFlight(k)).toBe(true);
            now += 25 * 60 * 60 * 1000;
            expect(ledger.getState(k)?.status).toBe('in_flight');
            expect(ledger.markInFlight(k)).toBe(false);
            expect(ledger.get(k)).toBe(null);
        } finally {
            temp.cleanup();
        }
    });

    it('never capacity-evicts an in_flight entry', async () => {
        const temp = makeTempDir('hr-ledger-');
        try {
            let now = 1_000_000;
            const ledger = new JobLedger({ filePath: join(temp.dir, 'modeb-jobs.json'), maxEntries: 2, nowImpl: () => now });
            const live = ledgerKey('cursor:cursor-agent', 'trace-live', 1);
            expect(ledger.markInFlight(live)).toBe(true);
            for (let index = 0; index < 3; index += 1) {
                now += 1000;
                ledger.set(`job-${index}`, await signedResult(`job-${index}`));
            }
            // Cap is 2, so a completed entry had to go; the in_flight guard survives.
            expect(ledger.markInFlight(live)).toBe(false);
            expect(ledger.getState(live)?.status).toBe('in_flight');
        } finally {
            temp.cleanup();
        }
    });

    it('still evicts completed entries by TTL and by capacity', async () => {
        const temp = makeTempDir('hr-ledger-');
        try {
            let now = 1_000_000;
            const ttlLedger = new JobLedger({ filePath: join(temp.dir, 'ttl.json'), ttlMs: 1000, nowImpl: () => now });
            ttlLedger.set('done-1', await signedResult('done-1'));
            now += 2000;
            expect(ttlLedger.getState('done-1')).toBe(null);
            expect(ttlLedger.size()).toBe(0);

            // Cap 2 = the live in_flight entry plus the single newest completion; older completions are evicted.
            now = 1_000_000;
            const capLedger = new JobLedger({ filePath: join(temp.dir, 'cap.json'), maxEntries: 2, nowImpl: () => now });
            const live = ledgerKey('dsh:default', 'trace-mixed', 1);
            expect(capLedger.markInFlight(live)).toBe(true);
            for (let index = 0; index < 4; index += 1) {
                now += 1000;
                capLedger.set(`done-${index}`, await signedResult(`done-${index}`));
            }
            expect(capLedger.get('done-0')).toBe(null);
            expect(capLedger.get('done-1')).toBe(null);
            expect(capLedger.get('done-2')).toBe(null);
            expect(capLedger.get('done-3')).not.toBe(null);
            expect(capLedger.getState(live)?.status).toBe('in_flight');
            expect(capLedger.size()).toBe(2);
        } finally {
            temp.cleanup();
        }
    });
});
