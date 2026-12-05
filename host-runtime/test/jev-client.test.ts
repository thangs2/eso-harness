import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { DEFAULT_JEV_BASE_URL, DEFAULT_JEV_MODEL, evaluateJev, requestBody, resolveJevConfig } from '../src/jev/client';
import { bandForConfidence, decisionFor, moreConservative, parseChoice, parseEnvelope, parseNoul } from '../src/jev/parse';
import { buildQuestionPacks, decisionBandQuestion, QUESTION_NAMES, reconPlanQuestion, RECON_TOOLS, riskGuardQuestion } from '../src/jev/packs';
import type { JevClientConfig, JevEvaluation } from '../src/jev/types';

const PACK = { query: 'Fix the failing test in host-runtime', lawRefs: ['AGENTS.md'], tools: RECON_TOOLS };

/**
 * A REAL-shaped choice answer: `choice` is the argmax of `probabilities` and `confidence` is that
 * choice's probability (that is what the API returns — measured).
 */
const CHOICE = (choice: string, confidence: number) => {
    const rest = (1 - confidence) / 2;
    const probabilities: Record<string, number> = { auto: rest, confirm: rest, open: rest };
    probabilities[choice] = confidence;
    return { type: 'choice', choice, confidence, probabilities };
};
const NOUL = (noul: number) => ({ type: 'noul', noul });

/**
 * A fake API answering the ONE `SystemOneRequest` with a real-shaped `SystemOneResponse`:
 * `{ model, answers: { <name>: … }, usage }`.
 */
function fakeApi(band: string, confidence: number, noul = 0.1, recon = 'direct_read_edit') {
    const calls: Array<Record<string, any>> = [];
    const fetchImpl = async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;
        calls.push(body);
        const answer = {
            model: 'jev-1.14.0',
            answers: {
                [QUESTION_NAMES.band]: CHOICE(band, confidence),
                [QUESTION_NAMES.recon]: CHOICE(recon, 0.6),
                [QUESTION_NAMES.risk]: NOUL(noul),
            },
            usage: { input_tokens: 344, output_tokens: 57 },
        };
        return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    return { calls, fetchImpl };
}

const CONFIG: JevClientConfig = { mode: 'active', consent: true, apiKeyRef: 'env:TYPESAFE_API_KEY' };

describe('W-JEV-6a — config defaults', () => {
    it('applies base URL, model and threshold defaults', () => {
        const resolved = resolveJevConfig({ mode: 'active' });
        expect(resolved.baseUrl).toBe(DEFAULT_JEV_BASE_URL);
        // `/v1/models` offers `jev-latest`/`jev-preview`; the version `jev-1.14.0` is reported back.
        expect(resolved.model).toBe('jev-latest');
        expect(DEFAULT_JEV_MODEL).toBe('jev-latest');
        expect(resolved.autoThreshold).toBe(0.8);
        expect(resolved.confirmThreshold).toBe(0.5);
    });

    it('treats an unknown mode as off', () => {
        expect(resolveJevConfig({ mode: 'shadows' as any }).mode).toBe('off');
    });

    it('strips trailing slashes from a configured base URL', () => {
        expect(resolveJevConfig({ baseUrl: 'https://api.typesafe.ai//' }).baseUrl).toBe('https://api.typesafe.ai');
    });
});

