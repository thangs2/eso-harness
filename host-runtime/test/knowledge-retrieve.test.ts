/**
 * G-59 — knowledge retrieval is wired, and the budget that decides how much of it enters a prompt
 * is NOT decided here.
 *
 * `qc/GAPS.md:184` forbids two things, and both are asserted below:
 *   1. shipping a fixed ceiling (195/200/390) derived from a percentage of the 656-token baseline —
 *      the denominator changes once G-35 adds `requirements` to the same prompt;
 *   2. changing the prompt at all while the ceiling is undecided.
 *
 * So with `ESO_RETRIEVE_BUDGET_TOKENS` unset or 0 — the default — the prompt must be identical
 * byte for byte, and no request may be made. The ceiling decision (A / B / C) stays open.
 */
import { describe, expect, it } from 'bun:test';

import { buildPrompt } from '../src/prompt-builder';
import {
    CHARS_PER_TOKEN,
    RETRIEVE_BLOCK_HEADING,
    buildKnowledgeBlock,
    charsForTokens,
    retrieveBudgetFromEnv,
    retrieveKnowledge,
} from '../src/knowledge-retrieve';
import { makeSnapshot } from './fixtures';

async function promptInput() {
    const snapshot = await makeSnapshot();
    const worker = snapshot.workers.find((item) => item.id === 'worker-build');
    const placement = snapshot.workerPlacement.find((item) => item.workerId === 'worker-build');
    if (!worker || !placement || !snapshot.flow) throw new Error('fixture is incomplete');
    return {
        consumerId: snapshot.consumer.id,
        runtimeKey: 'cursor:cursor-agent',
        flow: snapshot.flow,
        worker,
        placement,
        model: 'auto',
        adapter: 'dry',
        userPrompt: 'Implement the P3 host runtime package.',
        hostStep: 1,
        maxSteps: 1,
    };
}

const okResponse = (items: unknown[]): Response =>
    ({ ok: true, status: 200, json: async () => ({ items }) }) as unknown as Response;

const statusResponse = (status: number): Response =>
    ({ ok: false, status, json: async () => ({}) }) as unknown as Response;

describe('G-59 · budget policy is not decided here', () => {
    it('defaults to 0 (off) and treats any non-number as off', () => {
        expect(retrieveBudgetFromEnv({})).toBe(0);
        expect(retrieveBudgetFromEnv({ ESO_RETRIEVE_BUDGET_TOKENS: 'not-a-number' })).toBe(0);
        expect(retrieveBudgetFromEnv({ ESO_RETRIEVE_BUDGET_TOKENS: '-5' })).toBe(0);
        expect(retrieveBudgetFromEnv({ ESO_RETRIEVE_BUDGET_TOKENS: '0' })).toBe(0);
        expect(retrieveBudgetFromEnv({ ESO_RETRIEVE_BUDGET_TOKENS: '250' })).toBe(250);
    });

    it('budget 0 makes no request at all', async () => {
        let called = false;
        const result = await retrieveKnowledge({
            consumerId: 'c',
            query: 'anything',
            baseUrl: 'http://127.0.0.1:8787',
            budgetTokens: 0,
            fetchImpl: (async () => {
                called = true;
                return okResponse([]);
            }) as any,
        });
        expect(called).toBe(false);
        expect(result.block).toBe('');
    });
});

describe('G-59 · byte-for-byte parity when retrieval is off', () => {
    it('no knowledgeContext produces exactly the prompt that existed before this feature', async () => {
        const data = await promptInput();
        const baseline = buildPrompt(data);
        // The field is simply absent in the old call — that is the case that must not move.
        expect(buildPrompt({ ...data, knowledgeContext: undefined })).toBe(baseline);
        expect(buildPrompt({ ...data, knowledgeContext: '' })).toBe(baseline);
        expect(buildPrompt({ ...data, knowledgeContext: '   \n  ' })).toBe(baseline);
        // And it must not have grown a blank line that a stray `\n` would reveal.
        expect(baseline.includes('\n\n\n')).toBe(false);
    });

    it('the knowledge block is inserted once, before the user request, and nothing else moves', async () => {
        const data = await promptInput();
        const block = `${RETRIEVE_BLOCK_HEADING}\n- [Doc]: a snippet`;
        const withKnowledge = buildPrompt({ ...data, knowledgeContext: block });
        expect(withKnowledge).toContain(block);
        expect(withKnowledge.indexOf(block)).toBeLessThan(withKnowledge.indexOf('## User request'));
        // Removing the block *and the blank line that separates it* must return the baseline
        // exactly. The block arrives as `${block}\n` inside an array join, so the separator after
        // it is one `\n` and the blank line before `## User request` is the entry's own newline.
        expect(withKnowledge.replace(`${block}\n\n`, '')).toBe(buildPrompt(data));
    });
});

