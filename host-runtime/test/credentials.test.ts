import { describe, expect, it } from 'bun:test';
import { resolveHostCredential } from '../src/credentials';

describe('host-owned credentials', () => {
    it('prefers explicit then keychain then env', () => {
        expect(resolveHostCredential({ explicit: 'x', env: { TOKEN: 'e' }, envKeys: ['TOKEN'] }).source).toBe('explicit');
        expect(resolveHostCredential({ service: 'svc', keychainRead: () => 'k', env: { TOKEN: 'e' }, envKeys: ['TOKEN'] }).source).toBe('keychain');
        expect(resolveHostCredential({ env: { TOKEN: 'e' }, envKeys: ['TOKEN'] }).source).toBe('env');
        expect(resolveHostCredential({ env: {} }).source).toBe('none');
    });

    it('falls back to env when keychain read throws', () => {
        const result = resolveHostCredential({ service: 'svc', keychainRead: () => { throw new Error('no keychain'); }, env: { TOKEN: 'e' }, envKeys: ['TOKEN'] });
        expect(result.source).toBe('env');
        expect(result.secret).toBe('e');
    });

    // ── Slice 1 (`38` v2.1.0 §3.2) — host resolves `apiKeyRef`; ESO never sees the value ──────

    it('resolves an env:TYPESAFE_API_KEY ref to the env value (AC-S1-5)', () => {
        const env = { TYPESAFE_API_KEY: 'ts-key-value' };
        const result = resolveHostCredential({ envKeys: ['TYPESAFE_API_KEY'], env });
        expect(result.source).toBe('env');
        expect(result.secret).toBe('ts-key-value');
    });

    it('reports none when the ref names a variable that is not set', () => {
        const result = resolveHostCredential({ envKeys: ['TYPESAFE_API_KEY'], env: {} });
        expect(result.source).toBe('none');
        expect(result.secret).toBeNull();
    });

    it('prefers an explicit host value over env for the JEV key', () => {
        const result = resolveHostCredential({
            explicit: 'explicit-key',
            envKeys: ['TYPESAFE_API_KEY'],
            env: { TYPESAFE_API_KEY: 'ts-key-value' },
        });
        expect(result.source).toBe('explicit');
        expect(result.secret).toBe('explicit-key');
    });
});
