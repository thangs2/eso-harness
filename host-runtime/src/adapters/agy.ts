/**
 * AGY adapter — Mode A deterministic CLI.
 *
 * Spawns the Antigravity CLI on the host:
 *   <agy> --model <model> [-p <prompt>]
 * The prompt must be the value of `-p`; the CLI otherwise treats the next flag as the prompt.
 * Nothing here runs on ESO.
 */

import { join } from 'node:path';
import type { AdapterRequest, AdapterResult, ExecutableAdapterOptions, HostAdapter } from './types';
import { DEFAULT_TIMEOUT_MS, blockedResult, resolveExecutable, sanitizeChildEnv, spawnProcess, unwrapJsonOutput } from './types';
import { waitNamedLock } from '../named-lock';

export const AGY_ENV_VAR = 'ESO_AGY_BIN';

/** Effort values the AGY CLI accepts (`agy --effort`). */
export const AGY_EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export function agyEffortArgs(effort: string | undefined): string[] {
    const value = (effort ?? '').trim().toLowerCase();
    return (AGY_EFFORT_VALUES as readonly string[]).includes(value) ? ['--effort', value] : [];
}

export function agyCandidates(homeDir: string): string[] {
    return [join(homeDir, '.gemini', 'bin', 'agy'), join(homeDir, '.local', 'bin', 'agy')];
}

export class AgyAdapter implements HostAdapter {
    readonly name = 'agy';
    private readonly options: ExecutableAdapterOptions;

    constructor(options: ExecutableAdapterOptions = {}) {
        this.options = options;
    }

    resolve(): string | null {
        return resolveExecutable({
            command: 'agy',
            env: this.options.env,
            homeDir: this.options.homeDir ?? process.env.HOME ?? '',
            envVar: AGY_ENV_VAR,
            extraCandidates: agyCandidates(this.options.homeDir ?? process.env.HOME ?? ''),
            platform: this.options.platform,
        });
    }

    async run(request: AdapterRequest): Promise<AdapterResult> {
        const executable = this.resolve();
        if (!executable) {
            return blockedResult({
                adapter: this.name,
                reason: 'ADAPTER_UNAVAILABLE',
                detail: `agy not found (checked ${AGY_ENV_VAR}, PATH and ~/.gemini/bin)`,
            });
        }

        const effortArgs = agyEffortArgs(request.effort);
        const timeoutMs = request.timeoutMs || DEFAULT_TIMEOUT_MS;
        // `-p` CONSUMES the next argument, so the prompt must never be followed by a flag:
        // `-p "<prompt>" --output-format json` makes agy take `--output-format` as the prompt and
        // silently drop the real one. `-p=<prompt>` is the only order that cannot go wrong.
        // `--print-timeout` requires a unit ("60" is rejected: missing unit in duration), and it
        // must not exceed the outer spawn timeout or the CLI is killed before it can answer.
        const printTimeout = `${Math.max(1, Math.floor(timeoutMs / 1000) - 1)}s`;
        const resume = String(request.sessionId ?? '').trim();
        const args = [
            '--model', request.model,
            ...effortArgs,
            '--print-timeout', printTimeout,
            ...(resume ? ['--conversation', resume] : []),
            '--output-format', 'json',
            `-p=${request.prompt}`,
        ];
        // Creating a conversation is the one unsafe operation to run concurrently: `P1.5` measured
        // that two simultaneous NEW runs make the `agy --hub` daemon answer one of them with
        // `empty conversation id`. Resuming an existing conversation is safe in parallel, so the
        // lock is taken ONLY when there is no session id to resume.
        const lock = resume
            ? null
            // Merge adapter options into the request env: `request.env` is the child's sanitised env
            // and may not carry ESO_CONFIG_CACHE_DIR, which would put the lock in a different directory
            // than the rest of this host's state.
            : await waitNamedLock('agy-create', {
                env: { ...(this.options.env ?? process.env), ...(request.env ?? {}) },
                timeoutMs: Math.min(30_000, timeoutMs),
            });
        let result;
        try {
            result = await spawnProcess(executable, args, {
                cwd: request.cwd,
            // The host-runtime already emits the Mode A prompt/worker observations.
            // Prevent the child AGY hook from double-posting the worker prompt.
                env: sanitizeChildEnv({ ...(request.env ?? this.options.env ?? process.env), ESO_OBSERVE_DISABLED: '1' }),
                timeoutMs,
            });
        } finally {
            // Released even if the spawn threw: a leaked lock would block every later new run.
            lock?.release();
        }
        const unwrapped = unwrapJsonOutput(result.stdout);

        return {
            adapter: this.name,
            command: [executable, '--model', request.model, ...effortArgs, '--output-format', 'json', '-p=<prompt>'],
            ok: result.ok,
            exitCode: result.exitCode,
            // Plain text, not the JSON envelope: deriveOutcome/evidence read the reply.
            stdout: unwrapped.text,
            stderr: result.stderr,
            ...(unwrapped.sessionId ? { sessionId: unwrapped.sessionId } : {}),
            durationMs: result.durationMs,
            timedOut: result.timedOut,
            blocked: Boolean(result.spawnError),
            dry: false,
            reason: result.spawnError ? 'ADAPTER_UNAVAILABLE' : undefined,
            detail: result.spawnError,
        };
    }
}
