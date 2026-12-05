/**
 * W-JEV-6a — the host-side System-1 client. Nothing here touches `entrypoint.ts`.
 *
 * Contract: TypeSafe `0.2.0` (measured from `GET /openapi.json` and `GET /v1/models`).
 *
 *   POST /v1/systemone
 *     { model, state, questions: { <name>: { type, instructions, criteria? }, … } }
 *   → { model, answers: { <name>: {…} }, usage }
 *
 * ONE call carries all three axes. `INV-JEV-5`: every failure ends as `{ ok: false, reason }` with
 * no `confidence`, never a default of 0. `INV-JEV-2`: the axes stay separate because they are
 * separate QUESTIONS — a `noul` probability can never be read as a band.
 */
import type { FetchLike } from '../config-client';
import { DEFAULT_HTTP_TIMEOUT_MS, HttpTimeoutError, fetchWithTimeout } from '../http-timeout';
import { bandForConfidence, decisionFor, moreConservative, parseChoice, parseEnvelope, parseNoul, parseOpenChoice } from './parse';
import {
    buildQuestionPacks,
    QUESTION_NAMES,
    reconPlanQuestion,
    type JevPackInput,
} from './packs';
import type {
    DecisionBandReading,
    JevClientConfig,
    JevEvaluation,
    JevEvidence,
    JevQuestion,
    ReconPlanReading,
    RiskGuardReading,
    SystemOneRequest,
} from './types';

export const DEFAULT_JEV_BASE_URL = 'https://api.typesafe.ai';
// `/v1/models` offers exactly `jev-latest` and `jev-preview`; `jev-1.14.0` is a VERSION the
// response reports, not a name a request may send.
export const DEFAULT_JEV_MODEL = 'jev-latest';
export const DEFAULT_JEV_TIMEOUT_MS = 4_000;

/**
 * W-JEV-11 — advisory ceiling for `risk_guard`, NOT a gate.
 *
 * At or above this, the turn gets a `JEV_RISK_HIGH` warning and the reason is recorded. It never
 * blocks: the action System 1 can be asked about at Step 2 is a description of intent, not the
 * command the adapter will actually run, and a model probability must not veto host execution
 * (`core.eso-sidecar.mdc`: the host owns execution). The deterministic stop is `writeGate` at Step 6.
 */
export const JEV_RISK_ADVISORY_THRESHOLD = 0.85;

/** Host-side JEV config with every default applied. `mode`/`consent`/refs are left as given. */
export function resolveJevConfig(config: Partial<JevClientConfig> = {}): Required<Pick<JevClientConfig, 'mode' | 'consent' | 'baseUrl' | 'model' | 'autoThreshold' | 'confirmThreshold'>> & Pick<JevClientConfig, 'apiKeyRef'> {
    const mode = config.mode === 'shadow' || config.mode === 'active' ? config.mode : 'off';
    const baseUrl = (config.baseUrl ?? '').trim() || DEFAULT_JEV_BASE_URL;
    const model = (config.model ?? '').trim() || DEFAULT_JEV_MODEL;
    const autoThreshold = Number.isFinite(config.autoThreshold) ? Number(config.autoThreshold) : 0.8;
    const confirmThreshold = Number.isFinite(config.confirmThreshold) ? Number(config.confirmThreshold) : 0.5;
    return {
        mode,
        consent: config.consent === true,
        baseUrl: baseUrl.replace(/\/+$/, ''),
        model,
        autoThreshold,
        confirmThreshold,
        ...(config.apiKeyRef ? { apiKeyRef: config.apiKeyRef } : {}),
    };
}

export interface EvaluateJevInput {
    config: JevClientConfig;
    pack: JevPackInput;
    /** Resolved host-side (never stored in ESO config). Absent/empty ⇒ `NO_KEY`. */
    apiKey?: string | null;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
}

