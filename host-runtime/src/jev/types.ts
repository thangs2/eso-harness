/**
 * W-JEV-6a — types for the host-side System-1 (TypeSafe JEV) client.
 *
 * Three INDEPENDENT axes (`38` v2.1.0 §3.1, `INV-JEV-2`):
 *
 *   decision_band  `choice` { auto, confirm, open }  -> the ONLY source of `confidence` / `band`
 *   recon_plan     `choice` (which_tools / which_surface) -> hints for the host's next step; never band
 *   risk_guard     `noul` p(dangerous)                -> a blocking gate only; never compared to a threshold
 *
 * The bands use the same vocabulary as ESO's `JEV_BANDS` (`event-contract.ts:38-39`), while the
 * DECISION vocabulary is `JEV_DECISIONS` (`:44`) = `auto | confirm | ask | observe`. `open` is a
 * band and must never be produced as a decision.
 */

export const JEV_BANDS = ['auto', 'confirm', 'open'] as const;
export type JevBandKind = (typeof JEV_BANDS)[number];

export const JEV_MODE_OFF = 'off' as const;

/** Mirrors ESO's `JEV_MODES`; only `shadow`/`active` call out. */
export type JevModeKind = 'off' | 'shadow' | 'active';

/** The host's parse of what System 1 answered, before any model / contract step. */
export interface DecisionBandReading {
    band: JevBandKind;
    confidence: number;
    probabilities?: Record<string, number>;
    reason?: string;
}

export interface ReconPlanReading {
    plan: string;
    confidence: number;
    probabilities?: Record<string, number>;
}

export interface RiskGuardReading {
    /** p(dangerous), 0..1. Never compared to `autoThreshold`. */
    risk: number;
}

/**
 * One question in a `SystemOneRequest.questions` map (OpenAPI TypeSafe 0.2.0).
 *
 * `choice` requires `criteria` (the choice names); `noul` takes optional `criteria` describing
 * what counts as a yes / no. The KEY in the map — not a field — is the question's name, and the
 * response is keyed by that same name.
 */
export type JevQuestion =
    | { type: 'choice'; instructions: string; criteria: Record<string, string> }
    | { type: 'noul'; instructions: string; criteria?: { true?: string; false?: string } };

/**
 * `INV-JEV-5` — three ways the call can end with no confidence, and one way it can end with one.
 *
 *   ok: true   -> every reading present; `evidence` is what a later turn may report
 *   ok: false  -> `not captured`; `reason` says why and NOTHING may be reported (not even 0)
 *
 * `evidence` is already in the shape ESO validates in `evidence.jev` (`event-contract.ts:47-55`),
 * which is why `decision` is a `JevDecisionKind` and never a band.
 */
export type JevDecisionKind = 'auto' | 'confirm' | 'ask' | 'observe';

export interface JevEvidence {
    mode: JevModeKind;
    consent: boolean;
    confidence: number;
    /**
     * The band the QUESTION answered (`choice`), kept as reported.
     *
     * `band` below is the band the host GRANTS, which is never more permissive than this label.
     * ESO re-derives the expected band from `label` + `confidence`, so a host that inflates `band`
     * is caught by `adjudicateReported` instead of being believed.
     */
    label?: JevBandKind;
    band: JevBandKind;
    decision: JevDecisionKind;
    reason?: string;
}

export type JevFailureReason =
    | 'NO_KEY'
    | 'NO_CONSENT'
    | 'MODE_OFF'
    | 'HTTP_ERROR'
    | 'TIMEOUT'
    | 'NETWORK_ERROR'
    | 'BAD_RESPONSE';

export type JevEvaluation =
    | {
          ok: true;
          band: DecisionBandReading;
          recon: ReconPlanReading;
          risk: RiskGuardReading;
          evidence: JevEvidence;
          /** `model` the API reports (usually the resolved version), plus token usage. */
          answeredBy: string;
          usage?: JevUsage;
      }
    | {
          ok: false;
          reason: JevFailureReason;
          detail: string;
          /** Present only when the mode/consent were known; absent when we never decided to call. */
          mode: JevModeKind;
          consent: boolean;
      };

/** The whole request: ONE call carries every question (`state` is the content they refer to). */
export interface SystemOneRequest {
    model: string;
    state: string;
    questions: Record<string, JevQuestion>;
}

/** Token accounting the API returns; carried through so a turn can report its own cost. */
export interface JevUsage {
    input_tokens: number;
    output_tokens: number;
}

/** Config the client needs. A later slice feeds this from `SnapshotConsumer.jev`. */
export interface JevClientConfig {
    mode: JevModeKind;
    consent: boolean;
    baseUrl?: string;
    model?: string;
    apiKeyRef?: string;
    autoThreshold?: number;
    confirmThreshold?: number;
}
