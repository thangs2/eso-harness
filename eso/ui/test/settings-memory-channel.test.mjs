/**
 * G-77 — the settings banner must not claim an ESO-native memory environment that cannot write.
 *
 * The defect: `Memory: ESO Native (agentmemory fallback)` was a literal in the template, printed for
 * every consumer. The first fix replaced it with a computed that counted `installState ===
 * 'installed'` — but `scripts/setup-consumer-hosts.mjs` stamps `installed` on *every* binding it
 * creates (`installState: 'installed', detected: false`), so that computed reported
 * "3/3 host configured" for FinESO while no host runtime had been detected on the machine. Same
 * lie, one layer deeper.
 *
 * These tests pin the rule that `installState: 'installed'` alone never earns "ESO Native".
 *
 * Run: cd eso/ui && bun test test/settings-memory-channel.test.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'bun:test';

import { isHostEquipped, summarizeMemoryChannel } from '../apps/control-plane/src/app/features/consumers/pages/memory-channel.summary.ts';

/** What FinESO's stored profile actually looks like (measured 2026-12-01). */
const FINESO_PROFILES = [
    { hostId: 'cursor', memorySource: 'eso-native', installState: 'installed', detected: false },
    { hostId: 'agy', memorySource: 'eso-native', installState: 'installed', detected: false },
    { hostId: 'dsh', memorySource: 'eso-native', installState: 'installed', detected: false },
];

test('G-77 · the measured FinESO state does NOT read as "ESO Native"', () => {
    const summary = summarizeMemoryChannel({ memoryLayer: { id: 'memory', enabled: true }, hostProfiles: FINESO_PROFILES });
    assert.equal(summary.state, 'configured');
    assert.equal(summary.label, 'Configured — 0/3 host reachable');
    assert.equal(summary.honest, false, 'the banner may not say plain ESO Native');
    assert.equal(summary.label.includes('ESO Native'), false, 'this is the exact string the literal used to print');
    assert.deepEqual(summary.unequippedHosts, ['cursor', 'agy', 'dsh']);
});

test('G-77 · `installState: installed` alone is not evidence of a reachable host', () => {
    assert.equal(isHostEquipped({ installState: 'installed', detected: false }), false);
    assert.equal(isHostEquipped({ installState: 'installed' }), false, 'a missing flag is not detection');
    assert.equal(isHostEquipped({ detected: true }), true);
    assert.equal(isHostEquipped({ installState: 'detected' }), true);
});

test('G-77 · a partially detected fleet is described as partial, never as full', () => {
    const summary = summarizeMemoryChannel({
        memoryLayer: { id: 'memory', enabled: true },
        hostProfiles: [
            { hostId: 'cursor', memorySource: 'eso-native', detected: true },
            { hostId: 'agy', memorySource: 'eso-native', detected: false },
        ],
    });
    assert.equal(summary.state, 'configured');
    assert.equal(summary.label, 'Partially configured — 1/2 host reachable');
    assert.equal(summary.honest, false);
    assert.deepEqual(summary.unequippedHosts, ['agy']);
});

test('G-77 · "ESO Native" appears only when every intended host was detected', () => {
    const summary = summarizeMemoryChannel({
        memoryLayer: { id: 'memory', enabled: true },
        hostProfiles: [
            { hostId: 'cursor', memorySource: 'eso-native', detected: true },
            { hostId: 'agy', memorySource: 'eso-native', detected: true },
        ],
    });
    assert.equal(summary.state, 'equipped');
    assert.equal(summary.label, 'ESO Native — 2/2 host reachable');
    assert.equal(summary.honest, true);
    assert.deepEqual(summary.unequippedHosts, []);
});

test('G-77 · disabled / unconfigured are their own states, not a softer "ESO Native"', () => {
    const disabled = summarizeMemoryChannel({ memoryLayer: { id: 'memory', enabled: false }, hostProfiles: FINESO_PROFILES });
    assert.equal(disabled.state, 'disabled');
    assert.equal(disabled.label, 'Disabled');

    const none = summarizeMemoryChannel({ memoryLayer: { id: 'memory', enabled: true }, hostProfiles: [] });
    assert.equal(none.state, 'unconfigured');
    assert.equal(none.label, 'Not configured');

    const hostNative = summarizeMemoryChannel({
        memoryLayer: { id: 'memory', enabled: true },
        hostProfiles: [{ hostId: 'cursor', memorySource: 'host-native', detected: true }],
    });
    assert.equal(hostNative.state, 'unconfigured', 'a host-native profile is not ESO-native memory');
    assert.equal(hostNative.label, 'Not configured');
});

test('G-77 · a stack still loading is not reported as disabled', () => {
    const loading = summarizeMemoryChannel({ memoryLayer: null, hostProfiles: FINESO_PROFILES });
    assert.notEqual(loading.state, 'disabled', 'absent layer means "not loaded yet", not "switched off"');
    assert.equal(loading.state, 'configured');
});
