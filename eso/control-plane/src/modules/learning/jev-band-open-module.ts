/**
 * Phase 4 — `Learn`, kind `jev_band_open_module` (W-JEV-7's consumer).
 *
 * WHAT THIS IS ALLOWED TO CONCLUDE
 * -------------------------------
 * `28:64` forbids the overconfidence inference: a low-confidence `auto` that failed does NOT prove
 * the threshold is wrong. This module stays strictly weaker. It notices one repeated, purely
 * descriptive fact — "the same module keeps coming back with band `open`" — and turns that into a
 * DOCUMENTATION proposal for an operator. It never edits a threshold, never edits config, and
 * never applies itself:
 *
 *   - band `open` is a measurement, not a diagnosis
 *   - the remedy it proposes is "write down what this module is missing", not "change the gate"
 *   - the proposal is created through `createProposal` (`eso/learn/src/propose.mjs`), so the
 *     existing NO_CLUSTER / NO_REVERT / INVALID_EXPECTED_EFFECT rules apply unchanged
 *
 * `jev_band_recon_mismatch` was deliberately cut from this phase: `recon_plan` is recorded but not
 * yet wired into Step 3, so a mismatch of that kind cannot be produced from real data (`38` §8.3).
 */
import { createProposal } from '../../../../learn/src/propose.mjs';
import { jevOf } from '../requests/request.service.js';
import type { RequestEvent } from '../requests/request.service.js';
import type { Actor } from '../../platform/registry/types.js';

export const JEV_BAND_OPEN_MODULE = 'jev_band_open_module' as const;

/** Minimum number of DISTINCT turns before a module is worth a proposal (`AC-L-1`). */
export const JEV_BAND_OPEN_THRESHOLD = 2;

export interface JevBandOpenRisk {
    risk_kind: typeof JEV_BAND_OPEN_MODULE;
    /** Module + trace: two turns in one module are two distinct risks, never one collapsed risk. */
    risk_id: string;
    module: string;
    traceId: string;
    confidence: number;
    rationale: string;
}

/**
 * The module a turn belongs to.
 *
 * Derived from the files the turn actually touched (`action.recorded` / `decision.recorded`
 * `evidence.files`), because that is evidence the host reported — not a guess from the prompt text.
 * With several top-level directories the lexicographically first wins, which keeps the key
 * deterministic for the same turn set. A turn that touched no files falls back to its worker, and
 * a turn with no worker is `unknown`: an unknown module is still a bucket, and two such turns are
 * still two turns.
 */
