import { describe, expect, it } from 'bun:test';

import { unwrapJsonOutput } from '../src/adapters/types';
import { AgyAdapter, AGY_ENV_VAR } from '../src/adapters/agy';
import { CursorAdapter, CURSOR_AGENT_ENV_VAR } from '../src/adapters/cursor';

/**
 * `P4` — adapters now ask for `--output-format json` so the provider's session id can be captured
 * for resume. Downstream (`deriveOutcome`, `evidence`) still reads the model's plain reply, so the
 * adapters must unwrap the envelope and must NOT lose the reply when the CLI answers in plain text.
 */

const request = { workerId: 'w1', model: 'auto', prompt: 'Do the thing', timeoutMs: 30_000 };

describe('unwrapJsonOutput (P4)', () => {
    it('agy envelope: conversation_id + response', () => {
        const out = unwrapJsonOutput(JSON.stringify({
            conversation_id: '8ba6969c-87b7-4026-8d84-946508424f7c',
            status: 'SUCCESS',
            response: 'OK\n',
        }));
        expect(out.sessionId).toBe('8ba6969c-87b7-4026-8d84-946508424f7c');
        expect(out.text).toBe('OK\n');
    });

    it('cursor envelope: session_id + result', () => {
        const out = unwrapJsonOutput(JSON.stringify({
            type: 'result', subtype: 'success', is_error: false,
            result: 'OK', session_id: '703de8ce-f14d-40fc-a37e-a67031acb0f3',
        }));
        expect(out.sessionId).toBe('703de8ce-f14d-40fc-a37e-a67031acb0f3');
        expect(out.text).toBe('OK');
    });

    it('plain text is passed through untouched (a crash must not lose the reply)', () => {
        const out = unwrapJsonOutput('OUTCOME: PASS\nEVIDENCE_JSON: {"tools":[],"files":[],"recon":[]}');
        expect(out.text).toBe('OUTCOME: PASS\nEVIDENCE_JSON: {"tools":[],"files":[],"recon":[]}');
        expect(out.sessionId).toBeUndefined();
    });

    it('malformed JSON falls back to the raw text instead of throwing', () => {
        expect(unwrapJsonOutput('{ not json').text).toBe('{ not json');
        expect(unwrapJsonOutput('{ not json').sessionId).toBeUndefined();
    });

    it('an envelope without a known id field yields no sessionId (never invented)', () => {
        const out = unwrapJsonOutput(JSON.stringify({ response: 'hello' }));
        expect(out.text).toBe('hello');
        expect(out.sessionId).toBeUndefined();
    });

    it('an empty id is not treated as a session', () => {
        expect(unwrapJsonOutput(JSON.stringify({ response: 'x', conversation_id: '   ' })).sessionId).toBeUndefined();
    });
});

describe('agy adapter — resume and flag order (P4)', () => {
    it('passes --conversation <id> when a session is given', async () => {
        const adapter = new AgyAdapter({ env: { [AGY_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run({ ...request, sessionId: 'conv-abc' });
        expect(result.ok).toBe(true);
        expect(result.stdout).toContain('--conversation conv-abc');
    });

    it('omits --conversation on the first step of a trace', async () => {
        const adapter = new AgyAdapter({ env: { [AGY_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run(request);
        expect(result.stdout).not.toContain('--conversation');
    });

    it('never lets -p swallow the next flag: the prompt is attached as -p=...', async () => {
        const adapter = new AgyAdapter({ env: { [AGY_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run(request);
        // `-p Do the thing` (space form) followed by a flag is the measured failure mode.
        expect(result.stdout).toContain('-p=Do the thing');
        expect(result.stdout).not.toMatch(/(^|\s)-p\s/);
    });

    it('passes --print-timeout with a unit, below the outer timeout', async () => {
        const adapter = new AgyAdapter({ env: { [AGY_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run({ ...request, timeoutMs: 30_000 });
        // "60" is rejected by agy: missing unit in duration.
        expect(result.stdout).toMatch(/--print-timeout \d+s/);
        const seconds = Number(/--print-timeout (\d+)s/.exec(result.stdout)![1]);
        expect(seconds).toBeGreaterThan(0);
        expect(seconds * 1000).toBeLessThan(30_000);
    });
});

describe('cursor adapter — resume and trust (P4)', () => {
    it('passes --resume <id> together with --trust', async () => {
        const adapter = new CursorAdapter({ env: { [CURSOR_AGENT_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run({ ...request, sessionId: 'chat-xyz' });
        expect(result.stdout).toContain('--resume chat-xyz');
        // --trust is mandatory non-interactively (P1.5): without it the run never reaches the model.
        expect(result.stdout).toContain('--trust');
    });

    it('omits --resume on the first step', async () => {
        const adapter = new CursorAdapter({ env: { [CURSOR_AGENT_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run(request);
        expect(result.stdout).not.toContain('--resume');
        expect(result.stdout).toContain('--trust');
    });

    it('masks the resumed session id in the recorded command', async () => {
        const adapter = new CursorAdapter({ env: { [CURSOR_AGENT_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run({ ...request, sessionId: 'chat-secret' });
        expect(result.command?.join(' ')).toContain('--resume <sessionId>');
        expect(result.command?.join(' ')).not.toContain('chat-secret');
    });
});
