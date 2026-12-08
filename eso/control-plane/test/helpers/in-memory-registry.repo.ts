import type { RegistryStore } from '../../src/platform/registry/store.js';
import { fail } from '../../src/platform/registry/errors.js';
import { normalizeListWindow } from '../../src/platform/registry/types.js';

const clone = <T>(value: T): T => (value === undefined ? value : structuredClone(value));

export class InMemoryRegistryRepo implements RegistryStore {
    kind = 'pg' as const;
    consumers = new Map<string, any>();
    events: any[] = [];
    schemas = new Set<string>();
    private nextEventId = 1;

    async ensurePlatformSchema(): Promise<void> {}
    async getConsumer(id: string): Promise<any> { return this.consumers.has(id) ? clone(this.consumers.get(id)) : null; }
    async insertConsumer(record: any): Promise<any> {
        if (this.consumers.has(record.id)) fail('CONSUMER_EXISTS');
        this.consumers.set(record.id, clone(record));
        return clone(record);
    }
    async updateConsumer(id: string, patch: any): Promise<any> {
        const current = this.consumers.get(id);
        if (!current) fail('CONSUMER_NOT_FOUND');
        const next = { ...current, ...patch };
        this.consumers.set(id, next);
        return clone(next);
    }
    async setStatus(id: string, status: string, updatedAt?: string): Promise<any> { return this.updateConsumer(id, { status, ...(updatedAt ? { updatedAt } : {}) }); }
    async setMaterializedHash(id: string, hash: string): Promise<any> { return this.updateConsumer(id, { materializedHash: hash }); }
    async removeConsumer(id: string): Promise<void> { this.consumers.delete(id); this.events = this.events.filter((event) => event.consumerId !== id); }
    async listConsumers(options: any = {}): Promise<any[]> {
        const { limit, offset } = normalizeListWindow({ limit: options.limit, offset: options.offset });
        return [...this.consumers.values()]
            .filter((row) => options.includeDeleted || (row.status !== 'deleted' && row.status !== 'purged'))
            .filter((row) => !options.status || row.status === options.status)
            .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
            .slice(offset, offset + limit)
            .map(clone);
    }
    async appendEvent(event: any): Promise<any> { const row = { ...event, id: this.nextEventId++ }; this.events.push(clone(row)); return clone(row); }
    async listEvents(id: string, limit = 100): Promise<any[]> {
        return this.events.filter((event) => event.consumerId === id)
            .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || Number(b.id || 0) - Number(a.id || 0))
            .slice(0, limit).map(clone);
    }
    async schemaExists(id: string): Promise<boolean> { return this.schemas.has(`c_${id}`); }
    async createSchema(id: string): Promise<any> { const schema = `c_${id}`; if (this.schemas.has(schema)) throw new Error(`SCHEMA_EXISTS:${schema}`); this.schemas.add(schema); return schema; }
    async dropSchema(id: string): Promise<void> { this.schemas.delete(`c_${id}`); }
    async transaction<T>(fn: (tx: RegistryStore) => Promise<T>): Promise<T> {
        const consumers = new Map([...this.consumers].map(([k, v]) => [k, clone(v)]));
        const events = clone(this.events); const schemas = new Set(this.schemas); const nextEventId = this.nextEventId;
        try { return await fn(this); } catch (error) { this.consumers = consumers; this.events = events; this.schemas = schemas; this.nextEventId = nextEventId; throw error; }
    }
}
