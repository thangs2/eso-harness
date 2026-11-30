/**
 * F-12 / REQ-20 — memory native của ESO.
 *
 * A fact is written as `proposed`; only a human approval makes it `approved` and readable as
 * durable knowledge (BR-05). The store is injected, so the service is storage-agnostic: the
 * in-memory store below is the test/embedded adapter, a DB/schema adapter can implement the same
 * `MemoryFactStore` contract.
 *
 * AC: sdlc/06.analysis/02.ac/AC-20.md · SCN: sdlc/06.analysis/03.scn/SCN-20.md
 */
import { randomUUID } from 'node:crypto';

import { applyDecision, type ApprovalStamp, type KnowledgeStatus } from '../../common/approval/approval.js';
import { fail } from '../../platform/registry/errors.js';
import { assertConsumerId } from '../../platform/registry/store.js';
import type { Actor } from '../../platform/registry/types.js';

export type MemoryStatus = KnowledgeStatus;

/** E-1 — the same type axis agentmemory keeps; a kind is queryable, not a blob. */
export type MemoryFactType = 'fact' | 'decision' | 'preference' | 'pattern' | 'bug' | 'workflow';

/** Whether a fact is in play at all — independent of who signed it. */
export type MemoryLifecycle = 'active' | 'retired';

/** Who signed it. `agent` is working memory; `human` is committed, audit-grade knowledge. */
export type MemoryAuthority = 'agent' | 'human';

/**
 * Kinds that orient the system. An agent may record that it *saw* something (`fact`, `preference`,
 * `pattern`, `bug`, `workflow`), but it may not mint an architecture decision or a governing
 * workflow into live knowledge — those wait for a human signature (operator ruling 2026-11-30).
 */
const GATED_TYPES: ReadonlySet<MemoryFactType> = new Set<MemoryFactType>(['decision', 'workflow']);
const MEMORY_TYPES: readonly MemoryFactType[] = ['fact', 'decision', 'preference', 'pattern', 'bug', 'workflow'];

export function isGatedType(type: MemoryFactType): boolean {
    return GATED_TYPES.has(type);
}

export interface MemoryFactInput {
    /** Stable lookup key (optional). */
    key?: string | null;
    text: string;
    /** Non-empty by BR-16 — a fact without a source cannot be recorded. */
    source: string;
    /** Consumer / role / domain scope (O-F12b is still open; opaque string here). */
    scope?: string | null;
    /** E-1 — defaults to `fact`. */
    type?: MemoryFactType;
    title?: string | null;
    /** E-1 — keywords used for recall, not full-text only. */
    concepts?: string[];
    /** E-1 — the files this fact talks about (memory ↔ code anchor). */
    files?: string[];
    /** E-1 — which sessions produced it. */
    sessionIds?: string[];
    /** E-1 — 0..1; a year-old fact must not weigh the same as a fresh one. */
    strength?: number;
    /**
     * Replay guard. A host that buffers a write (offline outbox) resends it with the same key;
     * the store answers with the fact already recorded instead of creating a duplicate. Optional:
     * a caller that omits it gets an ordinary insert, exactly as before.
     */
    idempotencyKey?: string | null;
}

export interface MemoryFact extends ApprovalStamp {
    id: string;
    consumerId: string;
    key: string | null;
    text: string;
    source: string;
    scope: string | null;
    // E-1 dimensions.
    type: MemoryFactType;
    title: string | null;
    version: number;
    isLatest: boolean;
    concepts: string[];
    files: string[];
    sessionIds: string[];
    strength: number;
    // The four ruling columns (2026-11-30). `status` stays the signature only.
    lifecycle: MemoryLifecycle;
    authority: MemoryAuthority;
    gated: boolean;
    /** Present when the caller supplied one; the store deduplicates on it. */
    idempotencyKey: string | null;
}