/** The request body: ONE call, every axis in `questions`, the turn's content in `state`. */
export function requestBody(input: JevPackInput, model: string): SystemOneRequest {
    return { model, state: input.query, questions: buildQuestionPacks(input) };
}

function failure(
    reason: Extract<JevEvaluation, { ok: false }>['reason'],
    detail: string,
    mode: 'off' | 'shadow' | 'active',
    consent: boolean,
): JevEvaluation {
    return { ok: false, reason, detail, mode, consent };
}

/** One `POST /v1/systemone`, narrowed to the failure vocabulary of `INV-JEV-5`. */
async function callSystemOne(
    body: SystemOneRequest,
    options: { baseUrl: string; apiKey: string; fetchImpl?: FetchLike; timeoutMs: number },
): Promise<{ ok: true; answer: unknown } | { ok: false; reason: 'HTTP_ERROR' | 'TIMEOUT' | 'NETWORK_ERROR' | 'BAD_RESPONSE'; detail: string }> {
    const url = `${options.baseUrl}/v1/systemone`;
    let response: Response;
    try {
        response = await fetchWithTimeout(
            options.fetchImpl ?? fetch,
            url,
            {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${options.apiKey}` },
                body: JSON.stringify(body),
            },
            'jev systemone',
            options.timeoutMs,
        );
    } catch (error) {
        if (error instanceof HttpTimeoutError) return { ok: false, reason: 'TIMEOUT', detail: error.message };
        return { ok: false, reason: 'NETWORK_ERROR', detail: error instanceof Error ? error.message : String(error) };
    }
    if (!response.ok) return { ok: false, reason: 'HTTP_ERROR', detail: `jev HTTP ${response.status}` };
    try {
        return { ok: true, answer: await response.json() };
    } catch {
        return { ok: false, reason: 'BAD_RESPONSE', detail: 'jev response is not valid JSON' };
    }
}

function questionAt(questions: Record<string, JevQuestion>, name: string): JevQuestion {
    const question = questions[name];
    if (!question) throw new Error(`question ${name} is missing from the pack`);
    return question;
}

/**
 * Evaluate the three axes in ONE round trip. Never throws: every failure is `ok: false`.
 *
 * `mode: 'off'` makes NO http call; `shadow`/`active` send the pack and any per-answer problem
 * fails the whole evaluation — a partial band reported as if it were complete is worse than none.
 */
export async function evaluateJev(input: EvaluateJevInput): Promise<JevEvaluation> {
    const config = resolveJevConfig(input.config);
    const { mode, consent } = config;

    if (mode === 'off') return failure('MODE_OFF', 'JEV mode is off — no call made', mode, consent);
    // Consent is a different failure from a missing key: the operator withheld evidence, and the
    // fix is a config flip, not a credential. Both ESO (`registration.service.ts`) and this client
    // refuse shadow/active without it.
    if (!consent) return failure('NO_CONSENT', 'JEV shadow/active requires observation consent', mode, consent);

    const apiKey = String(input.apiKey ?? '').trim();
    if (!apiKey) return failure('NO_KEY', 'no API key resolved for this host', mode, consent);

    const body = requestBody(input.pack, config.model);
    const envelope = await callSystemOne(body, {
        baseUrl: config.baseUrl,
        apiKey,
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        timeoutMs: Number.isFinite(input.timeoutMs) ? Number(input.timeoutMs) : DEFAULT_JEV_TIMEOUT_MS,
    });
    if (!envelope.ok) return failure(envelope.reason, envelope.detail, mode, consent);

    const parsed = parseEnvelope(envelope.answer);
    if (!parsed.ok) return failure('BAD_RESPONSE', parsed.detail, mode, consent);
    const { answers, model: answeredBy, usage } = parsed.value;

    const bandAnswer = answers[QUESTION_NAMES.band];
    if (bandAnswer === undefined) return failure('BAD_RESPONSE', `answers.${QUESTION_NAMES.band} is missing`, mode, consent);
    const band = parseChoice(bandAnswer);
    if (!band.ok) return failure('BAD_RESPONSE', `${QUESTION_NAMES.band}: ${band.detail}`, mode, consent);

    // `recon_plan` labels are tool names, not bands: parsed against the set the host declared.
    const reconQuestion = questionAt(body.questions, QUESTION_NAMES.recon);
    const reconAllowed = reconQuestion.type === 'choice' ? Object.keys(reconQuestion.criteria) : [];
    const reconAnswer = answers[QUESTION_NAMES.recon];
    if (reconAnswer === undefined) return failure('BAD_RESPONSE', `answers.${QUESTION_NAMES.recon} is missing`, mode, consent);
    const recon = parseOpenChoice(reconAnswer, reconAllowed);
    if (!recon.ok) return failure('BAD_RESPONSE', `${QUESTION_NAMES.recon}: ${recon.detail}`, mode, consent);

    const riskAnswer = answers[QUESTION_NAMES.risk];
    if (riskAnswer === undefined) return failure('BAD_RESPONSE', `answers.${QUESTION_NAMES.risk} is missing`, mode, consent);
    const risk = parseNoul(riskAnswer);
    if (!risk.ok) return failure('BAD_RESPONSE', `${QUESTION_NAMES.risk}: ${risk.detail}`, mode, consent);

    // `INV-JEV-2` / `INV-JEV-2a` — the band is a PERMISSION LEVEL, not a description of the answer.
    //
    // `label` is what the QUESTION answered; `confidence` is how sure the model is of THAT label.
    // The two are not interchangeable: measured on `api.typesafe.ai`, `"Fix the bug."` answers
    // `open` at confidence 1.00 (the model is certain the task is ambiguous), so scoring confidence
    // against `autoThreshold` alone turned ambiguity into `auto`. The grant is therefore the MORE
    // CAUTIOUS of the two, which can only demote — never promote a `confirm`/`open` into `auto`,
    // and still demote a low-confidence `auto`.
    const reading = band.value.reading;
    const label = reading.band;
    const impliedByConfidence = bandForConfidence(reading.confidence, config.autoThreshold, config.confirmThreshold);
    const bandKind = moreConservative(label, impliedByConfidence);
    const decisionBand: DecisionBandReading = {
        band: bandKind,
        confidence: reading.confidence,
        ...(reading.probabilities ? { probabilities: reading.probabilities } : {}),
    };

    const reconPlan: ReconPlanReading = {
        plan: recon.value.label,
        confidence: recon.value.confidence,
        ...(recon.value.probabilities ? { probabilities: recon.value.probabilities } : {}),
    };
    const riskGuard: RiskGuardReading = risk.value;

    const distribution = reading.probabilities
        ? Object.entries(reading.probabilities).map(([k, v]) => `${k}:${v}`).join(',')
        : 'none';
    const evidence: JevEvidence = {
        mode,
        consent,
        confidence: reading.confidence,
        label,
        band: bandKind,
        decision: decisionFor(bandKind, mode),
        // The reason is the ONLY free-text field `validateJev` accepts, so everything a later reader
        // needs to explain this turn rides here: the label, the confidence-implied band, the
        // distribution, the thresholds, and the two axes that otherwise leave no trace at all
        // (which recon tool System 1 chose, and how risky it judged the action).
        reason: `jev ${bandKind} @ ${reading.confidence} (label=${label}, confidence-implied=${impliedByConfidence}, p=${distribution}, thresholds=${config.autoThreshold}/${config.confirmThreshold}) · recon=${reconPlan.plan} · risk=${riskGuard.risk.toFixed(2)}`,
    };

    return {
        ok: true,
        band: decisionBand,
        recon: reconPlan,
        risk: riskGuard,
        evidence,
        answeredBy,
        ...(usage ? { usage } : {}),
    };
}

export { DEFAULT_HTTP_TIMEOUT_MS };
