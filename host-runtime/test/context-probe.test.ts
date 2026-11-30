/**
 * A1 — can truncation be observed at all? (G-59, option A, `qc/GAPS.md:184`)
 *
 * The probe is only worth running if its verdicts mean something, so the classifier is pinned here
 * without a model. The two defects found while building it were both in the *needle plumbing*, and
 * both surfaced as the same false reading — "every probe says `neither`" — which happens to be the
 * answer that would have sent the operator to option B on a false premise:
 *
 *   1. the needle was a UUID slice and the extracting regex `[a-z0-9]+` stopped at the first dash;
 *   2. after switching to uppercase hex, the regex `[a-z0-9-]` no longer matched the needle at all.
 *
 * `makeNeedles` therefore emits uppercase hex only, and a test below asserts the echo round-trips
 * through the same pattern the probe uses.
 */
import { describe, expect, it } from 'bun:test';

import {
    buildNeedlePrompt,
    classifyNeedleProbe,
    concludeProbe,
    makeNeedles,
    type NeedleProbeResult,
} from '../src/context-probe';

const NEEDLE_PATTERN_START = /NEEDLE_START_[A-Z0-9]+/;
const NEEDLE_PATTERN_END = /NEEDLE_END_[A-Z0-9]+/;

describe('A1 · needles survive the round trip', () => {
    it('are uppercase alphanumeric, so no caller regex or shell normalises them', () => {
        for (let index = 0; index < 20; index += 1) {
            const needles = makeNeedles();
            expect(needles.start).toMatch(/^NEEDLE_START_[A-Z0-9]{12}$/);
            expect(needles.end).toMatch(/^NEEDLE_END_[A-Z0-9]{12}$/);
            expect(needles.start).not.toBe(needles.end);
        }
    });

    it('a UUID-shaped seed still yields a dash-free needle', () => {
        const needles = makeNeedles(() => 'c85ac84c-8a2f-4e1a-9b7c-1234567890ab');
        expect(needles.start.includes('-')).toBe(false);
        expect(needles.start).toMatch(/^NEEDLE_START_[A-Z0-9]+$/);
    });

    it('both needles are present in the prompt and can be extracted exactly', () => {
        const needles = makeNeedles();
        const prompt = buildNeedlePrompt(needles, 2000);
        expect(prompt).toContain(needles.start);
        expect(prompt).toContain(needles.end);
        expect(prompt.match(NEEDLE_PATTERN_START)?.[0]).toBe(needles.start);
        expect(prompt.match(NEEDLE_PATTERN_END)?.[0]).toBe(needles.end);
    });

    it('the prompt reaches the requested size, so the size in the report is the size sent', () => {
        const needles = makeNeedles();
        for (const size of [500, 2000, 40000]) {
            expect(buildNeedlePrompt(needles, size).length).toBe(size);
        }
    });

    it('an end needle sits at the very end — that is what a tail cut removes first', () => {
        const needles = makeNeedles();
        const prompt = buildNeedlePrompt(needles, 1000);
        expect(prompt.endsWith(needles.end)).toBe(true);
    });
});

describe('A1 · classification', () => {
    const needles = { start: 'NEEDLE_START_AAA111', end: 'NEEDLE_END_BBB222' };

    it('both echoed ⇒ nothing was cut at this size', () => {
        expect(classifyNeedleProbe(`START=${needles.start}\nEND=${needles.end}`, needles)).toBe('both');
    });

    it('start only ⇒ the tail was cut, which is the observable signal A2 needs', () => {
        expect(classifyNeedleProbe(`START=${needles.start}\nOUTCOME: PASS`, needles)).toBe('start-only');
    });

    it('end only ⇒ the head was cut (a system-prompt prefix, not our size)', () => {
        expect(classifyNeedleProbe(`END=${needles.end}`, needles)).toBe('end-only');
    });

    it('neither ⇒ refusal or total cut — reported as such, never as "no cut"', () => {
        expect(classifyNeedleProbe('I cannot process a request this large.', needles)).toBe('neither');
    });

    it('empty output is `unknown`, not `neither`', () => {
        expect(classifyNeedleProbe('', needles)).toBe('unknown');
        expect(classifyNeedleProbe('   \n ', needles)).toBe('unknown');
    });

    it('case is significant: a model restating the instruction is not an echo', () => {
        expect(classifyNeedleProbe('START=needle_start_aaa111', needles)).toBe('neither');
    });

    it('an invocation failure is `error`, not `neither` — a quota error must not decide option B', () => {
        const quota = 'dsh: QUOTA: Insufficient Balance (request_id: 5043...)';
        expect(classifyNeedleProbe(`\n${quota}`, needles)).toBe('error');
        expect(classifyNeedleProbe('error: invalid model selection (--model "auto")', needles)).toBe('error');
        expect(classifyNeedleProbe('dsh: disabling profile plugin row "eso-hooks": Plugin x is incompatible with dsh', needles)).toBe('error');
    });

    it('a blocked adapter is `unavailable`, even if its stderr mentions a needle', () => {
        expect(classifyNeedleProbe(`failure while loading ${needles.start}`, needles, true)).toBe('unavailable');
    });
});

describe('A1 · the conclusion decides A vs B', () => {
    const result = (size: number, verdict: NeedleProbeResult['verdict']): NeedleProbeResult => ({ size, verdict });

    it('any start-only makes the measurement possible', () => {
        const conclusion = concludeProbe([result(2000, 'both'), result(40000, 'start-only'), result(80000, 'neither')]);
        expect(conclusion.conclusion).toBe('measurable');
        expect(conclusion.detail).toContain('40000');
    });

    it('a `neither` with no start-only means option A failed as a method', () => {
        const conclusion = concludeProbe([result(2000, 'neither'), result(40000, 'unknown')]);
        expect(conclusion.conclusion).toBe('not-measurable');
        expect(conclusion.detail).toContain('option B');
    });

    it('everything surviving is incomplete — it says nothing either way', () => {
        expect(concludeProbe([result(2000, 'both'), result(4000, 'both')]).conclusion).toBe('incomplete');
    });

    it('no probes at all is incomplete, not a conclusion', () => {
        expect(concludeProbe([]).conclusion).toBe('incomplete');
    });

    it('every probe failing to invoke is incomplete, never `not-measurable`', () => {
        const conclusion = concludeProbe([result(20000, 'error'), result(40000, 'error')]);
        expect(conclusion.conclusion).toBe('incomplete');
        expect(conclusion.detail).toContain('says nothing about truncation');
    });

    it('the failure reason is preserved, so a quota error is not mistaken for a refusal', () => {
        const conclusion = concludeProbe([
            { size: 20000, verdict: 'error', detail: 'dsh: QUOTA: Insufficient Balance' },
            { size: 40000, verdict: 'error', detail: 'dsh: QUOTA: Insufficient Balance' },
        ]);
        expect(conclusion.conclusion).toBe('incomplete');
        expect(conclusion.detail).toContain('QUOTA');
    });

    it('an error between two valid sizes does not erase the valid evidence', () => {
        const conclusion = concludeProbe([result(150000, 'both'), result(300000, 'start-only'), result(600000, 'error')]);
        expect(conclusion.conclusion).toBe('measurable');
    });
});
