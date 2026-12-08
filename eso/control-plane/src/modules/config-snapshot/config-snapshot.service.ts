import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DEFAULT_POLICIES } from '../boundaries/boundary-policy.service.js';
import { parseWorkerBar } from '../judgment/worker-bar.js';
import { join } from 'node:path';

import { PlatformError } from '../../platform/registry/errors.js';
import { assertConsumerId, type PlatformStore } from '../../platform/registry/store.js';
import type { FlowFileService } from '../flows/flow-file.service.js';
import type { HostRuntimeService } from '../host-runtime/host-runtime.service.js';
import type { WorkerFileService } from '../workers/worker-file.service.js';

/**
 * Read-only config snapshot for a host runtime (P2).
 *
 * One stable document (version = sha256 of the canonical JSON) combines consumer identity, flow,
 * worker config, worker placement, host registry, host bindings, stack version and provider routing.
 * It never contains secrets, tokens, or run/execution state.
 */

export const RUNTIME_KEY_PATTERN = /^[^:\s]+:[^:\s]+$/;

/** Compare an ETag header (raw or quoted, weak prefix allowed). */
export function etagMatches(header: string, version: string): boolean {
    const candidates = String(header || '').split(',').map((item) => item.trim());
    return candidates.some((item) => item.replace(/^W\//, '').replace(/^"|"$/g, '') === version);
}

/** Deterministic JSON: object keys sorted recursively so the hash only changes with content. */
function canonical(value: any): any {
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map((item) => canonical(item));
    if (value && typeof value === 'object') {
        const result: Record<string, any> = {};
        for (const key of Object.keys(value).sort()) result[key] = canonical(value[key]);
        return result;
    }
    return value;
}

export function snapshotVersion(payload: any): string {
    return createHash('sha256').update(JSON.stringify(canonical(payload)), 'utf8').digest('hex');
}

function readConfigFile(root: string): any {
    const file = join(root, '.harness', 'config.json');
    if (!existsSync(file)) return {};
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        return {};
    }
}

function readSettings(config: any): any {
    const settings = config?.profile?.settings ?? config?.settings;
    return settings && typeof settings === 'object' ? settings : {};
}

function readObservation(config: any): any {
    const observation = config?.profile?.observation ?? config?.observation;
    return observation && typeof observation === 'object' ? observation : { consent: false, events: [] };
}

/**
 * Slice 1 (`38` v2.1.0 §3.2) — the JEV block is shipped to the host WHOLE.
 *
 * `baseUrl` / `model` / `apiKeyRef` reach the host through this one pass-through, so filtering to
 * known keys here would silently drop them. `apiKeyRef` is a NAME (`env:TYPESAFE_API_KEY`), never
 * the value: `normalizeJevProfile` rejects any other form, and this function must not be able to
 * introduce one. The secret is resolved host-side by `resolveHostCredential`.
 */
function readJev(config: any): any {
    const jev = config?.profile?.integration?.jev ?? config?.integration?.jev;
    return jev && typeof jev === 'object' ? jev : { mode: 'off' };
}

/**
 * G-35 — the judgment gate is opt-in, and the switch belongs to the consumer's config, not to a flag
 * an orchestrator may forget. Three values, and only one of them can block a turn:
 *
 *   off      the gate is never called (current behaviour everywhere — and the default)
 *   shadow   the gate is called and `sufficiency.evaluated` is recorded, but a verdict never blocks
 *   enforce  a `block` verdict stops the turn before the adapter runs
 *
 * Anything unrecognised, and an absent key, resolve to `off`: a typo must not switch a gate on.
 */
export type JudgmentEnforcement = 'off' | 'shadow' | 'enforce';

/** One requirement as the host needs it: what to look for, where, and how strong the answer must be. */
export interface SnapshotRequirement {
    subject: string;
    asks: string;
    min_basis: string;
    source: string;
    where_hint: string;
}

/**
 * G-35 step 2 — the requirements for one worker, derived **once** and shipped to the host so it can
 * collect answers for exactly what the gate will grade.
 *
 * This is the same shape `deriveDefaultRequirements` produces on the server from `worker.bar`, and
 * it is the *only* source: the "first 20 knowledge docs" branch that used to pad an empty bar was
 * removed, because it turned arbitrary rows into requirements the host never saw (19
 * `UNKNOWN_DECLARED` gaps on a real `fineso` turn). An empty bar yields an empty list — honest.
 */
export function requirementsFromWorkerBar(bar: unknown): SnapshotRequirement[] {
    // Same parser the server grades with (`modules/judgment/worker-bar.ts`), and the same rule:
    // only evidence bars travel to the host. A metric bar is a quality threshold ESO measures on
    // the turn's outcome — shipping it asked the host to collect something that does not exist
    // before the turn runs.
    const seen = new Set<string>();
    const requirements: SnapshotRequirement[] = [];
    for (const entry of parseWorkerBar(bar)) {
        if (entry.kind !== 'evidence') continue;
        if (seen.has(entry.subject)) continue;
        seen.add(entry.subject);
        requirements.push({
            subject: entry.subject,
            asks: entry.subject,
            min_basis: entry.min_basis,
            source: 'bar',
            where_hint: `worker bar (${entry.subject})`,
        });
    }
    return requirements;
}

/**
 * Requirements per worker, keyed by `workerId`. The snapshot is per runtime, not per worker — one
 * document serves every worker the flow may select — so the host picks the entry for the worker it
 * is about to run. A worker with no bar is absent rather than empty-with-a-guess.
 */
export function requirementsByWorker(workers: any[]): Record<string, SnapshotRequirement[]> {
    const byWorker: Record<string, SnapshotRequirement[]> = {};
    for (const worker of Array.isArray(workers) ? workers : []) {
        const id = typeof worker?.id === 'string' ? worker.id.trim() : '';
        if (!id) continue;
        const requirements = requirementsFromWorkerBar(worker?.bar);
        if (requirements.length > 0) byWorker[id] = requirements;
    }
    return byWorker;
}

export function readJudgmentEnforcement(settings: any): JudgmentEnforcement {
    const raw = settings?.judgment?.enforcement;
    return raw === 'shadow' || raw === 'enforce' ? raw : 'off';
}

function readBoundaries(config: any, root: string): any {
    const explicit = config?.profile?.settings?.boundaries?.policies;
    const policies = Array.isArray(explicit) && explicit.length > 0 ? explicit : DEFAULT_POLICIES.map((policy) => ({ ...policy }));
    let grants: any[] = [];
    const grantsPath = join(root, '.harness', 'policy', 'grants.json');
    if (existsSync(grantsPath)) {
        try {
            const parsed = JSON.parse(readFileSync(grantsPath, 'utf8'));
            if (Array.isArray(parsed)) grants = parsed.filter((grant) => !grant.revokedAt);
        } catch {
            grants = [];
        }
    }
    return { policies, grants, enforcement: config?.profile?.settings?.boundaries?.enforcement === 'enforce' ? 'enforce' : 'audit' };
}

/** Map legacy bare hostIds to the first runtimeKey for that host. */
function normalizePlacements(placements: any[], hosts: any[]): any[] {
    const first = new Map<string, string>();
    for (const host of hosts) {
        for (const runtime of host.runtimes ?? []) {
            if (!first.has(host.hostId)) first.set(host.hostId, runtime.runtimeKey ?? `${host.hostId}:${runtime.runtimeId}`);
        }
    }
    const key = (value: string) => (value.includes(':') ? value : first.get(value) ?? value);
    return placements.map((placement) => ({
        ...placement,
        nativeAgent: Object.fromEntries(
            Object.entries(placement.nativeAgent ?? {}).map(([hostId, agent]) => [key(hostId), agent])
        ),
    }));
}

/** Read-only snapshot contract: hostId only; never expose the legacy wire field. */
function normalizeHostBindings(bindings: any[]): any[] {
    return bindings.map((binding) => {
        const { hostPluginId, ...rest } = binding ?? {};
        return { ...rest, hostId: rest.hostId ?? hostPluginId ?? null };
    });
}

export interface ConfigSnapshotStore {
    getConsumer(id: string): any;
    listStackVersions(consumerId: string): any;
}

export class ConfigSnapshotService {
    constructor(
        private readonly store: ConfigSnapshotStore,
        private readonly flowFiles: FlowFileService,
        private readonly workerFiles: WorkerFileService,
        private readonly hostRuntime: HostRuntimeService,
    ) {}

    async get(consumerId: string): Promise<any> {
        const id = assertConsumerId(consumerId);
        const consumer = await this.store.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);
        const [flow, workerConfig, placements, hosts, stackVersions] = await Promise.all([
            this.flowFiles.defaultFlow(id),
            this.workerFiles.read(id),
            this.hostRuntime.listWorkerPlacements(id),
            this.hostRuntime.listHosts(),
            this.store.listStackVersions(id),
        ]);
        const config = consumer.root ? readConfigFile(consumer.root) : {};
        const settings = readSettings(config);
        const observation = readObservation(config);
        const jev = readJev(config);
        const boundaries = readBoundaries(config, consumer.root);
        const activeStack = (stackVersions as any[]).find((version) => version?.status === 'published') ?? null;
        const payload = {
            consumer: {
                id: consumer.id,
                name: consumer.name,
                root: consumer.root,
                sdlcRoot: consumer.sdlcRoot ?? null,
                status: consumer.status,
                version: consumer.version,
                observation,
                jev,
                boundaries,
            },
            flow: flow
                ? {
                    id: flow.id,
                    name: flow.name,
                    version: flow.version,
                    status: 'published',
                    taskType: flow.taskType ?? 'build',
                    nodes: Array.isArray(flow.nodes) ? flow.nodes : [],
                    edges: Array.isArray(flow.edges) ? flow.edges : [],
                }
                : null,
            workers: Array.isArray(workerConfig?.workers) ? workerConfig.workers : [],
            workerPlacement: normalizePlacements(placements.items, hosts.items),
            hosts: hosts.items,
            hostBindings: normalizeHostBindings(settings?.harness?.hostProfiles ?? []),
            stackVersion: activeStack,
            providerRouting: settings?.knowledge?.providers?.routing ?? {},
            // G-35 — resolved here so every host reads the same switch from one document. The CLI
            // may still override it for a single run; this is the default a turn inherits.
            //
            // `requirements` ships the evidence bar per worker so the host collects answers for
            // exactly what the gate will grade. Without it the host guessed (it collected only
            // AGENTS.md) while the server graded against requirements the host never saw.
            judgment: {
                enforcement: readJudgmentEnforcement(settings),
                requirements: requirementsByWorker(Array.isArray(workerConfig?.workers) ? workerConfig.workers : []),
            },
        };
        return {
            version: snapshotVersion(payload),
            generatedAt: new Date().toISOString(),
            ...payload,
        };
    }
}