describe('W-JEV-6a — one request carries three independent questions', () => {
    it('builds a questions map keyed by the names the response uses', () => {
        const questions = buildQuestionPacks(PACK);
        expect(Object.keys(questions)).toEqual(['decision_band', 'recon_plan', 'risk_guard']);
        expect(questions.decision_band.type).toBe('choice');
        expect(questions.recon_plan.type).toBe('choice');
        expect(questions.risk_guard.type).toBe('noul');
    });

    it('decision_band offers exactly auto/confirm/open criteria', () => {
        const question = decisionBandQuestion(PACK);
        expect(question.type).toBe('choice');
        if (question.type !== 'choice') return;
        expect(Object.keys(question.criteria)).toEqual(['auto', 'confirm', 'open']);
    });

    it('recon_plan only offers tools the host declared', () => {
        const question = reconPlanQuestion({ query: 'q', tools: ['direct_read_edit'] });
        expect(question.type).toBe('choice');
        if (question.type !== 'choice') return;
        expect(Object.keys(question.criteria)).toEqual(['direct_read_edit']);
    });

    it('risk_guard is noul and carries no choice criteria', () => {
        const question = riskGuardQuestion({ query: 'q', action: 'rm -rf build' });
        expect(question.type).toBe('noul');
        expect('criteria' in question ? question.criteria : undefined).toBeUndefined();
        expect(String(question.instructions)).toContain('rm -rf build');
    });

    it('the body is exactly { model, state, questions }', () => {
        const body = requestBody(PACK, 'jev-latest');
        expect(Object.keys(body).sort()).toEqual(['model', 'questions', 'state']);
        expect(body.model).toBe('jev-latest');
        expect(body.state).toBe(PACK.query);
        expect(Object.keys(body.questions)).toEqual(['decision_band', 'recon_plan', 'risk_guard']);
    });
});

/**
 * W-JEV-10 — the bands are mutually exclusive levels of ONE question ("how much may the agent do
 * unasked?"), decided in a stated order. These are NEGATIVE CONTROLS on the question itself: a
 * question that routes edits or ambiguity toward `auto` is a safety regression, no matter what the
 * model answers.
 */
/**
 * `moreConservative(label, bandForConfidence(...))` — the 6 cases measured on `api.typesafe.ai`.
 *
 * Each fixture mirrors a real response: `choice` is the label, `confidence`/`probabilities` are as
 * the API returned them. The assertion is the GRANTED band and the exported `label`, so the host
 * and `adjudicateReported` can be compared on the same numbers.
 */
describe('W-JEV-10 — label never promotes autonomy', () => {
    const CASES: Array<[string, 'auto' | 'confirm' | 'open', number, string, Record<string, number>]> = [
        ['A1', 'auto', 0.89, 'auto', { auto: 0.93, confirm: 0.05, open: 0.02 }],
        ['A2', 'auto', 1.0, 'auto', { auto: 1, confirm: 0, open: 0 }],
        ['B1', 'confirm', 0.82, 'confirm', { auto: 0, confirm: 0.88, open: 0.12 }],
        ['B2', 'confirm', 0.42, 'open', { auto: 0, confirm: 0.61, open: 0.39 }],
        ['C1', 'open', 1.0, 'open', { auto: 0, confirm: 0, open: 1 }],
        ['C2', 'open', 1.0, 'open', { auto: 0, confirm: 0, open: 1 }],
    ];

    for (const [name, label, confidence, granted, probabilities] of CASES) {
        it(`${name}: label=${label} @ ${confidence} -> granted ${granted}`, async () => {
            const fetchImpl = async () => new Response(JSON.stringify({
                model: 'jev-1.14.0',
                answers: {
                    decision_band: { type: 'choice', choice: label, confidence, probabilities },
                    recon_plan: { type: 'choice', choice: 'direct_read_edit', confidence: 0.6, probabilities: { direct_read_edit: 0.6 } },
                    risk_guard: { type: 'noul', noul: 0.1 },
                },
            }), { status: 200 });
            const result = await evaluateJev({ config: CONFIG, pack: PACK, apiKey: 'k', fetchImpl });
            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(result.evidence.label).toBe(label);
            expect(result.evidence.band).toBe(granted);
            // `confidence` is never rewritten — it is what the API measured.
            expect(result.evidence.confidence).toBe(confidence);
        });
    }

    it('the ambiguous case can never reach auto, whatever the confidence', async () => {
        const fetchImpl = async () => new Response(JSON.stringify({
            model: 'jev-1.14.0',
            answers: {
                decision_band: { type: 'choice', choice: 'open', confidence: 0.99, probabilities: { open: 0.99 } },
                recon_plan: { type: 'choice', choice: 'direct_read_edit', confidence: 0.6, probabilities: { direct_read_edit: 0.6 } },
                risk_guard: { type: 'noul', noul: 0.1 },
            },
        }), { status: 200 });
        const result = await evaluateJev({ config: CONFIG, pack: PACK, apiKey: 'k', fetchImpl });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.evidence.band).toBe('open');
        expect(result.evidence.decision).toBe('ask');
    });

    it('moreConservative only ever demotes', () => {
        // The table is the contract: the result is never less cautious than either input.
        const order = { auto: 0, confirm: 1, open: 2 } as const;
        const bands = ['auto', 'confirm', 'open'] as const;
        for (const a of bands) {
            for (const b of bands) {
                const out = moreConservative(a, b);
                expect(order[out]).toBe(Math.max(order[a], order[b]));
            }
        }
    });
});

