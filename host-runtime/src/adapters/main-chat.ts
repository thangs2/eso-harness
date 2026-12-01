/**
 * Main-chat adapter — last-resort fallback to the DSH headless model.
 *
 * The host owns execution: this spawns the locally installed DSH CLI in headless mode.
 * It is used only after provider adapters are exhausted (quota/auth/transport).
 *
 * TWO LIMITS this adapter states rather than hides (measured 2026-12-01):
 *
 *   1. **The model is owned by the DSH profile.** `dsh --profile headless --help` has no `--model`
 *      flag, so `request.model` is NOT passed and NOT applied. ESO's config still names a model for
 *      `dsh:main-chat`; that entry describes what the profile is expected to run, it does not
 *      command it. `modelApplied: false` is reported back so a caller cannot mistake description
 *      for control.
 *   2. **Credentials belong to DSH.** The CLI resolves its own provider keys from its profile and
 *      credential store; this adapter no longer reads `~/.dsh/.credentials.yaml`. A missing key is
 *      DSH's `MISSING_CREDENTIAL` on stderr, which is the honest signal.
 */

import { join } from 'node:path';
import type { AdapterRequest, AdapterResult, ExecutableAdapterOptions, HostAdapter } from './types';
import { DEFAULT_TIMEOUT_MS, blockedResult, resolveExecutable, sanitizeChildEnv, spawnProcess } from './types';

export const MAIN_CHAT_ENV_VAR = 'ESO_MAIN_CHAT_BIN';

export function mainChatCandidates(homeDir: string): string[] {
    return [join(homeDir, '.local', 'bin', 'dsh')];
}

/** Profile the adapter boots. Overridable per call, per adapter, per env — never hard-coded only. */
export const MAIN_CHAT_PROFILE_ENV_VAR = 'ESO_MAIN_CHAT_PROFILE';
export const DEFAULT_MAIN_CHAT_PROFILE = 'headless';

export interface MainChatAdapterOptions extends ExecutableAdapterOptions {
    profile?: string;
    /** The env the child is spawned with; kept separate so tests can pass a clean one. */
    requestEnv?: Record<string, string | undefined>;
}

export class MainChatAdapter implements HostAdapter {
    readonly name = 'main-chat';
    private readonly options: MainChatAdapterOptions;

    constructor(options: MainChatAdapterOptions = {}) {
        this.options = options;
    }

    /**
     * Resolution order: `request.profile` → adapter option → the env the child will be spawned with
     * (`request.env` → `options.env` → `process.env`) → `headless`.
     *
     * The env layers must match what `run()` actually passes to the child. An earlier version read
     * only `options.env` / `options.requestEnv`, so in production — `new MainChatAdapter()` with no
     * options — `ESO_MAIN_CHAT_PROFILE` set in the shell was silently ignored and every run fell
     * back to `headless`. Measured before the fix: `ESO_MAIN_CHAT_PROFILE=custom` → `headless`.
     */
    profileFor(request?: AdapterRequest): string {
        const typed = request as (AdapterRequest & { profile?: string }) | undefined;
        const fromEnv = request?.env?.[MAIN_CHAT_PROFILE_ENV_VAR]
            ?? this.options.env?.[MAIN_CHAT_PROFILE_ENV_VAR]
            ?? this.options.requestEnv?.[MAIN_CHAT_PROFILE_ENV_VAR]
            ?? process.env[MAIN_CHAT_PROFILE_ENV_VAR];
        const candidate = [typed?.profile, this.options.profile, fromEnv].find(
            (value) => typeof value === 'string' && value.trim()
        );
        return (candidate as string | undefined)?.trim() || DEFAULT_MAIN_CHAT_PROFILE;
    }

    resolve(): string | null {
        return resolveExecutable({
            command: 'dsh',
            env: this.options.env,
            homeDir: this.options.homeDir ?? process.env.HOME ?? '',
            envVar: MAIN_CHAT_ENV_VAR,
            extraCandidates: mainChatCandidates(this.options.homeDir ?? process.env.HOME ?? ''),
            platform: this.options.platform,
        });
    }

    async run(request: AdapterRequest): Promise<AdapterResult> {
        const executable = this.resolve();
        if (!executable) {
            return blockedResult({
                adapter: this.name,
                reason: 'ADAPTER_UNAVAILABLE',
                detail: `dsh not found (checked ${MAIN_CHAT_ENV_VAR}, PATH and ~/.local/bin)`,
            });
        }
        const profile = this.profileFor(request);
        const args = ['--profile', profile, '--approval-policy', 'never', request.prompt];
        // No model and no key are injected: `dsh` has no `--model` flag, and it resolves its own
        // provider credentials. Whatever key the CLI needs must come from its own store — passing
        // one from here would be this adapter playing provider, which is not its job.
        const result = await spawnProcess(executable, args, {
            cwd: request.cwd,
            env: sanitizeChildEnv({ ...(request.env ?? this.options.env ?? process.env), DSH_SKIP_MEMORY: '1' }),
            timeoutMs: request.timeoutMs || DEFAULT_TIMEOUT_MS,
        });
        return {
            adapter: this.name,
            command: [executable, '--profile', profile, '--approval-policy', 'never', '<prompt>'],
            profile,
            modelApplied: false,
            ok: result.ok,
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            durationMs: result.durationMs,
            timedOut: result.timedOut,
            blocked: Boolean(result.spawnError),
            dry: false,
            reason: result.spawnError ? 'ADAPTER_UNAVAILABLE' : undefined,
            detail: result.spawnError,
        };
    }
}
