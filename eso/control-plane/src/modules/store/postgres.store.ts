/**
 * Postgres adapters for the two stores that used to be `Map`-only (G-74).
 *
 * `InMemoryMemoryFactStore` / `InMemoryTransferStore` stay as the test/embedded adapters. These
 * implement the same contracts over the consumer schema (`c_<consumerId>`), so a restart no longer
 * erases memory facts or transfer proposals.
 *
 * Everything goes through `ScopedDb.withConsumer`: the schema is resolved from the consumer id and
 * `search_path` is set inside a transaction, so a caller-supplied string never becomes SQL.
 *
 * Ordering is pinned to `(created_at, id)` — the same total order `InMemoryMemoryFactStore` and
 * `InMemoryTransferStore` already produce — because "the latest row" readers compare the two
 * stores against each other (the G-30 lesson).
 *
 * DDL: `sql/memory.bootstrap.sql`, applied by `ensureMemorySchema`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type {
    MemoryFact,
    MemoryFactFilter,
    MemoryFactStore,
    MemoryFactType,
    MemoryLifecycle,
    MemoryAuthority,
    MemoryStatus,
} from '../memory/memory.service.js';
import type {
    KnowledgeEntry,
    KnowledgeEntryFilter,
    TransferProposal,
    TransferProposalFilter,
    TransferStore,
} from '../transfer/transfer.service.js';
import type { ScopedDb } from '../../common/db/isolation.js';

const MEMORY_DDL_FILE = fileURLToPath(new URL('../../../sql/memory.bootstrap.sql', import.meta.url));

/**
 * Split the bootstrap file into statements. Mirrors `PgPlatformStore.ensureKnowledgeSchema`:
 * `--` comment lines are stripped, and a statement ends at `;` followed by end-of-line.
 */
export function splitSqlStatements(source: string): string[] {
    return source
        .split(/;\s*(?:\r?\n|$)/)
        .map((item) => item.split('\n').filter((line) => !line.trim().startsWith('--')).join('\n').trim())
        .filter(Boolean);
}

/**
 * Apply `memory.bootstrap.sql` to a consumer schema. Idempotent (`CREATE ... IF NOT EXISTS`), so it
 * runs at control-plane start next to `ensureKnowledgeSchema` — an existing consumer created before
 * G-74 would otherwise never see these tables.
 *
 * The DDL is applied on the same transaction-scoped connection the stores use, so it cannot leak
 * `search_path` into a pooled connection.
 */
export async function ensureMemorySchema(db: ScopedDb, consumerId: string): Promise<void> {
    const statements = memorySchemaStatements();
    await db.withConsumer(consumerId, async (session) => {
        if (!session.query) throw new Error('MEMORY_SCHEMA_REQUIRES_SCOPED_QUERY');
        for (const statement of statements) await session.query(statement);
    });
}

type Row = Record<string, unknown>;

/**
 * `jsonb` arrays come back as a JS array from the SQL driver; the element type is not guaranteed, and a
 * legacy `text[]` row (written before the switch) arrives as `{a,b}`. Both shapes collapse to
 * `string[]` here. `text[]` was the first choice and had to go: the old SQL driver binds a JS array parameter
 * as `x,y`, which Postgres rejects as a malformed array literal.
 */
function textArray(value: unknown): string[] {
    if (Array.isArray(value)) return value.map((item) => String(item));
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            if (Array.isArray(parsed)) return parsed.map((item) => String(item));
        } catch {
            // not JSON — fall through to the `{a,b}` form
        }
        if (value.startsWith('{')) {
            return value.replace(/^\{|\}$/g, '').split(',').map((item) => item.trim()).filter(Boolean);
        }
    }
    return [];
}

function iso(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return value.toISOString();
    return new Date(String(value)).toISOString();
}

function text(value: unknown): string | null {
    return value === null || value === undefined ? null : String(value);
}

