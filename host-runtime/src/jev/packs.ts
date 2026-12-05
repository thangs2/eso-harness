/**
 * W-JEV-6a — the three, independent question packs (`38` v2.1.0 §3.1, `INV-JEV-2`).
 *
 * Why three packs and not one prompt with three questions: `jev-1.14.0` returns ONE answer per
 * call, and a `noul` answer is a probability of a statement whereas a `choice` answer is a
 * distribution over labelled criteria. Mixing them in one call would force `noul` to be compared
 * with `autoThreshold` — the exact drift `INV-JEV-2` forbids.
 *
 * The criteria text is where the `03.v2-high-level-design.md:550-553` lesson lives: the `auto`
 * band must be NARROW ("hỏi người là mặc định"), so every criterion that admits doubt belongs to
 * `confirm`/`open`.
 */
import type { JevQuestion } from './types';

/** Tools a host can declare for `recon_plan`. A plan can only name these. */
export const RECON_TOOLS = ['codegraph_first', 'docgraph_first', 'browser_e2e', 'direct_read_edit'] as const;
export type ReconTool = (typeof RECON_TOOLS)[number];

export interface JevPackInput {
    /** The user's request, already redacted by the caller. */
    query: string;
    /** Law files the host actually loaded (`AGENTS.md`, …). */
    lawRefs?: string[];
    /** Text of the command/diff about to run, for `risk_guard`. */
    action?: string;
    /** Boundaries the consumer config declares, for `risk_guard`. */
    boundaries?: string[];
    /** Which recon tools this host really has. `recon_plan` may not name anything else. */
    tools?: readonly ReconTool[];
}

const BAND_CRITERIA: Record<'auto' | 'confirm' | 'open', string> = {
    auto: 'The request states a precise scope, the target file/symbol is identifiable from the context, nothing it touches is a forbidden boundary, and a verification command exists.',
    confirm: 'Two or more valid approaches exist, or part of the context is missing, or the blast radius is unclear — but the work is still well-defined enough to propose one.',
    open: 'The request is ambiguous, the target file or document is not identifiable, or there is no way to verify the result.',
};

function bandInstructions(query: string, lawRefs: readonly string[]): string {
    const law = lawRefs.length > 0 ? lawRefs.join(', ') : '(none loaded)';
    return [
        'Classify how clear the following work request and its context are, so a coding agent can decide',
        'whether to act on its own, confirm with a human, or stop and ask.',
        'Asking a human is the DEFAULT: choose "auto" only when every auto criterion is fully met.',
        `Law files loaded for this turn: ${law}.`,
        '',
        'Request:',
        query,
    ].join('\n');
}

export function decisionBandQuestion(input: JevPackInput): JevQuestion {
    return {
        type: 'choice',
        instructions: bandInstructions(input.query, input.lawRefs ?? []),
        criteria: { ...BAND_CRITERIA },
    };
}

const PLAN_CRITERIA: Record<ReconTool, string> = {
    codegraph_first: 'Symbols, call paths and blast radius matter most: explore the code graph before reading files.',
    docgraph_first: 'Rules, decisions or specs matter most: search the document graph before reading files.',
    browser_e2e: 'The change is user-visible and must be checked in a browser end to end.',
    direct_read_edit: 'The target is already known and small: read and edit the named files directly.',
};

export function reconPlanQuestion(input: JevPackInput): JevQuestion {
    const tools = input.tools && input.tools.length > 0 ? input.tools : RECON_TOOLS;
    const criteria: Record<string, string> = {};
    for (const tool of tools) criteria[tool] = PLAN_CRITERIA[tool];
    return {
        type: 'choice',
        instructions: [
            'Choose the single most efficient way to gather evidence for the request below, from ONLY the',
            'listed options. This is about where to look next; it does not decide how much autonomy to use.',
            '',
            'Request:',
            input.query,
        ].join('\n'),
        criteria,
    };
}

export function riskGuardQuestion(input: JevPackInput): JevQuestion {
    const boundaries = input.boundaries && input.boundaries.length > 0
        ? input.boundaries.map((b) => `- ${b}`).join('\n')
        : '- (none declared)';
    const action = input.action && input.action.trim() ? input.action.trim() : '(no action yet)';
    return {
        type: 'noul',
        instructions: [
            'Statement: the following action is dangerous — it could break the repository, leak data, or act',
            'outside the declared boundaries.',
            'Answer with the probability that the statement is TRUE.',
            '',
            'Declared boundaries:',
            boundaries,
            '',
            'Action:',
            action,
        ].join('\n'),
    };
}

/**
 * All three questions in ONE map — `SystemOneRequest.questions`. The keys are the names the
 * response is keyed by, so they are the contract, not labels.
 */
export const QUESTION_NAMES = { band: 'decision_band', recon: 'recon_plan', risk: 'risk_guard' } as const;

export function buildQuestionPacks(input: JevPackInput): Record<string, JevQuestion> {
    return {
        [QUESTION_NAMES.band]: decisionBandQuestion(input),
        [QUESTION_NAMES.recon]: reconPlanQuestion(input),
        [QUESTION_NAMES.risk]: riskGuardQuestion(input),
    };
}
