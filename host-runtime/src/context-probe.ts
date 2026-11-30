/**
 * A1 — the probe that decides whether the empirical context measurement (option A, `qc/GAPS.md`
 * G-59) is possible at all, before anything spends tokens on it.
 *
 * The question it answers is narrow on purpose: **does a model tell us when its prompt was cut?**
 * A haystack probe only measures a breaking point if the truncation is observable. If the model
 * silently drops the tail, or refuses the request, or never echoes the needles, then "grew the
 * prompt until something happened" produces a number that looks measured and means nothing — and
 * the honest outcome is to report `unknown` and fall back to option B.
 *
 * Design:
 *   - two unique needles, one at the very START of the prompt and one at the very END;
 *   - the model is asked to echo both;
 *   - `both` ⇒ this size survived · `start-only` ⇒ the tail was cut (observable, measurable) ·
 *     `neither` ⇒ refused or cut from the front · `unavailable` ⇒ nothing ran (no binary, blocked).
 *
 * `classifyNeedleProbe` is pure, so the classification is tested without a model. The spawn half
 * only ever runs when a caller asks for it.
 */

export type NeedleVerdict = 'both' | 'start-only' | 'end-only' | 'neither' | 'unknown' | 'unavailable' | 'error';

export interface NeedleProbeResult {
    size: number;
    verdict: NeedleVerdict;
    /** Set when nothing usable came back; the verdict alone would hide why. */
    detail?: string;
}

/** Unique, unguessable tokens so a model cannot conjure them from context. */
export function makeNeedles(random: () => string = () => crypto.randomUUID().slice(0, 12)): { start: string; end: string } {
    // Hex only: the needle is echoed back and compared verbatim, so it must not contain anything a
    // caller's regex, shell or model would normalise (dashes in a UUID slice were enough to break a
    // `[a-z0-9]+` match and make every probe read as `neither`).
    // Fixed width (12) matters: a variable-length needle makes "did it survive" depend on a length
    // that changes between runs. A short seed is padded rather than accepted.
    const hex = (value: string) =>
        (value.replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'DEADBEEF').slice(0, 12).padEnd(12, 'X');
    return { start: `NEEDLE_START_${hex(random())}`, end: `NEEDLE_END_${hex(random())}` };
}

/**
 * Build one probe prompt of roughly `size` characters.
 *
 * The filler is inert and repetitive so it cannot help the model guess a needle; the instruction
 * asks for both needles verbatim. `size` is a target, not an exact length — the report states the
 * character count that was actually sent.
 */
export function buildNeedlePrompt(needles: { start: string; end: string }, size: number): string {
    const instruction = [
        'Answer with exactly two lines and nothing else:',
        'START=<the first hidden token>.',
        'END=<the second hidden token>.',
        'Reply OUTCOME: PASS when done.',
        '',
        `Hidden token 1: ${needles.start}`,
    ].join('\n');
    const tail = `Hidden token 2: ${needles.end}`;
    const fillerLength = Math.max(0, Math.trunc(size) - instruction.length - tail.length - 2);
    const filler = `filler ${'lorem ipsum dolor sit amet '.repeat(Math.ceil(fillerLength / 27))}`.slice(0, fillerLength);
    return `${instruction}\n${filler}\n${tail}`;
}

/**
 * Substrings that mean "the call never reached a model", so no answer was produced. Without this
 * the empty stdout of a failed invocation reads as `neither`, which is the verdict that sends the
 * ceiling decision to option B — a billing or plugin error must not decide an architecture.
 */
const INVOCATION_FAILURES = [
    /insufficient balance/i,
    /QUOTA:/,
    /invalid model selection/i,
    /is incompatible with dsh/i,
    /ADAPTER_UNAVAILABLE/,
];

export function looksLikeInvocationFailure(text: string): boolean {
    return INVOCATION_FAILURES.some((pattern) => pattern.test(String(text ?? '')));
}

/**
 * Classify what the model echoed. Case-sensitive on purpose: a needle is random uppercase text,
 * and a model restating "the first hidden token" must not be mistaken for having echoed it.
 */
export function classifyNeedleProbe(stdout: string, needles: { start: string; end: string }, unavailable = false): NeedleVerdict {
    if (unavailable) return 'unavailable';
    if (looksLikeInvocationFailure(stdout)) return 'error';
    if (typeof stdout !== 'string' || stdout.trim() === '') return 'unknown';
    const hasStart = stdout.includes(needles.start);
    const hasEnd = stdout.includes(needles.end);
    if (hasStart && hasEnd) return 'both';
    if (hasStart) return 'start-only';
    if (hasEnd) return 'end-only';
    // Neither needle present means either a refusal or a total cut — not the same as "no cut", and
    // not enough to claim a breaking point. `unknown` says exactly that.
    return 'neither';
}

/**
 * Read a series of probe results into the G-59 decision.
 *
 *   measurable — some size returned `start-only`: truncation is observable, A2 can proceed.
 *   not-measurable — nothing `start-only` and at least one `neither`/`unknown`: A has failed as a
 *     method here; the caller should move to option B instead of inventing a ceiling.
 *   incomplete — no probe produced evidence at all (every run unavailable).
 */
export type ProbeConclusion = 'measurable' | 'not-measurable' | 'incomplete';

/** One sentence for every `error`-only outcome, so two spellings cannot read as two findings. */
const NO_EVIDENCE = 'No probe reached a model, so this says nothing about truncation.';

export function concludeProbe(results: NeedleProbeResult[]): { conclusion: ProbeConclusion; detail: string } {
    if (results.length === 0) return { conclusion: 'incomplete', detail: 'No probe was run.' };
    // One branch for "no model was ever asked", whichever way it happened; everything below only
    // sees real answers.
    const valid = results.filter((result) => result.verdict !== 'error');
    const failed = results.filter((result) => result.verdict === 'error');
    if (valid.length === 0) {
        return {
            conclusion: 'incomplete',
            detail: `${NO_EVIDENCE} Failed at: ${failed.map((result) => result.detail ?? `${result.size} chars`).join(', ')}.`,
        };
    }
    const startOnly = results.filter((result) => result.verdict === 'start-only');
    if (startOnly.length > 0) {
        const smallest = Math.min(...startOnly.map((result) => result.size));
        return {
            conclusion: 'measurable',
            detail: `Truncation is observable: the tail was cut at ${smallest} chars while the head survived. A controlled A2 measurement is possible.`,
        };
    }
    // An `error` (quota, plugin, bad model id) means the host was never asked a question: it can
    // neither prove nor disprove measurability, so it is reported as such and ignored here.
    const inconclusive = results.filter((result) => result.verdict === 'neither' || result.verdict === 'unknown');
    if (inconclusive.length > 0) {
        return {
            conclusion: 'not-measurable',
            detail: `Truncation was not observable (${inconclusive.map((result) => `${result.size}:${result.verdict}`).join(', ')}). Option A cannot produce a ceiling here; move to option B.`,
        };
    }
    return {
        conclusion: 'incomplete',
        detail: 'Every probe was unavailable or every size survived; nothing was learned about truncation.',
    };
}
