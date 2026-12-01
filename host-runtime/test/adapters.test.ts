import { describe, expect, it } from 'bun:test';
import { CURSOR_AGENT_ENV_VAR, CursorAdapter, cursorAgentCandidates } from '../src/adapters/cursor';
import { AGY_ENV_VAR, AgyAdapter, agyEffortArgs } from '../src/adapters/agy';
import { DEFAULT_MAIN_CHAT_PROFILE, MAIN_CHAT_ENV_VAR, MAIN_CHAT_PROFILE_ENV_VAR, MainChatAdapter } from '../src/adapters/main-chat';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitizeChildEnv, spawnProcess } from '../src/adapters/types';

const request = {
    workerId: 'worker-build',
    model: 'auto',
    prompt: 'Implement the P3 host runtime package for the ESO ticket.',
    timeoutMs: 5000,
};

describe('cursor adapter', () => {
    it('resolves the CLI from the env override', () => {
        const adapter = new CursorAdapter({ env: { [CURSOR_AGENT_ENV_VAR]: '/bin/echo' }, homeDir: '/nonexistent' });
        expect(adapter.resolve()).toBe('/bin/echo');
    });

    it('spawns the CLI with -p --model <model> <prompt> and captures output', async () => {
        const adapter = new CursorAdapter({ env: { [CURSOR_AGENT_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run(request);
        expect(result.ok).toBe(true);
        expect(result.exitCode).toBe(0);
        expect(result.blocked).toBe(false);
        expect(result.dry).toBe(false);
        expect(result.stdout).toContain('--trust -p --model auto');
        expect(result.stdout).toContain(request.prompt);
        // The command recorded for logs masks the prompt body.
        expect(result.command).toEqual(['/bin/echo', '--trust', '-p', '--model', 'auto', '<prompt>']);
        expect(result.command?.includes(request.prompt)).toBe(false);
    });

    it('blocks with ADAPTER_UNAVAILABLE when the CLI is missing', async () => {
        const adapter = new CursorAdapter({
            env: { [CURSOR_AGENT_ENV_VAR]: '/nonexistent/cursor-agent', PATH: '' },
            homeDir: '/nonexistent',
        });
        const result = await adapter.run(request);
        expect(result.blocked).toBe(true);
        expect(result.reason).toBe('ADAPTER_UNAVAILABLE');
        expect(result.command).toBe(null);
        expect(result.exitCode).toBe(null);
    });

    it('never adds a --effort flag (cursor has none; effort lives in the model id)', async () => {
        const adapter = new CursorAdapter({ env: { [CURSOR_AGENT_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run({ ...request, effort: 'high' });
        expect(result.ok).toBe(true);
        expect(result.stdout).not.toContain('--effort');
        expect(result.stdout).toContain('--model auto');
        expect(result.command?.includes('--effort')).toBe(false);

        // A parameterized model that already carries effort= is passed through untouched.
        const parameterized = await adapter.run({
            ...request,
            model: 'claude-opus-4-8[context=1m,effort=high]',
            effort: 'high',
        });
        expect(parameterized.stdout).toContain('claude-opus-4-8[context=1m,effort=high]');
        expect(parameterized.stdout).not.toContain('--effort');
    });

    it('lists the known absolute Cursor agent locations', () => {
        const candidates = cursorAgentCandidates('/Users/someone');
        expect(candidates[0]).toContain('anysphere.cursor-agent-worker');
        expect(candidates[0].startsWith('/Users/someone/')).toBe(true);
    });
});

describe('agy adapter', () => {
    it('resolves from the env override and spawns the same contract', async () => {
        const adapter = new AgyAdapter({ env: { [AGY_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        expect(adapter.resolve()).toBe('/bin/echo');
        const result = await adapter.run(request);
        expect(result.ok).toBe(true);
        expect(result.stdout).toContain('--model auto -p');
        expect(result.stdout).not.toContain('--effort');
    });

    it('passes a supported --effort flag to agy', async () => {
        const adapter = new AgyAdapter({ env: { [AGY_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run({ ...request, effort: 'high' });
        expect(result.ok).toBe(true);
        expect(result.stdout).toContain('--model auto --effort high -p');
        expect(result.command).toEqual(['/bin/echo', '--model', 'auto', '--effort', 'high', '-p', '<prompt>']);
    });

    it('never invents an unsupported agy effort value', async () => {
        const adapter = new AgyAdapter({ env: { [AGY_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run({ ...request, effort: 'extreme' });
        expect(result.stdout).not.toContain('--effort');
        expect(agyEffortArgs('extreme')).toEqual([]);
        expect(agyEffortArgs('xhigh')).toEqual(['--effort', 'xhigh']);
        expect(agyEffortArgs(' HIGH ')).toEqual(['--effort', 'high']);
        expect(agyEffortArgs(undefined)).toEqual([]);
    });

    it('blocks when agy cannot be found', async () => {
        const adapter = new AgyAdapter({
            env: { [AGY_ENV_VAR]: '/nonexistent/agy', PATH: '' },
            homeDir: '/nonexistent',
        });
        const result = await adapter.run(request);
        expect(result.blocked).toBe(true);
        expect(result.reason).toBe('ADAPTER_UNAVAILABLE');
    });
});

describe('main-chat (dsh) adapter', () => {
    it('defaults to the headless profile and passes it before the policy and the prompt', async () => {
        const adapter = new MainChatAdapter({ env: { [MAIN_CHAT_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        expect(adapter.resolve()).toBe('/bin/echo');
        const result = await adapter.run(request);
        expect(result.ok).toBe(true);
        expect(result.profile).toBe(DEFAULT_MAIN_CHAT_PROFILE);
        expect(result.command).toEqual(['/bin/echo', '--profile', 'headless', '--approval-policy', 'never', '<prompt>']);
        expect(result.stdout).toContain('--profile headless --approval-policy never');
    });

    it('honours a profile from the request, then the adapter option, then the env', async () => {
        const base = { env: { [MAIN_CHAT_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' };
        const fromRequest = await new MainChatAdapter(base).run({ ...request, profile: 'desk' } as any);
        expect(fromRequest.profile).toBe('desk');
        const fromOption = await new MainChatAdapter({ ...base, profile: 'opted' }).run(request);
        expect(fromOption.profile).toBe('opted');
        const fromEnv = await new MainChatAdapter({ ...base, env: { ...base.env, [MAIN_CHAT_PROFILE_ENV_VAR]: 'envd' } }).run(request);
        expect(fromEnv.profile).toBe('envd', 'the env override beats the built-in default');
        // Precedence: request wins over option, option wins over env.
        const all = await new MainChatAdapter({ ...base, profile: 'opted', env: { ...base.env, [MAIN_CHAT_PROFILE_ENV_VAR]: 'envd' } }).run({ ...request, profile: 'from-request' } as any);
        expect(all.profile).toBe('from-request');
    });

    it('never passes a model and says so — dsh headless has no --model flag', async () => {
        const adapter = new MainChatAdapter({ env: { [MAIN_CHAT_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run({ ...request, model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' });
        expect(result.modelApplied).toBe(false);
        expect(result.command?.join(' ')).not.toContain('--model');
        expect(result.stdout).not.toContain('DeepSeek-V4.1');
    });

    it('does not read ~/.dsh/.credentials.yaml — credentials belong to DSH', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dsh-cred-'));
        // A credentials file that would be impossible to miss if the adapter still read it.
        writeFileSync(
            join(dir, '.credentials.yaml'),
            'DEEPSEEK_API_KEY: sk-should-never-be-read\n',
            'utf8'
        );
        const homeDir = dir;
        mkdirSync(join(homeDir, '.dsh'), { recursive: true });
        writeFileSync(join(homeDir, '.dsh', '.credentials.yaml'), 'DEEPSEEK_API_KEY: sk-should-never-be-read\n', 'utf8');
        const adapter = new MainChatAdapter({ env: { [MAIN_CHAT_ENV_VAR]: '/bin/echo', PATH: '' }, homeDir });
        const result = await adapter.run({ ...request, env: { PATH: '' } });
        expect(result.ok).toBe(true);
        expect(result.stdout.includes('sk-should-never-be-read')).toBe(false);
        expect(result.stderr.includes('sk-should-never-be-read')).toBe(false);
    });

    it('blocks when dsh cannot be found', async () => {
        const adapter = new MainChatAdapter({ env: { [MAIN_CHAT_ENV_VAR]: '/nonexistent/dsh', PATH: '' }, homeDir: '/nonexistent' });
        const result = await adapter.run(request);
        expect(result.blocked).toBe(true);
        expect(result.reason).toBe('ADAPTER_UNAVAILABLE');
        expect(String(result.detail)).toContain(MAIN_CHAT_ENV_VAR);
    });
});

describe('adapter plumbing', () => {
    it('enforces the process timeout', async () => {
        const result = await spawnProcess('/bin/sleep', ['5'], { timeoutMs: 120 });
        expect(result.timedOut).toBe(true);
        expect(result.ok).toBe(false);
        expect(result.exitCode).toBe(null);
        expect(result.durationMs).toBeLessThan(4000);
    });

    it('captures a successful process', async () => {
        const result = await spawnProcess('/bin/echo', ['hello'], { timeoutMs: 5000 });
        expect(result.ok).toBe(true);
        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toBe('hello');
        expect(result.timedOut).toBe(false);
    });

    it('strips ESO credentials from the child env', () => {
        const clean = sanitizeChildEnv({
            HOME: '/Users/x',
            ESO_HOST_TOKEN: 'host-token',
            ESO_OPERATOR_TOKEN: 'operator-token',
            ESO_AUTH_TOKEN: 'auth-token',
            PATH: '/usr/bin',
        });
        expect(clean.ESO_HOST_TOKEN).toBe(undefined);
        expect(clean.ESO_OPERATOR_TOKEN).toBe(undefined);
        expect(clean.ESO_AUTH_TOKEN).toBe(undefined);
        expect(clean.HOME).toBe('/Users/x');
        expect(clean.PATH).toBe('/usr/bin');
    });
});
