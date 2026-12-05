import { describe, expect, it } from 'bun:test';
import { DEFAULT_JEV_BASE_URL, DEFAULT_JEV_MODEL, evaluateJev, requestBody, resolveJevConfig } from '../src/jev/client';
import { bandForConfidence, decisionFor, parseChoice, parseEnvelope, parseNoul } from '../src/jev/parse';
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

    it('does not deny `auto` from a high-confidence answer just because the label says open', async () => {
        const api = fakeApi('open', 0.95);
        const result = await evaluateJev({ config: { ...CONFIG, mode: 'active' }, pack: PACK, apiKey: 'k', fetchImpl: api.fetchImpl });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.evidence.band).toBe('auto');
        expect(result.evidence.decision).toBe('auto');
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