describe('G-59 · retrieval is bounded and advisory', () => {
    it('keeps the block inside the budget, counting the heading and the titles', () => {
        const items = Array.from({ length: 8 }, (_, index) => ({
            title: `Document ${index}`,
            summary: 'x'.repeat(400),
        }));
        for (const budget of [50, 100, 195, 390, 1000]) {
            const result = buildKnowledgeBlock(items, budget);
            expect(result.tokens).toBeLessThanOrEqual(budget);
            expect(result.block.length).toBeLessThanOrEqual(charsForTokens(budget));
        }
    });

    it('never ships a stub: half a sentence is dropped, not kept', () => {
        // 12 tokens = 48 chars, less than the heading alone — nothing may fit.
        const result = buildKnowledgeBlock([{ title: 'D', summary: 'a useful sentence about the system' }], 12);
        expect(result.block).toBe('');
        expect(result.kept).toBe(0);
    });

    it('keeps the ranked order the service returned', () => {
        const result = buildKnowledgeBlock(
            [
                { title: 'First', summary: 'alpha fact' },
                { title: 'Second', summary: 'beta fact' },
            ],
            200
        );
        expect(result.block.indexOf('First')).toBeLessThan(result.block.indexOf('Second'));
    });

    it('a summary with no text is skipped, not rendered as an empty bullet', () => {
        const result = buildKnowledgeBlock([{ title: 'Only a pointer' }, { title: 'Real', summary: 'text' }], 200);
        expect(result.block.includes('[Only a pointer]')).toBe(false);
        expect(result.block.includes('Real')).toBe(true);
    });

    it('a 500 is a warning, not a failure — the caller keeps its base prompt', async () => {
        const warnings: string[] = [];
        const result = await retrieveKnowledge({
            consumerId: 'c',
            query: 'q',
            baseUrl: 'http://127.0.0.1:8787/',
            budgetTokens: 200,
            fetchImpl: (async () => statusResponse(500)) as any,
            logger: (message) => warnings.push(message),
        });
        expect(result.block).toBe('');
        expect(result.warning).toBe('HTTP 500');
        expect(warnings.some((line) => line.includes('500'))).toBe(true);
    });

    it('a timeout is a warning, not a throw', async () => {
        const result = await retrieveKnowledge({
            consumerId: 'c',
            query: 'q',
            baseUrl: 'http://127.0.0.1:8787',
            budgetTokens: 200,
            fetchImpl: (async () => {
                throw Object.assign(new Error('knowledge retrieve did not answer within 5 ms'), { name: 'HttpTimeoutError' });
            }) as any,
        });
        expect(result.block).toBe('');
        expect(String(result.warning)).toMatch(/did not answer/);
    });

    it('calls the documented route with tier=summary — body returns no content', async () => {
        let seenUrl = '';
        let seenBody: any = null;
        await retrieveKnowledge({
            consumerId: 'fineso',
            query: 'payment flow',
            baseUrl: 'http://127.0.0.1:8787/',
            token: 'tok',
            budgetTokens: 200,
            fetchImpl: (async (url: string, init: any) => {
                seenUrl = url;
                seenBody = JSON.parse(init.body);
                return okResponse([{ title: 'Doc', summary: 'a fact' }]);
            }) as any,
        });
        expect(seenUrl).toBe('http://127.0.0.1:8787/api/v1/consumers/fineso/knowledge/retrieve');
        expect(seenBody.tier).toBe('summary');
        expect(seenBody.query).toBe('payment flow');
        expect(seenBody.limit).toBeLessThanOrEqual(8);
    });

    it('the budget unit is the service\'s own CHARS_PER_TOKEN', () => {
        expect(CHARS_PER_TOKEN).toBe(4);
        expect(charsForTokens(10)).toBe(40);
    });
});