export interface MemoryFactFilter {
    status?: MemoryStatus;
    scope?: string | null;
    lifecycle?: MemoryLifecycle;
    latestOnly?: boolean;
    type?: MemoryFactType;
}

export interface MemoryReadOptions {
    scope?: string | null;
    /** Default `true` — a superseded version is history, not working memory. */
    latestOnly?: boolean;
}

export interface MemoryReadResult {
    consumerId: string;
    /**
     * The facts this channel selected, each keeping its `source`, `authority` and `status` so a
     * reader can always tell human-signed knowledge from agent-derived observation.
     *
     * `read` returns approved facts only (the audit channel). `working` returns everything in
     * play and filters on `lifecycle = active`, which a rejection always clears.
     */
    facts: MemoryFact[];
}

/** Storage contract — mirrors `PlatformStore`: async methods, no persistence assumptions. */
export interface MemoryFactStore {
    /**
     * Idempotent on `fact.idempotencyKey`: inserting an already-recorded key never creates a second
     * row — it resolves to the fact that carries it and says `created: false`.
     */
    insert(fact: MemoryFact): Promise<{ fact: MemoryFact; created: boolean }>;
    get(consumerId: string, factId: string): Promise<MemoryFact | null>;
    save(fact: MemoryFact): Promise<void>;
    list(consumerId: string, filter?: MemoryFactFilter): Promise<MemoryFact[]>;
}

function clone<T>(value: T): T {
    return structuredClone(value);
}

function factKey(consumerId: string, factId: string): string {
    return `${consumerId}:${factId}`;
}

/** In-memory adapter (the `MemoryPlatformStore` equivalent for memory facts). */
export class InMemoryMemoryFactStore implements MemoryFactStore {
    private readonly facts = new Map<string, MemoryFact>();

    async insert(fact: MemoryFact): Promise<{ fact: MemoryFact; created: boolean }> {
        const key = factKey(fact.consumerId, fact.id);
        if (this.facts.has(key)) fail('INVALID_STATE', `memory fact ${fact.id} already exists`);
        if (fact.idempotencyKey) {
            const duplicate = [...this.facts.values()].find(
                (item) => item.consumerId === fact.consumerId && item.idempotencyKey === fact.idempotencyKey
            );
            if (duplicate) return { fact: clone(duplicate), created: false };
        }
        this.facts.set(key, clone(fact));
        return { fact: clone(fact), created: true };
    }

    async get(consumerId: string, factId: string): Promise<MemoryFact | null> {
        const fact = this.facts.get(factKey(consumerId, factId));
        return fact ? clone(fact) : null;
    }

    async save(fact: MemoryFact): Promise<void> {
        // `createdAt` is the record's birth and the ordering key, so it must survive an approval.
        // `applyDecision` spreads the timestamp of the *decision* into `createdAt` (it returns
        // `{...record}` with `status/approvedAt`, and callers historically rebuilt the stamp), so the
        // store re-reads what it already has instead of trusting the incoming value.
        const existing = this.facts.get(factKey(fact.consumerId, fact.id));
        this.facts.set(factKey(fact.consumerId, fact.id), clone(existing ? { ...fact, createdAt: existing.createdAt } : fact));
    }

    async list(consumerId: string, filter: MemoryFactFilter = {}): Promise<MemoryFact[]> {
        return [...this.facts.values()]
            .filter((fact) => fact.consumerId === consumerId)
            .filter((fact) => (filter.status ? fact.status === filter.status : true))
            .filter((fact) => (filter.scope !== undefined ? fact.scope === filter.scope : true))
            .filter((fact) => (filter.lifecycle ? fact.lifecycle === filter.lifecycle : true))
            .filter((fact) => (filter.latestOnly ? fact.isLatest : true))
            .filter((fact) => (filter.type ? fact.type === filter.type : true))
            // (created_at, id) — the total order the SQL adapter also uses (G-30).
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
            .map((fact) => clone(fact));
    }
}

function requiredText(value: unknown, field: string): string {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) fail('INVALID_STATE', `${field} is required`);
    return text;
}

