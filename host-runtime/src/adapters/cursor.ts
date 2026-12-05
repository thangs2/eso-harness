/**
 * Cursor adapter — Mode A deterministic CLI.
 *
 * Spawns the Cursor agent CLI on the host:
 *   <cursor-agent> --trust -p --model <model> <prompt>
 * `--trust` avoids the interactive workspace-trust prompt in non-interactive `-p` mode.
 * `cursor-agent` is frequently NOT on PATH (it lives in Cursor's agent-cli folder), so the binary
 * is resolved explicitly. Nothing here runs on ESO.
 *
 * Effort: the Cursor CLI has no `--effort` flag, so this adapter NEVER invents one. Cursor encodes
 * effort in parameterized model ids (e.g. `claude-opus-4-8[context=1m,effort=high]`); when the
 * resolved model already carries `effort=`, it is left untouched. Otherwise the effort is recorded
 * in evidence only (model resolution + observation evidence).
 */

import { join } from 'node:path';
import type { AdapterRequest, AdapterResult, ExecutableAdapterOptions, HostAdapter } from './types';
import { DEFAULT_TIMEOUT_MS, blockedResult, resolveExecutable, sanitizeChildEnv, spawnProcess, unwrapJsonOutput } from './types';

export const CURSOR_AGENT_ENV_VAR = 'ESO_CURSOR_AGENT_BIN';

/** Absolute locations known to ship the Cursor agent CLI (PATH is often missing it). */
export function cursorAgentCandidates(homeDir: string): string[] {
    return [
        join(
            homeDir,
            'Library',
            'Application Support',
            'Cursor',
            'User',
            'globalStorage',
            'anysphere.cursor-agent-worker',
            'agent-cli',
            '.local',
            'bin',
            'cursor-agent',
        ),
        join(homeDir, '.cursor', 'bin', 'cursor-agent'),
        join(homeDir, '.local', 'bin', 'cursor-agent'),
    ];
}

export class CursorAdapter implements HostAdapter {
    readonly name = 'cursor';
    private readonly options: ExecutableAdapterOptions;

    constructor(options: ExecutableAdapterOptions = {}) {
        this.options = options;
    }

    /** Absolute path to the CLI, or null when it cannot be found. */
    resolve(): string | null {
        return resolveExecutable({
            command: 'cursor-agent',
            env: this.options.env,
            homeDir: this.options.homeDir ?? process.env.HOME ?? '',
            envVar: CURSOR_AGENT_ENV_VAR,
            extraCandidates: cursorAgentCandidates(this.options.homeDir ?? process.env.HOME ?? ''),
            platform: this.options.platform,
        });
    }

    async run(request: AdapterRequest): Promise<AdapterResult> {
        const executable = this.resolve();
        if (!executable) {
            return blockedResult({
                adapter: this.name,
                reason: 'ADAPTER_UNAVAILABLE',
                detail: `cursor-agent not found (checked ${CURSOR_AGENT_ENV_VAR}, PATH and Cursor agent-cli folders)`,
            });
        }

        // Deliberately no --effort: cursor-agent does not support it (effort lives in the model id).
        // `--trust` is mandatory non-interactively (measured in P1.5: without it the run stops at
        // "Workspace Trust Required" and never reaches the model). `--output-format json` is where
        // `session_id` comes from, so the next step can resume this chat instead of replaying it.
        const resume = String(request.sessionId ?? '').trim();
        const args = [
            '--trust', '--model', request.model,
            '--output-format', 'json',
            ...(resume ? ['--resume', resume] : []),
            // `-p` is `--print`, a BOOLEAN flag — measured 2026-12-05 on `cursor-agent`
            // 2026.12.02: `-p=<prompt>` is parsed as `-=<prompt>` and dies with
            // "unknown option '-=<prompt>'" before the model is reached. The prompt is the
            // positional argument, so it goes LAST — after every flag, so it can swallow nothing.
            '--print', request.prompt,
        ];
        const result = await spawnProcess(executable, args, {
            cwd: request.cwd,
            env: sanitizeChildEnv(request.env ?? this.options.env ?? process.env),
            timeoutMs: request.timeoutMs || DEFAULT_TIMEOUT_MS,
        });
        const unwrapped = unwrapJsonOutput(result.stdout);

        return {
            adapter: this.name,
            // Prompt arg is masked: adapter results are logged and must not carry the prompt body.
            command: [executable, '--trust', '--model', request.model, '--output-format', 'json', ...(resume ? ['--resume', '<sessionId>'] : []), '--print', '<prompt>'],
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
