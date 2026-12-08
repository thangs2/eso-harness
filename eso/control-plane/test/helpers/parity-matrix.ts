import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

export interface RouteEntry {
    method: HttpMethod;
    path: string;
}

export interface ParityCase {
    name: string;
    /** Raw route template, used for inventory coverage; path may be filled. */
    routePath?: string;
    method: HttpMethod;
    path: string;
    auth: 'none' | 'basic' | 'bearer' | 'host';
    body?: unknown;
    headers?: Record<string, string>;
    /** Exact status, or a set. Omit for the generic "not 5xx" coverage probe. */
    expectedStatus?: number | number[];
    assertJson?: boolean;
    stream?: boolean;
    /** Coverage-only: do not execute this mutating/destructive probe. */
    skip?: boolean;
}

export interface ParityTarget {
    baseUrl: string;
    basic: string;
    bearer: string;
    hostToken?: string;
}

export interface ParityResponse {
    status: number;
    headers: Headers;
    text: string;
    json: any;
    contentType: string;
}

/**
 * Fastify's route tree printer uses prefix compression at sibling level
 * (`-snapshot`, `dings`). Rebuild full paths from the indentation stack; the
 * catch-all `*` route (the 5-method `/api/v1/c/:consumer/*` scoped route) is
 * excluded here and tested explicitly because it is not a normal route entry.
 */
export function parseFastifyRouteTree(tree: string): RouteEntry[] {
    const stack: string[] = [];
    const entries: RouteEntry[] = [];
    for (const line of tree.split('\n')) {
        if (!line.trim()) continue;
        const match = line.match(/^((?:[│├└─ ]{4})*)(?:[├└]── )(.+)$/);
        if (!match) throw new Error(`parity: cannot parse route tree line: ${line}`);
        const depth = match[1].length / 4;
        const rest = match[2];
        const routeMatch = rest.match(/^(.*?)\s+\(([^)]+)\)$/);
        if (!routeMatch) throw new Error(`parity: cannot parse route line: ${line}`);
        const rawPath = routeMatch[1].trim();
        const methods = routeMatch[2].split(',').map((value) => value.trim()).filter((value) => value && value !== 'HEAD');
        stack.length = Math.min(stack.length, depth);
        const fullPath = depth === 0 ? rawPath : (stack[depth - 1] ?? '') + rawPath;
        stack[depth] = fullPath;
        if (fullPath === '*') continue;
        for (const method of methods) {
            if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method)) continue;
            entries.push({ method: method as HttpMethod, path: fullPath });
        }
    }
    return entries;
}

export function discoverRouteInventory(app: FastifyInstance): RouteEntry[] {
    return parseFastifyRouteTree(app.printRoutes({ commonPrefix: false }));
}

export function matrixKey(entry: { method: string; path: string; routePath?: string }): string {
    return `${entry.method} ${entry.routePath ?? entry.path}`;
}

export function fillPath(path: string, consumerId: string): string {
    return path
        .replace(':id', consumerId)
        .replace(':consumer', consumerId)
        .replace(':hostId', 'parity-host')
        .replace(':runtimeId', 'parity-runtime')
        .replace(':pluginId', 'parity-plugin')
        .replace(':ruleId', 'parity-rule')
        .replace(':factId', 'parity-fact')
        .replace(':msgId', 'parity-msg')
        .replace(':workerId', 'parity-worker')
        .replace(':flowId', 'parity-flow')
        .replace(':requestId', 'parity-request')
        .replace(':receiptId', 'parity-receipt')
        .replace(':threadId', 'parity-thread')
        .replace(':proposalId', 'parity-proposal')
        .replace(':artifactId', 'parity-artifact')
        .replace(':docId', 'parity-doc')
        .replace(':entryId', 'parity-entry')
        .replace(':grantId', 'parity-grant')
        .replace(':tokenId', 'parity-token')
        .replace(':handoffId', 'parity-handoff')
        .replace(':evidenceId', 'parity-evidence');
}

export async function requestParity(target: ParityTarget, entry: ParityCase): Promise<ParityResponse> {
    const headers: Record<string, string> = { ...(entry.headers ?? {}) };
    if (entry.auth === 'basic') headers.authorization = target.basic;
    if (entry.auth === 'bearer') headers.authorization = target.bearer;
    if (entry.auth === 'host') {
        if (!target.hostToken) throw new Error('parity: host token not seeded');
        headers.authorization = `Bearer ${target.hostToken}`;
    }
    let body: string | undefined;
    if (entry.body !== undefined) {
        headers['content-type'] = headers['content-type'] ?? 'application/json';
        body = JSON.stringify(entry.body);
    }
    const response = await fetch(new URL(entry.path, target.baseUrl), {
        method: entry.method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(4500),
    });
    const text = await response.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return {
        status: response.status,
        headers: response.headers,
        text,
        json,
        contentType: String(response.headers.get('content-type') ?? ''),
    };
}

export function assertCoverage(inventory: RouteEntry[], cases: ParityCase[]): void {
    const expected = new Set(inventory.map(matrixKey));
    const covered = new Set(cases.map(matrixKey));
    const missing = [...expected].filter((key) => !covered.has(key));
    const extra = [...covered].filter((key) => !expected.has(key));
    assert.deepEqual(missing, [], `parity matrix misses: ${missing.join(', ')}`);
    assert.deepEqual(extra, [], `parity matrix has unknown routes: ${extra.join(', ')}`);
}