/**
 * Who to credit in `createdBy`. For a host actor the host token's id (`ht-…`) says nothing, so the
 * host/runtime pair is used instead — that is the fact an auditor needs when asking "which machine
 * wrote this?" (G-78).
 */
function actorLabel(actor: Actor | undefined): string {
    // `Actor.kind` is 'operator' | 'machine' | 'system'; the control plane also hands this method a
    // `HostActor` (kind 'host', with host/runtime ids), so the shape is widened locally rather than
    // teaching the registry type about a transport concern.
    const candidate = actor as unknown as
        | (Actor & { hostId?: string; runtimeId?: string })
        | undefined;
    if (candidate && (candidate as { kind: string }).kind === 'host' && candidate.hostId && candidate.runtimeId) {
        return `${candidate.hostId}:${candidate.runtimeId}`;
    }
    return candidate?.label || (candidate as { kind?: string } | undefined)?.kind || 'unknown';
}

function optionalText(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function textList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
}

/** E-1 `type` — an unknown kind is a caller error, not something to guess at. */
function resolveType(value: unknown): MemoryFactType {
    if (value === undefined || value === null) return 'fact';
    if (typeof value === 'string' && (MEMORY_TYPES as readonly string[]).includes(value)) {
        return value as MemoryFactType;
    }
    fail('INVALID_STATE', `unknown memory type: ${String(value)}`);
}

/** E-1 `strength` — 0..1, default full strength; out-of-range is a caller error. */
function resolveStrength(value: unknown): number {
    if (value === undefined || value === null) return 1;
    const strength = Number(value);
    if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
        fail('INVALID_STATE', `memory strength must be within 0..1: ${String(value)}`);
    }
    return strength;
}

export class MemoryService {
    constructor(private readonly store: MemoryFactStore) {}

    /**
     * AC-20-1 — a new fact is recorded as `status: 'proposed'` and is **not** readable through
     * `read` (the audit channel) until a human approves it. That contract is unchanged.
     *
     * What is new (operator ruling 2026-11-30): a fact is *in play* from creation when its kind is
     * not gated. `decision` and `workflow` would orient the system, so they start `retired` and
     * only a human approval makes them `active`. `authority` follows the signature, not the
     * lifecycle: an agent-written fact is `agent` until a human approves it.
     */
    async propose(consumerId: string, input: MemoryFactInput, actor: Actor): Promise<MemoryFact> {
        const id = assertConsumerId(consumerId);
        const type = resolveType(input?.type);
        const gated = isGatedType(type);
        // Only the operator credential signs. A host token is a machine identity (G-78) even though
        // it is issued by an operator, so it must never be stamped `human`.
        const createsSignature = actor?.kind === 'operator' && !gated;
        const fact: MemoryFact = {
            id: randomUUID(),
            consumerId: id,
            key: typeof input?.key === 'string' && input.key.trim() ? input.key.trim() : null,
            text: requiredText(input?.text, 'fact text'),
            source: requiredText(input?.source, 'fact source'),
            scope: typeof input?.scope === 'string' && input.scope.trim() ? input.scope.trim() : null,
            status: 'proposed',
            createdBy: actorLabel(actor),
            createdAt: new Date().toISOString(),
            approvedBy: null,
            approvedAt: null,
            rejectedBy: null,
            rejectedAt: null,
            rejectReason: null,
            type,
            title: optionalText(input?.title),
            version: 1,
            isLatest: true,
            concepts: textList(input?.concepts),
            files: textList(input?.files),
            sessionIds: textList(input?.sessionIds),
            strength: resolveStrength(input?.strength),
            lifecycle: gated ? 'retired' : 'active',
            authority: createsSignature ? 'human' : 'agent',
            gated,
            idempotencyKey: optionalText(input?.idempotencyKey),
        };
        const stored = await this.store.insert(fact);
        // A replay returns the fact recorded earlier, whatever decision has happened to it since.
        return stored.fact;
    }

