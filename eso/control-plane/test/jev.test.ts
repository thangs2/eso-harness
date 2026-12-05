import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { normalizeJevProfile } from '../src/modules/consumers/registration/registration.service.js';

/**
 * W-JEV-9b — one rule, one code. The client (`settings-tail.base.ts`) has always answered
 * `PROFILE_JEV_NEEDS_CONSENT` / `PROFILE_JEV_THRESHOLD`; the server answered `PROFILE_INVALID` for
 * the same inputs, so the code depended on where the save was caught. `code` is now required.
 */
function profileError(fn: () => unknown, pattern: RegExp, code = 'PROFILE_INVALID'): void {
    assert.throws(fn, (error: any) => error?.code === code && pattern.test(String(error?.detail || '')));
}

describe('JEV register/integration config', () => {
    test('defaults to no JEV when absent', () => {
        const profile = normalizeJevProfile({ observation: { consent: true } });
        assert.equal(profile.integration, undefined);
    });

    test('normalizes shadow JEV with thresholds', () => {
        const profile = normalizeJevProfile({
            observation: { consent: true },
            integration: { jev: { mode: 'shadow', autoThreshold: 0.8, confirmThreshold: 0.5 } },
        });
        assert.deepEqual(profile.integration, {
            jev: { mode: 'shadow', consent: true, autoThreshold: 0.8, confirmThreshold: 0.5 },
        });
    });

    test('migrates legacy jevMode into integration.jev', () => {
        const profile = normalizeJevProfile({
            observation: { consent: true },
            integration: { jevMode: 'active', consent: true },
        });
        assert.deepEqual(profile.integration, { consent: true, jev: { mode: 'active', consent: true } });
    });

    // AC-9b-4 — an unknown `mode` is a PROFILE shape error, not a JEV rule; it keeps PROFILE_INVALID.
    test('rejects unknown mode with PROFILE_INVALID', () => {
        profileError(() => normalizeJevProfile({
            observation: { consent: true },
            integration: { jev: { mode: 'on' } },
        }), /JEV mode/, 'PROFILE_INVALID');
    });

    test('rejects shadow/active without observation consent', () => {
        profileError(() => normalizeJevProfile({
            observation: { consent: false },
            integration: { jev: { mode: 'active' } },
        }), /observation consent/, 'PROFILE_JEV_NEEDS_CONSENT');
    });

    test('rejects auto threshold below confirm threshold', () => {
        profileError(() => normalizeJevProfile({
            observation: { consent: true },
            integration: { jev: { mode: 'shadow', autoThreshold: 0.4, confirmThreshold: 0.7 } },
        }), /autoThreshold/, 'PROFILE_JEV_THRESHOLD');
    });

    test('rejects out-of-range thresholds', () => {
        profileError(() => normalizeJevProfile({
            observation: { consent: true },
            integration: { jev: { mode: 'shadow', autoThreshold: 1.2 } },
        }), /between 0 and 1/, 'PROFILE_JEV_THRESHOLD');
    });

    // ── Slice 1 (`38` v2.1.0 §3.2) — config & secret contract ────────────────────────────────

    test('keeps baseUrl, model and apiKeyRef (AC-S1-1)', () => {
        const profile = normalizeJevProfile({
            observation: { consent: true },
            integration: {
                jev: {
                    mode: 'shadow',
                    baseUrl: 'https://api.typesafe.ai',
                    model: 'jev-1.14.0',
                    apiKeyRef: 'env:TYPESAFE_API_KEY',
                },
            },
        });
        assert.deepEqual(profile.integration?.jev, {
            mode: 'shadow',
            consent: true,
            baseUrl: 'https://api.typesafe.ai',
            model: 'jev-1.14.0',
            apiKeyRef: 'env:TYPESAFE_API_KEY',
        });
    });

    test('carries through integration.jev keys this version does not know (AC-S1-1)', () => {
        const profile = normalizeJevProfile({
            observation: { consent: true },
            integration: {
                jev: {
                    mode: 'off',
                    apiKeyRef: 'env:TYPESAFE_API_KEY',
                    // A field a later slice adds — a single re-save must not erase it.
                    futureField: { nested: true },
                },
            },
        });
        assert.deepEqual(profile.integration?.jev, {
            mode: 'off',
            consent: true,
            apiKeyRef: 'env:TYPESAFE_API_KEY',
            futureField: { nested: true },
        });
    });

    test('omits baseUrl/model/apiKeyRef when absent, instead of writing undefined', () => {
        const profile = normalizeJevProfile({
            observation: { consent: true },
            integration: { jev: { mode: 'shadow' } },
        });
        const jev = profile.integration?.jev as Record<string, unknown>;
        assert.equal('baseUrl' in jev, false);
        assert.equal('model' in jev, false);
        assert.equal('apiKeyRef' in jev, false);
    });

    test('rejects a secret: file path — ESO must never hold a path to a host secret (AC-S1-2)', () => {
        profileError(() => normalizeJevProfile({
            observation: { consent: true },
            integration: { jev: { mode: 'off', apiKeyRef: 'secret:/etc/typesafe.key' } },
        }), /apiKeyRef must be "env:/, 'PROFILE_JEV_SECRET_REF');
    });

    test('rejects vault: refs, which have no resolver yet (AC-S1-3)', () => {
        profileError(() => normalizeJevProfile({
            observation: { consent: true },
            integration: { jev: { mode: 'off', apiKeyRef: 'vault:secret/data/typesafe#key' } },
        }), /apiKeyRef must be "env:/, 'PROFILE_JEV_SECRET_REF');
    });

    test('rejects malformed env refs (AC-S1-3)', () => {
        for (const apiKeyRef of ['env:', 'env:1BAD', 'TYPESAFE_API_KEY', 'env:TYPESAFE-API-KEY', 'env:typesafe api key']) {
            profileError(() => normalizeJevProfile({
                observation: { consent: true },
                integration: { jev: { mode: 'off', apiKeyRef } },
            }), /apiKeyRef must be "env:/, 'PROFILE_JEV_SECRET_REF');
        }
    });

    test('accepts a leading-underscore env var name', () => {
        const profile = normalizeJevProfile({
            observation: { consent: true },
            integration: { jev: { mode: 'off', apiKeyRef: 'env:_JEV_KEY' } },
        });
        assert.equal((profile.integration?.jev as any).apiKeyRef, 'env:_JEV_KEY');
    });

    test('rejects a non-http(s) baseUrl', () => {
        profileError(() => normalizeJevProfile({
            observation: { consent: true },
            integration: { jev: { mode: 'off', baseUrl: 'file:///etc/passwd' } },
        }), /baseUrl must be an absolute http/);
    });

    test('rejects a relative baseUrl', () => {
        profileError(() => normalizeJevProfile({
            observation: { consent: true },
            integration: { jev: { mode: 'off', baseUrl: 'api.typesafe.ai' } },
        }), /baseUrl must be an absolute http/);
    });
});