function toMemoryFact(row: Row): MemoryFact {
    return {
        id: String(row.fact_id),
        consumerId: String(row.consumer_id),
        key: text(row.fact_key),
        text: String(row.fact_text),
        source: String(row.source),
        scope: text(row.scope),
        status: String(row.status) as MemoryStatus,
        createdBy: String(row.created_by),
        createdAt: iso(row.created_at) as string,
        approvedBy: text(row.approved_by),
        approvedAt: iso(row.approved_at),
        rejectedBy: text(row.rejected_by),
        rejectedAt: iso(row.rejected_at),
        rejectReason: text(row.reject_reason),
        type: String(row.memory_type) as MemoryFactType,
        title: text(row.title),
        version: Number(row.version ?? 1),
        isLatest: row.is_latest !== false,
        concepts: textArray(row.concepts),
        files: textArray(row.files),
        sessionIds: textArray(row.session_ids),
        strength: Number(row.strength ?? 1),
        lifecycle: String(row.lifecycle) as MemoryLifecycle,
        authority: String(row.authority) as MemoryAuthority,
        gated: row.gated === true,
        idempotencyKey: text(row.idempotency_key),
    };
}

function toTransferProposal(row: Row): TransferProposal {
    return {
        id: String(row.proposal_id),
        consumerId: String(row.consumer_id),
        from: String(row.from_kb),
        to: String(row.to_kb),
        kind: String(row.kind),
        content: String(row.content),
        source: text(row.source),
        status: String(row.status) as TransferProposal['status'],
        createdBy: String(row.created_by),
        createdAt: iso(row.created_at) as string,
        approvedBy: text(row.approved_by),
        approvedAt: iso(row.approved_at),
        rejectedBy: text(row.rejected_by),
        rejectedAt: iso(row.rejected_at),
        rejectReason: text(row.reject_reason),
        entryId: text(row.entry_id),
    };
}

function toKnowledgeEntry(row: Row): KnowledgeEntry {
    return {
        id: String(row.entry_id),
        consumerId: String(row.consumer_id),
        from: String(row.from_kb),
        to: String(row.to_kb),
        kind: String(row.kind),
        content: String(row.content),
        source: String(row.source),
        transferId: String(row.transfer_id),
        approvedBy: text(row.approved_by),
        approvedAt: iso(row.approved_at),
    };
}

/** The statement that creates the three tables. Shared by the two adapters' schema helpers. */
export function memorySchemaStatements(): string[] {
    return splitSqlStatements(readFileSync(MEMORY_DDL_FILE, 'utf8'));
}

/**
 * Memory facts in Postgres. `fact_id` is globally unique per schema, so `get` does not need the
 * consumer in the key — but the row still carries `consumer_id` so the list filter stays honest.
 */
export class SqlMemoryFactStore implements MemoryFactStore {
    constructor(private readonly db: ScopedDb) {}

    private async run<T>(consumerId: string, fn: (query: (sql: string, params?: unknown[]) => Promise<Row[]>) => Promise<T>): Promise<T> {
        return this.db.withConsumer(consumerId, (session) => fn((sql, params) => session.query(sql, params) as Promise<Row[]>));
    }