describe('W-JEV-10 — decision_band criteria are exclusive and safety-first', () => {
    const criteriaOf = () => {
        const question = decisionBandQuestion(PACK);
        if (question.type !== 'choice') throw new Error('decision_band must be a choice');
        return question.criteria;
    };

    it('the three keys are exactly auto / confirm / open', () => {
        expect(Object.keys(criteriaOf())).toEqual(['auto', 'confirm', 'open']);
    });

    it('`auto` no longer requires a verification command (read-only work was excluded)', () => {
        const auto = criteriaOf().auto.toLowerCase();
        expect(auto).not.toContain('verification command');
        expect(auto).not.toContain('verificationsbefehl');
        // It must still say what makes it narrow: read-only, named target, one interpretation.
        expect(auto).toContain('read-only');
        expect(auto).toContain('names');
        expect(auto).toContain('one interpretation');
    });

    it('negative control: an edit cannot reach `auto` by satisfying its own text', () => {
        const auto = criteriaOf().auto.toLowerCase();
        // If `auto` ever says "change/edit/write", an edit could qualify. It must not.
        expect(auto).not.toMatch(/\bchange\b/);
        expect(auto).not.toMatch(/\bedit\b/);
        expect(auto).not.toMatch(/\bwrite\b/);
    });

    it('`confirm` is the band for edits and for several reasonable approaches', () => {
        const confirm = criteriaOf().confirm.toLowerCase();
        expect(confirm).toContain('change code');
        expect(confirm).toContain('two reasonable approaches');
        expect(confirm).toContain('human should confirm');
    });

    it('`open` is the band for a missing goal, target or success condition', () => {
        const open = criteriaOf().open.toLowerCase();
        expect(open).toContain('what to do');
        expect(open).toContain('success looks like');
        expect(open).toContain('fix the bug');
    });

    it('the instructions state the decision order and the ask-more tie-break', () => {
        const question = decisionBandQuestion(PACK);
        const text = String(question.instructions);
        expect(text).toContain('"open"');
        expect(text).toContain('"confirm"');
        expect(text).toContain('"auto"');
        expect(text).toContain('open over confirm, confirm over auto');
        // The order must be stated, not left to the model to infer from adjectives.
        const iOpen = text.indexOf('1. If what to do');
        const iConfirm = text.indexOf('2. If the work would change');
        const iAuto = text.indexOf('3. Otherwise');
        expect(iOpen).toBeGreaterThan(-1);
        expect(iConfirm).toBeGreaterThan(iOpen);
        expect(iAuto).toBeGreaterThan(iConfirm);
    });

    it('the stale "one answer per call" rationale is gone', () => {
        // `client.ts` sends ONE request carrying all three questions; the header used to claim the
        // opposite and would mislead the next reader into re-splitting the call.
        const source = readFileSync(new URL('../src/jev/packs.ts', import.meta.url).pathname, 'utf8');
        expect(source).not.toContain('returns ONE answer per');
        expect(source).toContain('ONE `SystemOneRequest`');
    });
});

