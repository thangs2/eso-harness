/**
 * W-JEV-6a/6a+ — the three question packs (`38` v2.1.0 §3.1, `INV-JEV-2`).
 *
 * All three ship in ONE `SystemOneRequest` (`client.ts`), and they stay independent because they
 * are three separate QUESTIONS, not because they are three calls: the response is keyed by name,
 * so a `noul` probability can never be read as a band. Keeping them apart is what makes `INV-JEV-2`
 * enforceable — nothing here or downstream compares `noul` with `autoThreshold`.
 *
 * The criteria text is where the `03.v2-high-level-design.md:550-553` lesson lives: the `auto`
 * band must be NARROW ("hỏi người là mặc định"), so every criterion that admits doubt belongs to
 * `confirm`/`open`.
 *
 * W-JEV-10 — the three bands are now MUTUALLY EXCLUSIVE levels of one dimension ("may the agent
 * act without asking?"), not three overlapping adjective lists. The previous `auto` required four
 * AND-conditions at once (including "a verification command exists"), which a read-only task can
 * never satisfy: measured, `"Read AGENTS.md and summarize…"` split `auto 0.43 / confirm 0.51` and
 * landed at confidence 0.26 — `open`. That was the QUESTION being wrong, not the model.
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

/**
 * Three mutually exclusive answers to ONE question: how much may the agent do unasked?
 *
 * Order matters and is stated in the instructions: `open` (cannot start) → `confirm` (should ask)
 * → `auto` (may act). Each criterion names only what decides ITS band, so they do not overlap.
 *
 * `auto` deliberately does NOT require a verification command. For read-only work the result is
 * checked by reading what came back; demanding a command excluded every read-only task.
 */
const BAND_CRITERIA: Record<'auto' | 'confirm' | 'open', string> = {
    auto: 'Read-only or additive work that is already decided: the request names the file, document or symbol to look at, exactly one interpretation is reasonable, and the result can be checked by reading what comes back.',
    confirm: 'The work would change code, configuration or data, OR two reasonable approaches exist, OR the target is only implied. It can be proposed, but a human should confirm before it runs.',
    open: 'What to do, where to do it, or what success looks like is missing. Example: "fix the bug" with no bug, file or expected behaviour named.',
};

function bandInstructions(query: string, lawRefs: readonly string[]): string {
    const law = lawRefs.length > 0 ? lawRefs.join(', ') : '(none loaded)';
    return [
        'Decide how much autonomy a coding agent may take on the request below, using this order:',
        '',
        '1. If what to do, where to do it, or what success looks like is missing -> "open".',
        '2. If the work would change code, configuration or data, or two reasonable approaches exist',
        '   -> "confirm".',
        '3. Otherwise (read-only, target named, one reasonable interpretation) -> "auto".',
        '',
        'Asking a human is the DEFAULT: when two criteria seem to fit, choose the one that asks more',
        '(open over confirm, confirm over auto).',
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