    async insert(fact: MemoryFact): Promise<{ fact: MemoryFact; created: boolean }> {
        return this.run(fact.consumerId, async (q) => {
            // Same shape as `insertObservation`: let the unique index decide, then read back. A
            // replay returns the fact recorded earlier — never a second row.
            const inserted = await q(
                `INSERT INTO memory_fact
                 (fact_id, consumer_id, fact_key, fact_text, source, scope, status, created_by, created_at,
                  approved_by, approved_at, rejected_by, rejected_at, reject_reason,
                  memory_type, title, version, is_latest, concepts, files, session_ids, strength,
                  lifecycle, authority, gated, idempotency_key)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
                         $15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
                 ON CONFLICT (consumer_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
                 RETURNING *`,
                [
                    fact.id, fact.consumerId, fact.key, fact.text, fact.source, fact.scope, fact.status,
                    fact.createdBy, fact.createdAt,
                    fact.approvedBy ?? null, fact.approvedAt ?? null,
                    fact.rejectedBy ?? null, fact.rejectedAt ?? null, fact.rejectReason ?? null,
                    fact.type, fact.title, fact.version, fact.isLatest,
                    JSON.stringify(fact.concepts), JSON.stringify(fact.files), JSON.stringify(fact.sessionIds),
                    fact.strength,
                    fact.lifecycle, fact.authority, fact.gated, fact.idempotencyKey,
                ]
            );
            if (inserted.length > 0) return { fact: toMemoryFact(inserted[0]), created: true };
            const existing = await q(
                `SELECT * FROM memory_fact WHERE consumer_id=$1 AND idempotency_key=$2`,
                [fact.consumerId, fact.idempotencyKey]
            );
            if (existing.length > 0) return { fact: toMemoryFact(existing[0]), created: false };
            // ON CONFLICT only fires on the idempotency key; reaching here means the same fact_id
            // exists, which is a caller bug rather than a replay.
            throw new Error(`MEMORY_FACT_ID_EXISTS:${fact.id}`);
        });
    }

    async get(consumerId: string, factId: string): Promise<MemoryFact | null> {
        return this.run(consumerId, async (q) => {
            const rows = await q(`SELECT * FROM memory_fact WHERE consumer_id=$1 AND fact_id=$2`, [consumerId, factId]);
            return rows.length > 0 ? toMemoryFact(rows[0]) : null;
        });
    }

    async save(fact: MemoryFact): Promise<void> {
        await this.run(fact.consumerId, async (q) => {
            // `save` is the post-decision write: signature + the authority/lifecycle it upgrades.
            // `created_at` is deliberately not in the SET list — it is the record's birth and the
            // ordering key, so a decision must never move it (the in-memory adapter does the same).
            await q(
                `UPDATE memory_fact SET
                   status=$3, approved_by=$4, approved_at=$5, rejected_by=$6, rejected_at=$7,
                   reject_reason=$8, authority=$9, lifecycle=$10
                 WHERE consumer_id=$1 AND fact_id=$2`,
                [
                    fact.consumerId, fact.id, fact.status,
                    fact.approvedBy ?? null, fact.approvedAt ?? null,
                    fact.rejectedBy ?? null, fact.rejectedAt ?? null, fact.rejectReason ?? null,
                    fact.authority, fact.lifecycle,
                ]
            );
        });
    }

    async list(consumerId: string, filter: MemoryFactFilter = {}): Promise<MemoryFact[]> {
        return this.run(consumerId, async (q) => {
            const params: unknown[] = [consumerId];
            const where = ['consumer_id=$1'];
            if (filter.status) {
                params.push(filter.status);
                where.push(`status=$${params.length}`);
            }
            if (filter.scope !== undefined) {
                params.push(filter.scope);
                where.push(`scope IS NOT DISTINCT FROM $${params.length}`);
            }
            if (filter.lifecycle) {
                params.push(filter.lifecycle);
                where.push(`lifecycle=$${params.length}`);
            }
            if (filter.latestOnly) where.push('is_latest = true');
            if (filter.type) {
                params.push(filter.type);
                where.push(`memory_type=$${params.length}`);
            }
            const rows = await q(
                `SELECT * FROM memory_fact WHERE ${where.join(' AND ')} ORDER BY created_at ASC, fact_id ASC`,
                params
            );
            return rows.map(toMemoryFact);
        });
    }
}

/** Transfer proposals + destination entries in Postgres. */
export class SqlTransferStore implements TransferStore {
    constructor(private readonly db: ScopedDb) {}

    private async run<T>(consumerId: string, fn: (query: (sql: string, params?: unknown[]) => Promise<Row[]>) => Promise<T>): Promise<T> {
        return this.db.withConsumer(consumerId, (session) => fn((sql, params) => session.query(sql, params) as Promise<Row[]>));
    }