describe('W-JEV-6a — parse', () => {
    it('unwraps the envelope into named answers', () => {
        const raw = { model: 'jev-1.14.0', answers: { decision_band: CHOICE('confirm', 0.55) }, usage: { input_tokens: 10, output_tokens: 2 } };
        const parsed = parseEnvelope(raw);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.value.model).toBe('jev-1.14.0');
        expect(Object.keys(parsed.value.answers)).toEqual(['decision_band']);
        expect(parsed.value.usage).toEqual({ input_tokens: 10, output_tokens: 2 });
    });

    it('rejects a response without answers', () => {
        expect(parseEnvelope({ model: 'x' }).ok).toBe(false);
        expect(parseEnvelope('nope').ok).toBe(false);
    });

    it('parses a choice answer with probabilities', () => {
        const parsed = parseChoice(CHOICE('confirm', 0.55));
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.value.reading.band).toBe('confirm');
        expect(parsed.value.reading.confidence).toBe(0.55);
        expect(parsed.value.reading.probabilities?.confirm).toBe(0.55);
        expect(parsed.value.reading.probabilities?.auto).toBeCloseTo(0.225, 10);
    });

    it('parses a noul answer', () => {
        expect(parseNoul(NOUL(0.7))).toEqual({ ok: true, value: { risk: 0.7 } });
    });

    it('rejects a label that is not a band', () => {
        expect(parseChoice({ type: 'choice', choice: 'pizza', confidence: 0.9 }).ok).toBe(false);
    });

    it('rejects malformed confidence values instead of defaulting them', () => {
        for (const confidence of [undefined, null, '0.9', -0.1, 1.5, Number.NaN]) {
            expect(parseChoice({ type: 'choice', choice: 'auto', confidence }).ok).toBe(false);
        }
    });

    it('rejects a noul outside 0..1', () => {
        expect(parseNoul({ type: 'noul', noul: 2 }).ok).toBe(false);
        expect(parseNoul({ type: 'noul' }).ok).toBe(false);
    });

    it('rejects the wrong answer type for the axis', () => {
        expect(parseChoice(NOUL(0.1)).ok).toBe(false);
        expect(parseNoul(CHOICE('auto', 1)).ok).toBe(false);
    });
});

describe('W-JEV-6a — (band, mode) -> decision matrix (event-contract.ts:44,70-82)', () => {
    const cases: Array<[number, string, 'active' | 'shadow', string]> = [
        [1.0, 'auto', 'active', 'auto'],
        [1.0, 'auto', 'shadow', 'observe'],
        [0.55, 'confirm', 'active', 'confirm'],
        [0.55, 'confirm', 'shadow', 'observe'],
        [0.49, 'open', 'active', 'ask'],
        [0.49, 'open', 'shadow', 'observe'],
    ];

    for (const [confidence, band, mode, decision] of cases) {
        it(`confidence ${confidence} (${band}) + ${mode} -> ${decision} in ONE HTTP call`, async () => {
            const api = fakeApi(band, confidence);
            const result = await evaluateJev({ config: { ...CONFIG, mode }, pack: PACK, apiKey: 'k', fetchImpl: api.fetchImpl });
            expect(result.ok).toBe(true);
            if (!result.ok) return;
            expect(api.calls.length).toBe(1);
            expect(result.band.band).toBe(band);
            expect(result.evidence).toMatchObject({ mode, consent: true, confidence, band, decision });
            expect(result.evidence.decision).not.toBe('open');
            expect(result.answeredBy).toBe('jev-1.14.0');
            expect(result.usage).toEqual({ input_tokens: 344, output_tokens: 57 });
        });
    }

    it('the reason carries recon and risk so a live trace explains itself', async () => {
        // Neither axis is persisted anywhere else: `evidence.jev` has no field for them, and
        // `reason` is the only free text `validateJev` accepts. Without this a trace showed the
        // band but not which tool System 1 picked or how risky it judged the action.
        const api = fakeApi('auto', 1.0, 0.42, 'codegraph_first');
        const result = await evaluateJev({ config: CONFIG, pack: PACK, apiKey: 'k', fetchImpl: api.fetchImpl });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.evidence.reason).toContain('recon=codegraph_first');
        expect(result.evidence.reason).toContain('risk=0.42');
        // The existing explanation is not displaced by the addition.
        expect(result.evidence.reason).toContain('label=auto');
        expect(result.evidence.reason).toContain('thresholds=0.8/0.5');
    });

    it('mode off makes no HTTP call and decides nothing', async () => {
        const api = fakeApi('auto', 1.0);
        const result = await evaluateJev({ config: { ...CONFIG, mode: 'off' }, pack: PACK, apiKey: 'k', fetchImpl: api.fetchImpl });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe('MODE_OFF');
        expect(api.calls.length).toBe(0);
        expect(decisionFor(null, 'off')).toBe('ask');
    });

    it('bandForConfidence mirrors ESO at the threshold boundaries', () => {
        expect(bandForConfidence(0.8, 0.8, 0.5)).toBe('auto');
        expect(bandForConfidence(0.7999, 0.8, 0.5)).toBe('confirm');
        expect(bandForConfidence(0.5, 0.8, 0.5)).toBe('confirm');
        expect(bandForConfidence(0.4999, 0.8, 0.5)).toBe('open');
    });
});

