/**
 * G-77 — what the settings banner may honestly say about the memory channel.
 *
 * The banner used to print one literal (`Memory: ESO Native (agentmemory fallback)`) for every
 * consumer, whatever was configured and whether or not any host could actually write. The label
 * now comes from two facts and nothing else:
 *
 *   intent   — is the `memory` stack layer on, and do host profiles ask for `eso-native`?
 *   equipped — can that host actually write? Only a host that *detected* a real runtime can. The
 *              setup script stamps `installState: 'installed'` on every binding it creates
 *              (`scripts/setup-consumer-hosts.mjs`), so `installed` alone proves nothing about the
 *              machine — counting it is how the old banner lied while reading a stored field.
 *
 * Pure functions only, so the rule is testable without an Angular runtime.
 */

export type MemoryChannelState = 'disabled' | 'unconfigured' | 'configured' | 'equipped';

export interface MemoryChannelInput {
    /** `stackLayers()` entry for `memory`, when the stack has been published. */
    memoryLayer?: { id: string; enabled: boolean } | null;
    /** `hostProfiles()` — the stored configuration intent plus its install state. */
    hostProfiles?: Array<{ hostId?: string; memorySource?: string; installState?: string; detected?: boolean }> | null;
}

export interface MemoryChannelSummary {
    state: MemoryChannelState;
    /** The one line the banner shows. */
    label: string;
    /** Hosts whose profile asks for ESO-native memory. */
    intentCount: number;
    /** Of those, the hosts that can actually reach it. */
    equippedCount: number;
    /** Hosts asking for ESO-native that were never detected on this machine. */
    unequippedHosts: string[];
    /** True only for `equipped`: the banner may then say plain "ESO Native". */
    honest: boolean;
}

/**
 * A host is equipped when its runtime was detected. `installState: 'installed'` is what the setup
 * script writes for every binding and is therefore not evidence of anything.
 */
export function isHostEquipped(profile: { installState?: string; detected?: boolean }): boolean {
    return profile.detected === true || profile.installState === 'detected';
}

export function summarizeMemoryChannel(input: MemoryChannelInput = {}): MemoryChannelSummary {
    const empty: MemoryChannelSummary = {
        state: 'disabled',
        label: 'Disabled',
        intentCount: 0,
        equippedCount: 0,
        unequippedHosts: [],
        honest: false,
    };

    const layer = input.memoryLayer;
    // Only an explicit `enabled: false` disables: while the stack is still loading the layer is
    // absent, and "loading" must not be reported as "off".
    if (layer && layer.enabled === false) return empty;

    const profiles = input.hostProfiles ?? [];
    const intent = profiles.filter((profile) => profile.memorySource === 'eso-native');
    if (intent.length === 0) {
        return {
            state: 'unconfigured',
            label: 'Not configured',
            intentCount: 0,
            equippedCount: 0,
            unequippedHosts: [],
            honest: false,
        };
    }

    const equipped = intent.filter((profile) => isHostEquipped(profile));
    const unequippedHosts = intent.filter((profile) => !isHostEquipped(profile)).map((profile) => String(profile.hostId ?? 'unknown'));
    if (equipped.length === 0) {
        return {
            state: 'configured',
            // Deliberately not "ESO Native": nothing on this machine can write to it yet.
            label: `Configured — 0/${intent.length} host reachable`,
            intentCount: intent.length,
            equippedCount: 0,
            unequippedHosts,
            honest: false,
        };
    }
    const state: MemoryChannelState = equipped.length === intent.length ? 'equipped' : 'configured';
    return {
        state,
        label:
            equipped.length === intent.length
                ? `ESO Native — ${equipped.length}/${intent.length} host reachable`
                : `Partially configured — ${equipped.length}/${intent.length} host reachable`,
        intentCount: intent.length,
        equippedCount: equipped.length,
        unequippedHosts,
        honest: state === 'equipped',
    };
}
