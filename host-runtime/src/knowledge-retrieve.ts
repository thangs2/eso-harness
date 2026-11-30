/**
 * G-59 — ask ESO for knowledge relevant to this turn, and size the answer to a budget.
 *
 * The gap is that the host never retrieves anything: the prompt is the config snapshot and nothing
 * else. What this module deliberately does NOT decide is *how many tokens* may enter a prompt —
 * that ceiling is an open operator decision (`qc/GAPS.md:184`, measurement 2 blocked on A/B/C).
 *
 * So the split is:
 *   - plumbing: this client, wired into the prompt (`ESO_RETRIEVE_BUDGET_TOKENS`);
 *   - policy:   the number, defaulting to 0 = off, so nothing changes until an operator says so.
 *
 * Rules that come from the measurements already taken:
 *   - only `tier: 'summary'` ships content (`index` is a table of contents, `body` is a pointer);
 *   - `summary` is truncated server-side at 400 chars per item, so a snippet can be a fragment;
 *   - the budget is counted in the same unit the service uses (`CHARS_PER_TOKEN = 4`), and the
 *     whole block — heading and bullets included — has to fit inside it, otherwise the accounting
 *     is fiction.
 *   - any failure is advisory: the turn proceeds with the prompt it would have had anyway.
 */
import { fetchWithTimeout } from './http-timeout';

/** The service's own convention (`knowledge-retrieval.service.ts:8`); do not invent another. */
export const CHARS_PER_TOKEN = 4;

export const RETRIEVE_BUDGET_ENV = 'ESO_RETRIEVE_BUDGET_TOKENS';

/** Heading that marks the block, so a reader can tell retrieved context from the request itself. */
export const RETRIEVE_BLOCK_HEADING = '## Relevant Knowledge Base Context';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface RetrieveItem {
    doc?: { doc_id?: string; title?: string; path?: string } | null;
    doc_id?: string;
    title?: string;
    path?: string;
    summary?: string | null;
    score?: number;
    truncated?: boolean;
}

export interface RetrieveOptions {
    consumerId: string;
    query: string;
    baseUrl: string;
    token?: string;
    /** Hard ceiling in tokens; must be > 0 for anything to be fetched at all. */
    budgetTokens: number;
    timeoutMs?: number;
    fetchImpl?: FetchLike;
    logger?: (message: string) => void;
}

export interface RetrievedContext {
    /** Ready to append to the prompt; '' when nothing usable arrived. */
    block: string;
    /** Tokens the block actually costs (by the `CHARS_PER_TOKEN` convention). */
    tokens: number;
    /** How many snippets were kept. */
    kept: number;
    /** Set when the attempt failed; the caller keeps its base prompt. */
    warning?: string;
}

/** Default budget: 0 means "do not retrieve", which is the state of every host today. */
export function retrieveBudgetFromEnv(env: Record<string, string | undefined> = process.env): number {
    const raw = Number(env[RETRIEVE_BUDGET_ENV] ?? 0);
    return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0;
}

/** `n tokens` in characters, the convention the retrieval service itself uses. */
export function charsForTokens(tokens: number): number {
    return Math.max(0, Math.trunc(tokens)) * CHARS_PER_TOKEN;
}

function labelOf(item: RetrieveItem): string {
    const title = item.title?.trim() || item.doc?.title?.trim();
    if (title) return title;
    const path = item.path?.trim() || item.doc?.path?.trim();
    if (path) return path;
    return item.doc_id || item.doc?.doc_id || 'untitled';
}

function summaryOf(item: RetrieveItem): string {
    const summary = item.summary?.trim();
    if (summary) return summary;
    return '';
}

/**
 * Turn a retrieval answer into a prompt block that fits `budgetTokens`, or '' if nothing fits.
 *
 * Greedy and deterministic: items are taken in the order the service ranked them, each one is
 * clipped to the room left, and the walk stops as soon as the block would exceed the budget. A
 * fragment is kept only when at least half of it fits — half a sentence of knowledge is worse than
 * a clear "nothing here".
 */
export function buildKnowledgeBlock(items: RetrieveItem[] | null | undefined, budgetTokens: number): RetrievedContext {
    const budgetChars = charsForTokens(budgetTokens);
    if (budgetChars <= 0) return { block: '', tokens: 0, kept: 0 };
    if (!Array.isArray(items) || items.length === 0) return { block: '', tokens: 0, kept: 0 };

    const heading = `${RETRIEVE_BLOCK_HEADING}\n`;
    // Each bullet costs `- [title]: summary\n`, so the title eats part of the budget too.
    let used = heading.length;
    const bullets: string[] = [];
    for (const item of items) {
        const summary = summaryOf(item);
        if (!summary) continue;
        const prefix = `- [${labelOf(item)}]: `;
        const room = budgetChars - used - prefix.length - 1; // 1 for the newline
        if (room < 80) break;
        const text = summary.length <= room ? summary : summary.slice(0, room).replace(/\s+\S*$/, '').trim();
        // A fragment is kept only when at least half of the summary survived. The threshold is
        // measured against the summary, not against the room left: comparing with `room` would
        // drop every short item (a 10-char fact in a 400-char budget is "less than half" of 400).
        if (text.length * 2 < summary.length) break;
        const bullet = `${prefix}${text}`;
        bullets.push(bullet);
        used += bullet.length + 1;
    }
    if (bullets.length === 0) return { block: '', tokens: 0, kept: 0 };
    const block = `${heading}${bullets.join('\n')}`;
    return { block, tokens: Math.ceil(block.length / CHARS_PER_TOKEN), kept: bullets.length };
}

/**
 * Call `/knowledge/retrieve`. Never throws: a failure becomes `{ block: '', warning }` so the turn
 * keeps its base prompt. `budgetTokens <= 0` returns immediately without a network call.
 */
export async function retrieveKnowledge(options: RetrieveOptions): Promise<RetrievedContext> {
    const { consumerId, query, baseUrl, token, budgetTokens } = options;
    if (!Number.isFinite(budgetTokens) || budgetTokens <= 0) return { block: '', tokens: 0, kept: 0 };
    if (!query.trim()) return { block: '', tokens: 0, kept: 0 };
    const logger = options.logger ?? (() => undefined);
    const url = `${baseUrl.replace(/\/+$/, '')}/api/v1/consumers/${encodeURIComponent(consumerId)}/knowledge/retrieve`;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    try {
        const response = await fetchWithTimeout(
            (options.fetchImpl ?? fetch) as FetchLike,
            url,
            {
                method: 'POST',
                headers,
                // `summary` is the only tier that returns content; `body` returns a pointer.
                body: JSON.stringify({ query, tier: 'summary', limit: Math.min(Math.max(1, budgetTokens), 8) }),
            },
            'knowledge retrieve',
            options.timeoutMs
        );
        if (!response.ok) {
            logger(`[warn] knowledge retrieve answered ${response.status}; continuing without it`);
            return { block: '', tokens: 0, kept: 0, warning: `HTTP ${response.status}` };
        }
        const body = (await response.json()) as { items?: RetrieveItem[]; results?: RetrieveItem[] };
        const items = body?.items ?? body?.results ?? [];
        return buildKnowledgeBlock(items, budgetTokens);
    } catch (error) {
        const message = (error as Error)?.message ?? String(error);
        logger(`[warn] knowledge retrieve failed: ${message}; continuing without it`);
        return { block: '', tokens: 0, kept: 0, warning: message };
    }
}