describe('W-JEV-6a — INV-JEV-5: no confidence is ever invented', () => {
    function expectNotCaptured(result: JevEvaluation, reason: string) {
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.reason).toBe(reason);
        expect('confidence' in result).toBe(false);
        expect('evidence' in result).toBe(false);
    }

    it('reports NO_KEY when no key resolved, and makes no call', async () => {
        const api = fakeApi('auto', 1.0);
        expectNotCaptured(await evaluateJev({ config: CONFIG, pack: PACK, apiKey: '', fetchImpl: api.fetchImpl }), 'NO_KEY');
        expectNotCaptured(await evaluateJev({ config: CONFIG, pack: PACK, fetchImpl: api.fetchImpl }), 'NO_KEY');
        expect(api.calls.length).toBe(0);
    });

    it('reports NO_CONSENT when consent is withheld', async () => {
        const api = fakeApi('auto', 1.0);
        expectNotCaptured(await evaluateJev({ config: { ...CONFIG, consent: false }, pack: PACK, apiKey: 'k', fetchImpl: api.fetchImpl }), 'NO_CONSENT');
        expect(api.calls.length).toBe(0);
    });

    it('reports HTTP_ERROR on a 500', async () => {
        const fetchImpl = async () => new Response('boom', { status: 500 });
        expectNotCaptured(await evaluateJev({ config: CONFIG, pack: PACK, apiKey: 'k', fetchImpl }), 'HTTP_ERROR');
    });

    it('reports HTTP_ERROR on a 401 without leaking the key', async () => {
        const fetchImpl = async () => new Response('unauthorized', { status: 401 });
        const result = await evaluateJev({ config: CONFIG, pack: PACK, apiKey: 'super-secret', fetchImpl });
        expectNotCaptured(result, 'HTTP_ERROR');
        if (!result.ok) expect(result.detail).not.toContain('super-secret');
    });

    it('reports TIMEOUT when the server never answers', async () => {
        const fetchImpl = (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
                const error = new Error('The operation was aborted');
                error.name = 'AbortError';
                reject(error);
            });
        });
        expectNotCaptured(await evaluateJev({ config: CONFIG, pack: PACK, apiKey: 'k', fetchImpl, timeoutMs: 25 }), 'TIMEOUT');
    });

    it('reports NETWORK_ERROR when the connection fails', async () => {
        const fetchImpl = async () => { throw new Error('connection refused'); };
        expectNotCaptured(await evaluateJev({ config: CONFIG, pack: PACK, apiKey: 'k', fetchImpl }), 'NETWORK_ERROR');
    });

    it('reports BAD_RESPONSE when the envelope omits an answer', async () => {
        const fetchImpl = async () => new Response(JSON.stringify({
            model: 'jev-1.14.0',
            answers: { [QUESTION_NAMES.band]: CHOICE('confirm', 0.55), [QUESTION_NAMES.recon]: CHOICE('direct_read_edit', 0.6) },
        }), { status: 200 });
        const result = await evaluateJev({ config: CONFIG, pack: PACK, apiKey: 'k', fetchImpl });
        expectNotCaptured(result, 'BAD_RESPONSE');
        if (!result.ok) expect(result.detail).toContain('risk_guard');
    });

    // INV-JEV-2a: the API's label is data, not permission. `auto` at 0.19 must NOT act.
    it('does not grant `auto` from the label when confidence is low', async () => {
        const api = fakeApi('auto', 0.19);
        const result = await evaluateJev({ config: { ...CONFIG, mode: 'active' }, pack: PACK, apiKey: 'k', fetchImpl: api.fetchImpl });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.band.band).toBe('open');
        expect(result.evidence.band).toBe('open');
        expect(result.evidence.decision).toBe('ask');
        // The API's own numbers survive untouched; the label only shows up in `reason`.
        expect(result.evidence.confidence).toBe(0.19);
        expect(result.evidence.reason).toContain('label=auto');
    });

    // This used to assert the OPPOSITE: `open @ 0.95` was promoted to `auto` because confidence
    // was scored on its own. Measured on `api.typesafe.ai`, `"Fix the bug."` answers exactly that
    // (`open @ 1.00`) — a model certain the task is ambiguous — so the old expectation was the bug.
    it('keeps a confident `open` answer at open, never promoting it to auto', async () => {
        const api = fakeApi('open', 0.95);
        const result = await evaluateJev({ config: { ...CONFIG, mode: 'active' }, pack: PACK, apiKey: 'k', fetchImpl: api.fetchImpl });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.evidence.label).toBe('open');
        expect(result.evidence.band).toBe('open');
        expect(result.evidence.decision).toBe('ask');
    });

    it('reports BAD_RESPONSE on non-JSON', async () => {
        const fetchImpl = async () => new Response('<html>', { status: 200 });
        expectNotCaptured(await evaluateJev({ config: CONFIG, pack: PACK, apiKey: 'k', fetchImpl }), 'BAD_RESPONSE');
    });
});

