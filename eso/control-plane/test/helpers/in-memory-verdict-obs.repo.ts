import { InMemoryRegistryRepo } from './in-memory-registry.repo.js';
import type { RequestStore } from '../../src/modules/requests/request.service.js';
import type { ObservationStore } from '../../src/modules/observations/observation.service.js';

const clone = <T>(value: T): T => (value === undefined ? value : structuredClone(value));

export class InMemoryVerdictObsRepo extends InMemoryRegistryRepo implements RequestStore, ObservationStore {
    turnVerdicts = new Map<string, any>();
    scopeDecisions: any[] = [];
    receipts = new Map<string, any>();
    observations = new Map<string, any[]>();
    
    private searchPath: string | null = null;
    getSearchPath(): string | null { return this.searchPath; }
    async withSearchPath<T>(consumerId: string, fn: (session: any) => Promise<T>): Promise<T> { const prev = this.searchPath; this.searchPath = `c_${consumerId}`; try { return await fn({ searchPath: this.searchPath, tx: this }); } finally { this.searchPath = prev; } }
    evidence = new Map<string, any[]>();
    async appendEvidence(consumerId: string, writes: any[]) {
        const rows = this.evidence.get(consumerId) ?? [];
        const out = writes.map((write) => {
            const existing = rows.find((row) => row.evidence_id === write.evidenceId && row.origin === write.origin);
            if (existing) return { record: clone(existing), created: false };
            const record = { evidence_id: write.evidenceId, origin: write.origin, schema: write.schema, kind: write.kind, occurred_at: write.occurredAt, received_at: write.receivedAt, payload: write.payload, provenance: write.provenance, redaction: write.redaction, content_hash: write.contentHash ?? '', source_hash: write.sourceHash ?? '' };
            rows.push(record); return { record: clone(record), created: true };
        });
        this.evidence.set(consumerId, rows); return out;
    }
    async getEvidence(consumerId: string, id: string, options: any = {}) { return clone((this.evidence.get(consumerId) ?? []).find((row) => row.evidence_id === id && (!options.origin || row.origin === options.origin)) ?? null); }
    async listEvidence(consumerId: string, options: any = {}) { return (this.evidence.get(consumerId) ?? []).filter((row) => !options.origin || row.origin === options.origin).map(clone); }
    async insertTurnVerdict(verdict: any) { if (!this.turnVerdicts.has(verdict.traceId)) this.turnVerdicts.set(verdict.traceId, clone(verdict)); return clone(this.turnVerdicts.get(verdict.traceId)); }
    async getTurnVerdict(consumerId: string, traceId: string) { const row = this.turnVerdicts.get(traceId); return row && row.consumerId === consumerId ? clone(row) : null; }
    async insertScopeDecision(decision: any) { this.scopeDecisions.push(clone(decision)); return clone(decision); }
    async listScopeDecisionsByTrace(consumerId: string, traceId: string) { return this.scopeDecisions.filter((row) => row.consumerId === consumerId && row.traceId === traceId).slice().reverse().sort((a, b) => String(b.at).localeCompare(String(a.at))).map(clone); }
    async insertReceipt(receipt: any) { const existing = [...this.receipts.values()].find((row) => row.receiptId === receipt.receiptId || (row.consumerId === receipt.consumerId && row.traceId === receipt.traceId)); if (existing) return clone(existing); this.receipts.set(receipt.receiptId, clone(receipt)); return clone(receipt); }
    async getReceipt(consumerId: string, receiptId: string) { const row = this.receipts.get(receiptId); return row && row.consumerId === consumerId ? clone(row) : null; }
    async getReceiptByTrace(consumerId: string, traceId: string) { const row = [...this.receipts.values()].find((item) => item.consumerId === consumerId && item.traceId === traceId); return row ? clone(row) : null; }
    async getLastReceipt(consumerId: string) { const rows = [...this.receipts.values()].filter((row) => row.consumerId === consumerId); return rows.length ? clone(rows[rows.length - 1]) : null; }
    async listReceipts(consumerId: string) { return [...this.receipts.values()].filter((row) => row.consumerId === consumerId).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))).map(clone); }
    async insertObservation(consumerId: string, observation: any) {
        const rows = this.observations.get(consumerId) ?? [];
        const existing = rows.find((row) => row.idempotency_key === observation.idempotencyKey);
        if (existing) return { observation: clone(existing), created: false };
        const row = { observation_id: observation.observationId, trace_id: observation.traceId, host_id: observation.hostId, runtime_key: observation.runtimeKey, worker_id: observation.workerId ?? null, event: observation.event, outcome: observation.outcome ?? null, evidence: clone(observation.evidence ?? {}), at: observation.at ?? null, idempotency_key: observation.idempotencyKey, received_at: new Date().toISOString() };
        rows.push(row); this.observations.set(consumerId, rows);
        return { observation: clone(row), created: true };
    }
    async listObservations(consumerId: string, limit = 100) {
        const cap = Math.max(1, Math.min(500, Number(limit) || 100));
        return (this.observations.get(consumerId) ?? []).slice().sort((a, b) => String(b.received_at).localeCompare(String(a.received_at)) || String(b.observation_id).localeCompare(String(a.observation_id))).slice(0, cap).map(clone);
    }
}