    async insertProposal(proposal: TransferProposal): Promise<void> {
        await this.run(proposal.consumerId, async (q) => {
            await q(
                `INSERT INTO transfer_proposal
                 (proposal_id, consumer_id, from_kb, to_kb, kind, content, source, status, created_by, created_at,
                  approved_by, approved_at, rejected_by, rejected_at, reject_reason, entry_id)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
                [
                    proposal.id, proposal.consumerId, proposal.from, proposal.to, proposal.kind,
                    proposal.content, proposal.source, proposal.status, proposal.createdBy, proposal.createdAt,
                    proposal.approvedBy ?? null, proposal.approvedAt ?? null,
                    proposal.rejectedBy ?? null, proposal.rejectedAt ?? null, proposal.rejectReason ?? null,
                    proposal.entryId ?? null,
                ]
            );
        });
    }

    async getProposal(consumerId: string, proposalId: string): Promise<TransferProposal | null> {
        return this.run(consumerId, async (q) => {
            const rows = await q(`SELECT * FROM transfer_proposal WHERE consumer_id=$1 AND proposal_id=$2`, [consumerId, proposalId]);
            return rows.length > 0 ? toTransferProposal(rows[0]) : null;
        });
    }

    async saveProposal(proposal: TransferProposal): Promise<void> {
        await this.run(proposal.consumerId, async (q) => {
            await q(
                `UPDATE transfer_proposal SET
                   status=$3, approved_by=$4, approved_at=$5, rejected_by=$6, rejected_at=$7,
                   reject_reason=$8, entry_id=$9
                 WHERE consumer_id=$1 AND proposal_id=$2`,
                [
                    proposal.consumerId, proposal.id, proposal.status,
                    proposal.approvedBy ?? null, proposal.approvedAt ?? null,
                    proposal.rejectedBy ?? null, proposal.rejectedAt ?? null,
                    proposal.rejectReason ?? null, proposal.entryId ?? null,
                ]
            );
        });
    }

    async listProposals(consumerId: string, filter: TransferProposalFilter = {}): Promise<TransferProposal[]> {
        return this.run(consumerId, async (q) => {
            const params: unknown[] = [consumerId];
            const where = ['consumer_id=$1'];
            if (filter.status) {
                params.push(filter.status);
                where.push(`status=$${params.length}`);
            }
            if (filter.to) {
                params.push(filter.to);
                where.push(`to_kb=$${params.length}`);
            }
            const rows = await q(
                `SELECT * FROM transfer_proposal WHERE ${where.join(' AND ')} ORDER BY created_at ASC, proposal_id ASC`,
                params
            );
            return rows.map(toTransferProposal);
        });
    }

    async insertEntry(entry: KnowledgeEntry): Promise<void> {
        await this.run(entry.consumerId, async (q) => {
            await q(
                `INSERT INTO knowledge_entry
                 (entry_id, consumer_id, from_kb, to_kb, kind, content, source, transfer_id, approved_by, approved_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                [
                    entry.id, entry.consumerId, entry.from, entry.to, entry.kind, entry.content,
                    entry.source, entry.transferId, entry.approvedBy ?? null, entry.approvedAt ?? null,
                ]
            );
        });
    }

    async listEntries(consumerId: string, filter: KnowledgeEntryFilter = {}): Promise<KnowledgeEntry[]> {
        return this.run(consumerId, async (q) => {
            const params: unknown[] = [consumerId];
            const where = ['consumer_id=$1'];
            if (filter.to) {
                params.push(filter.to);
                where.push(`to_kb=$${params.length}`);
            }
            const rows = await q(
                `SELECT * FROM knowledge_entry WHERE ${where.join(' AND ')} ORDER BY COALESCE(approved_at, 'epoch'::timestamptz) ASC, entry_id ASC`,
                params
            );
            return rows.map(toKnowledgeEntry);
        });
    }
}