    /**
     * AC-20-2 — only a human operator moves `proposed → approved`; `applyDecision` is untouched.
     * The approval is also what makes a gated fact usable and upgrades its authority.
     */
    async approve(consumerId: string, factId: string, actor: Actor): Promise<MemoryFact> {
        const fact = await this.requireFact(consumerId, factId);
        const decided = applyDecision(fact, 'approve', actor, new Date().toISOString());
        const approved: MemoryFact = { ...decided, authority: 'human', lifecycle: 'active' };
        await this.store.save(approved);
        return approved;
    }

    /** Human rejection keeps the record for audit but never makes it durable. */
    async reject(consumerId: string, factId: string, actor: Actor, reason?: string): Promise<MemoryFact> {
        const fact = await this.requireFact(consumerId, factId);
        const decided = applyDecision(fact, 'reject', actor, new Date().toISOString(), reason ?? null);
        const rejected: MemoryFact = { ...decided, lifecycle: 'retired' };
        await this.store.save(rejected);
        return rejected;
    }

    async get(consumerId: string, factId: string): Promise<MemoryFact | null> {
        const id = assertConsumerId(consumerId);
        return this.store.get(id, factId);
    }

    /** All facts, any status — the proposal/audit view. */
    async list(consumerId: string, filter: MemoryFactFilter = {}): Promise<MemoryFact[]> {
        const id = assertConsumerId(consumerId);
        return this.store.list(id, filter);
    }

    /**
     * Durable knowledge — the audit channel, and its contract is unchanged: only facts a human
     * approved, latest version only. Every entry carries `approvedBy`/`approvedAt` (AC-20-2).
     * A consumer of `read` may keep assuming "what comes out of here was signed by a human".
     */
    async read(consumerId: string, options: MemoryReadOptions = {}): Promise<MemoryReadResult> {
        const id = assertConsumerId(consumerId);
        const facts = await this.store.list(id, {
            status: 'approved',
            latestOnly: options.latestOnly ?? true,
            ...(options.scope !== undefined ? { scope: options.scope } : {}),
        });
        return { consumerId: id, facts };
    }

    /**
     * Working memory — the runtime channel (operator ruling 2026-11-30, option 3).
     *
     * Separate from `read` on purpose: an agent needs what it just learned without waiting for a
     * human, and `read`'s audit promise must not weaken to provide it. This returns every fact in
     * play (`lifecycle = 'active'`, latest version), including `status: 'proposed'` entries whose
     * `authority` is `agent`. Gated kinds (`decision`, `workflow`) only appear after approval,
     * because approval is the only thing that activates them; rejected facts never appear.
     *
     * A caller that must not act on unsigned knowledge filters `authority === 'human'`.
     */
    async working(consumerId: string, options: MemoryReadOptions = {}): Promise<MemoryReadResult> {
        const id = assertConsumerId(consumerId);
        const facts = await this.store.list(id, {
            lifecycle: 'active',
            latestOnly: options.latestOnly ?? true,
            ...(options.scope !== undefined ? { scope: options.scope } : {}),
        });
        return { consumerId: id, facts };
    }

    /** FRD F-12 §3 — demanding durable use of an unapproved fact is `NEEDS_APPROVAL`. */
    async requireApproved(consumerId: string, factId: string): Promise<MemoryFact> {
        const fact = await this.requireFact(consumerId, factId);
        if (fact.status !== 'approved') {
            fail('NEEDS_APPROVAL', `memory fact ${fact.id} is ${fact.status}; durable use requires human approval`);
        }
        return fact;
    }

    private async requireFact(consumerId: string, factId: string): Promise<MemoryFact> {
        const id = assertConsumerId(consumerId);
        const fact = await this.store.get(id, factId);
        if (!fact) fail('INVALID_STATE', `memory fact not found: ${factId}`);
        return fact;
    }
}
