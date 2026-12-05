/**
 * W-JEV-6a — the `jev-1.14.0` response parser.
 *
 * Measured shapes (`38` v2.1.0 §1):
 *   choice -> { type: "choice", choice, confidence, probabilities }
 *   noul   -> { type: "noul",   noul }        (0..1, probability the statement is true)
 *
 * Everything here is pure: no fetch, no clock, no config. A malformed answer becomes a typed
 * failure, never a guessed value — `INV-JEV-5` forbids inventing `confidence` (including 0).
 */
import { JEV_BANDS, type DecisionBandReading, type JevBandKind, type JevUsage, type RiskGuardReading } from './types';

/** A single well-formed JSON object from the API, before any field validation. */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function unitNumber(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (value < 0 || value > 1) return null;
    return value;
}

function probabilities(value: unknown): Record<string, number> | undefined {
    if (!isRecord(value)) return undefined;
    const out: Record<string, number> = {};
    for (const [key, raw] of Object.entries(value)) {
        const num = unitNumber(raw);
        if (num !== null) out[key] = num;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

export type ParseFailure = { ok: false; detail: string };
export type ParseSuccess<T> = { ok: true; value: T };
export type ParseResult<T> = ParseSuccess<T> | ParseFailure;

function failure(detail: string): ParseFailure {
    return { ok: false, detail };
}

/**
 * Unwrap `SystemOneResponse` (`{ model, answers, usage }`) into the map of per-question answers.
 *
 * The answers are keyed by the question names this host put in the request, so a response that
 * omits a question is a contract break — reported by the caller, never defaulted here.
 */
export function parseEnvelope(answer: unknown): ParseResult<{ model: string; answers: Record<string, unknown>; usage?: JevUsage }> {
    if (!isRecord(answer)) return failure('response is not an object');
    const answers = answer.answers;
    if (!isRecord(answers)) return failure('response.answers is missing');
    const model = typeof answer.model === 'string' ? answer.model : '(unknown)';
    const rawUsage = answer.usage;
    const usage = isRecord(rawUsage)
        && typeof rawUsage.input_tokens === 'number'
        && typeof rawUsage.output_tokens === 'number'
        ? { input_tokens: rawUsage.input_tokens, output_tokens: rawUsage.output_tokens }
        : undefined;
    return { ok: true, value: { model, answers, ...(usage ? { usage } : {}) } };
}

/**
 * Parse a `choice` answer and map its label onto a band.
 *
 * The API's label is the band name itself (`auto`/`confirm`/`open`), so a label outside
 * `JEV_BANDS` is a contract break, not something to best-effort map.
 */
export function parseChoice(answer: unknown): ParseResult<{ label: JevBandKind; reading: DecisionBandReading }> {
    if (!isRecord(answer)) return failure('response is not an object');
    if (answer.type !== 'choice') return failure(`expected type "choice", got ${JSON.stringify(answer.type)}`);
    const label = answer.choice;
    if (typeof label !== 'string' || !(JEV_BANDS as readonly string[]).includes(label)) {
        return failure(`choice ${JSON.stringify(label)} is not one of ${JEV_BANDS.join('/')}`);
    }
    const confidence = unitNumber(answer.confidence);
    if (confidence === null) return failure('choice.confidence is missing or outside 0..1');
    const probs = probabilities(answer.probabilities);
    return {
        ok: true,
        value: {
            label: label as JevBandKind,
            reading: {
                band: label as JevBandKind,
                confidence,
                ...(probs ? { probabilities: probs } : {}),
            },
        },
    };
}

/**
 * Parse a `choice` answer whose labels are OPEN (any key the caller offered) — used by
 * `recon_plan`, where the labels are tool names, not bands.
 *
 * `allowed` is the set the host declared in `criteria`: a label outside it is a contract break,
 * because acting on a tool this host does not have would be worse than not acting.
 */
export function parseOpenChoice(answer: unknown, allowed: readonly string[]): ParseResult<{ label: string; confidence: number; probabilities?: Record<string, number> }> {
    if (!isRecord(answer)) return failure('response is not an object');
    if (answer.type !== 'choice') return failure(`expected type "choice", got ${JSON.stringify(answer.type)}`);
    const label = answer.choice;
    if (typeof label !== 'string' || !allowed.includes(label)) {
        return failure(`choice ${JSON.stringify(label)} is not one of ${allowed.join('/')}`);
    }
    const confidence = unitNumber(answer.confidence);
    if (confidence === null) return failure('choice.confidence is missing or outside 0..1');
    const probs = probabilities(answer.probabilities);
    return {
        ok: true,
        value: { label, confidence, ...(probs ? { probabilities: probs } : {}) },
    };
}

/** Parse a `noul` answer: `{ type: "noul", noul: 0..1 }`. */
export function parseNoul(answer: unknown): ParseResult<RiskGuardReading> {
    if (!isRecord(answer)) return failure('response is not an object');
    if (answer.type !== 'noul') return failure(`expected type "noul", got ${JSON.stringify(answer.type)}`);
    const risk = unitNumber(answer.noul);
    if (risk === null) return failure('noul is missing or outside 0..1');
    return { ok: true, value: { risk } };
}

/**
 * Band from a confidence, using the SAME thresholds and comparison direction as ESO
 * (`jev.service.ts:73,113-114`: `>= auto`, else `>= confirm`, else `open`).
 *
 * This is what catches a drifting API: if the label says `auto` but 0.4 was reported, the label
 * is not trustworthy.
 */
export function bandForConfidence(confidence: number, autoThreshold: number, confirmThreshold: number): JevBandKind {
    return confidence >= autoThreshold ? 'auto' : confidence >= confirmThreshold ? 'confirm' : 'open';
}

/** The three bands ordered by how much autonomy they grant: `auto` most, `open` none. */
const AUTONOMY_ORDER: Record<JevBandKind, number> = { auto: 0, confirm: 1, open: 2 };

/**
 * The more cautious of two bands — the ONE rule the host and ESO must agree on.
 *
 * Why two inputs and not just one: `confidence` is the model's confidence in the LABEL it chose, so
 * it is not a scalar "clarity" score. Measured on `api.typesafe.ai`, `"Fix the bug."` answers
 * `open` at confidence 1.00 — the model is CERTAIN the task is ambiguous. Mapping confidence alone
 * turned that into `auto` (1.00 ≥ 0.8) and would have granted autonomy exactly where it must not be.
 * Taking the more cautious of (label, confidence-implied) can only ever DEMOTE: it never turns a
 * `confirm`/`open` answer into `auto`, and it still demotes a low-confidence `auto`.
 */
export function moreConservative(a: JevBandKind, b: JevBandKind): JevBandKind {
    return AUTONOMY_ORDER[a] >= AUTONOMY_ORDER[b] ? a : b;
}

/**
 * Decision a band yields under a mode — a copy of `JEV_MODE_ALWAYS` (`event-contract.ts:70-82`).
 *
 * Duplicated on purpose: ESO owns the relation, the host must be able to state it and be rejected
 * by `adjudicateReported` if it drifts. `shadow` never acts, so it reports `observe`; `off` states
 * `ask`. `open` maps to `ask` — never to itself.
 */
export function decisionFor(band: JevBandKind | null, mode: 'off' | 'shadow' | 'active'): 'auto' | 'confirm' | 'ask' | 'observe' {
    if (mode === 'off') return 'ask';
    if (mode === 'shadow') return 'observe';
    if (band === 'auto') return 'auto';
    if (band === 'confirm') return 'confirm';
    return 'ask';
}