export function moduleKeyOf(events: readonly RequestEvent[]): string {
    const files: string[] = [];
    for (const event of events) {
        const reported = event.evidence?.['files'];
        if (Array.isArray(reported)) {
            for (const entry of reported) {
                if (typeof entry === 'string' && entry.trim()) files.push(entry.trim());
            }
        }
    }
    const tops = [...new Set(
        files
            .map((file) => file.replace(/\\/g, '/').replace(/^\.\//, '').split('/')[0])
            .filter((top) => top && top !== '..' && top !== '.'),
    )].sort();
    if (tops.length > 0) return tops[0];
    const worker = events.find((event) => event.workerId)?.workerId;
    return worker ? `worker:${worker}` : 'unknown';
}

/**
 * One risk per turn whose reported band is `open`.
 *
 * Only `open` counts. `confirm` is a deliberate "ask a human", and `auto` is the opposite claim;
 * folding either into this kind would turn a documentation gap into a gate complaint.
 */
export function collectJevBandOpenRisks(
    consumerId: string,
    groups: ReadonlyArray<{ traceEvents: readonly RequestEvent[] }>,
    consumerRoot: string,
): JevBandOpenRisk[] {
    const risks: JevBandOpenRisk[] = [];
    for (const group of groups) {
        if (group.traceEvents.length === 0) continue;
        const jev = jevOf([...group.traceEvents], consumerRoot);
        if (!jev || jev.band !== 'open') continue;
        const module = moduleKeyOf(group.traceEvents);
        const traceId = group.traceEvents[0].traceId;
        risks.push({
            risk_kind: JEV_BAND_OPEN_MODULE,
            risk_id: `${module}:${traceId}`,
            module,
            traceId,
            confidence: typeof jev.confidence === 'number' ? jev.confidence : 0,
            rationale: `band open @ ${jev.confidence ?? 'not captured'} in ${module}`,
        });
    }
    return risks;
}

/** Group the risks by module — a proposal is per module, never across modules (`AC-L-2`). */
export function groupByModule(risks: readonly JevBandOpenRisk[]): Map<string, JevBandOpenRisk[]> {
    const byModule = new Map<string, JevBandOpenRisk[]>();
    for (const risk of risks) {
        if (!byModule.has(risk.module)) byModule.set(risk.module, []);
        byModule.get(risk.module)!.push(risk);
    }
    return byModule;
}

export interface JevBandOpenOutcome {
    module: string;
    risks: number;
    proposal?: Record<string, any>;
    /** `NO_CLUSTER` when the module has fewer than two distinct turns — expected, not an error. */
    skipped?: 'NO_CLUSTER';
}

/**
 * Build the proposal for one module. Throws whatever `createProposal` throws (NO_CLUSTER,
 * NO_REVERT, INVALID_EXPECTED_EFFECT) so the caller sees the real rule rather than a re-implementation.
 *
 * The remedy is documentation, and the revert is the deletion of that documentation: nothing here
 * touches a threshold, a profile or a config file (`AC-L-4`).
 */
export function proposeForModule(
    consumerId: string,
    module: string,
    risks: readonly JevBandOpenRisk[],
    options: { window?: string } = {},
): Record<string, any> {
    const docsTarget = `sdlc/knowledge/${module}.md`;
    return createProposal({
        project: consumerId,
        risk_kind: JEV_BAND_OPEN_MODULE,
        risks: risks.map((risk) => ({
            risk_kind: JEV_BAND_OPEN_MODULE,
            risk_id: risk.risk_id,
            module: risk.module,
            trace_id: risk.traceId,
            confidence: risk.confidence,
        })),
        expected_effect: [
            `Modules with repeated band "open" get a referenced document: add/refresh ${docsTarget} for module "${module}"`,
            `so turns in it can carry evidence the sufficiency gate accepts.`,
            `Measured over ${options.window ?? '30d'} by the share of "${module}" turns whose evidence.jev.band is still "open"`,
            `(GET /api/v1/consumers/:id/observatory/jev-band-summary). Target: that share falls after the document exists.`,
        ].join(' '),
        revert: {
            action: 'delete-module-doc',
            module,
            doc_path: docsTarget,
            note: 'Delete the document added for this module. No code, threshold or profile change is part of this proposal.',
        },
    });
}

/**
 * Discover proposals across every module.
 *
 * A module below the threshold is reported as `skipped: 'NO_CLUSTER'` rather than omitted, so a
 * caller (and a test) can tell "not enough turns yet" apart from "nothing was ever open".
 */
export function discoverJevBandOpenModuleProposals(
    consumerId: string,
    groups: ReadonlyArray<{ traceEvents: readonly RequestEvent[] }>,
    consumerRoot: string,
    options: { window?: string } = {},
): JevBandOpenOutcome[] {
    const risks = collectJevBandOpenRisks(consumerId, groups, consumerRoot);
    const byModule = groupByModule(risks);
    const outcomes: JevBandOpenOutcome[] = [];
    for (const module of [...byModule.keys()].sort()) {
        const moduleRisks = byModule.get(module)!;
        if (moduleRisks.length < JEV_BAND_OPEN_THRESHOLD) {
            outcomes.push({ module, risks: moduleRisks.length, skipped: 'NO_CLUSTER' });
            continue;
        }
        outcomes.push({ module, risks: moduleRisks.length, proposal: proposeForModule(consumerId, module, moduleRisks, options) });
    }
    return outcomes;
}

/** The actor that may persist a proposal: a human, never the model or the runtime (`AC-L-5`). */
export function assertHumanProposer(actor: Actor): void {
    if (actor.kind !== 'operator') {
        const error = new Error('APPLY_FORBIDDEN: only an operator may file a learning proposal');
        (error as any).code = 'APPLY_FORBIDDEN';
        throw error;
    }
}
