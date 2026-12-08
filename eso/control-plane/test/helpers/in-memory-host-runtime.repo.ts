import { InMemoryVerdictObsRepo } from './in-memory-verdict-obs.repo.js';

const clone = <T>(value: T): T => (value === undefined ? value : structuredClone(value));

export class InMemoryHostRuntimeRepo extends InMemoryVerdictObsRepo {
    hosts = new Map<string, any>();
    hostRuntimes = new Map<string, any>();
    hostTokens = new Map<string, any>();
    stackVersions = new Map<string, any[]>();
    workerHostPolicies = new Map<string, any>();

    async listHosts() { return [...this.hosts.values()].sort((a, b) => String(a.host_id).localeCompare(String(b.host_id))).map(clone); }
    async getHost(id: string) { return this.hosts.has(id) ? clone(this.hosts.get(id)) : null; }
    async upsertHost(host: any) { const key = String(host.hostId); const now = new Date().toISOString(); const row = { host_id: key, host_type: host.hostType, label: host.label ?? key, created_at: this.hosts.get(key)?.created_at ?? now, updated_at: now }; this.hosts.set(key, row); return clone(row); }
    async listHostRuntimes() { return [...this.hostRuntimes.values()].sort((a, b) => `${a.host_id}:${a.runtime_id}`.localeCompare(`${b.host_id}:${b.runtime_id}`)).map(clone); }
    async getHostRuntime(hostId: string, runtimeId: string) { return this.hostRuntimes.has(`${hostId}:${runtimeId}`) ? clone(this.hostRuntimes.get(`${hostId}:${runtimeId}`)) : null; }
    async upsertHostRuntime(runtime: any) { const key = `${runtime.hostId}:${runtime.runtimeId}`; const current = this.hostRuntimes.get(key); const now = new Date().toISOString(); const row = { host_id: runtime.hostId, runtime_id: runtime.runtimeId, runtime_kind: runtime.runtimeKind, models: clone(runtime.models || []), default_model: runtime.defaultModel || '', lead_eligible: Boolean(runtime.leadEligible), health: runtime.health || current?.health || 'unknown', last_heartbeat: current?.last_heartbeat ?? null, remote_url: runtime.remoteUrl ?? null, model_tiers: clone(runtime.modelTiers ?? current?.model_tiers ?? {}), created_at: current?.created_at ?? now, updated_at: now }; this.hostRuntimes.set(key, row); return clone(row); }
    async heartbeatHostRuntime(hostId: string, runtimeId: string, patch: any) { const key = `${hostId}:${runtimeId}`; const current = this.hostRuntimes.get(key); if (!current) return null; const now = new Date().toISOString(); const row = { ...current, health: patch.health || current.health, models: patch.models ? clone(patch.models) : current.models, default_model: patch.defaultModel !== undefined ? patch.defaultModel : current.default_model, model_tiers: patch.modelTiers !== undefined ? clone(patch.modelTiers) : current.model_tiers, last_heartbeat: now, updated_at: now }; this.hostRuntimes.set(key, row); return clone(row); }
    async createHostToken(token: any) { const now = new Date().toISOString(); const row = { token_id: token.tokenId, host_id: token.hostId, runtime_id: token.runtimeId, consumer_id: token.consumerId, role: 'host', token_hash: token.tokenHash, created_at: token.createdAt ?? now, last_used_at: null, revoked_at: null }; this.hostTokens.set(row.token_id, row); return clone(row); }
    async getHostTokenByHash(hash: string) { const row = [...this.hostTokens.values()].find((token) => token.token_hash === hash); return row ? clone(row) : null; }
    async touchHostToken(id: string) { const row = this.hostTokens.get(id); if (!row) return null; row.last_used_at = new Date().toISOString(); return clone(row); }
    async revokeHostToken(hostId: string, runtimeId: string, id: string) { const row = this.hostTokens.get(id); if (!row || row.host_id !== hostId || row.runtime_id !== runtimeId || row.revoked_at) return null; row.revoked_at = new Date().toISOString(); return clone(row); }
    async listStackVersions(id: string) { return clone(this.stackVersions.get(id) || []).sort((a: any, b: any) => b.version - a.version); }
    async replaceStackVersions(id: string, versions: any[]) { this.stackVersions.set(id, clone(versions).sort((a: any, b: any) => a.version - b.version)); return true; }
    async listWorkerHostPolicies(consumerId: string) { return [...this.workerHostPolicies.values()].filter((row) => row.consumer_id === consumerId).map(clone); }
    async upsertWorkerHostPolicy(consumerId: string, workerId: string, policy: any) { const row = { consumer_id: consumerId, worker_id: workerId, ...clone(policy) }; this.workerHostPolicies.set(`${consumerId}:${workerId}`, row); return clone(row); }
    async knowledgeWorker(consumerId: string, workerId: string) { return this.workerHostPolicies.get(`${consumerId}:${workerId}`) ?? null; }
    async pruneObservations(consumerId: string, before: string) { const cutoff = Date.parse(before); const rows = this.observations.get(consumerId) ?? []; const kept = rows.filter((row) => Date.parse(row.at) >= cutoff); this.observations.set(consumerId, kept); return rows.length - kept.length; }
}