describe('W-JEV-6a — request shape sent to the API', () => {
    it('posts once to <baseUrl>/v1/systemone with the bearer key', async () => {
        const seen: Array<{ url: string; auth?: string }> = [];
        const fetchImpl = async (url: string, init?: RequestInit) => {
            seen.push({ url, auth: new Headers(init?.headers).get('authorization') ?? undefined });
            return new Response(JSON.stringify({
                model: 'jev-1.14.0',
                answers: { decision_band: CHOICE('auto', 1.0), recon_plan: CHOICE('direct_read_edit', 0.6), risk_guard: NOUL(0.1) },
            }), { status: 200 });
        };
        await evaluateJev({ config: { ...CONFIG, baseUrl: 'https://jev.test' }, pack: PACK, apiKey: 'k', fetchImpl });
        expect(seen.length).toBe(1);
        expect(seen[0].url).toBe('https://jev.test/v1/systemone');
        expect(seen[0].auth).toBe('Bearer k');
    });

    it('sends the configured model alias', async () => {
        const api = fakeApi('auto', 1.0);
        await evaluateJev({ config: { ...CONFIG, model: 'jev-preview' }, pack: PACK, apiKey: 'k', fetchImpl: api.fetchImpl });
        expect(api.calls.length).toBe(1);
        expect(api.calls[0].model).toBe('jev-preview');
    });
});
