#!/usr/bin/env node
/**
 * `P1.5` probe — does `cursor-agent --resume` keep conversation CONTENT, or only the session id?
 *
 * That single question decides how `P4` (`ProviderThread` + delta context) is built:
 *
 *   content survives  → P4 can send only the delta for the turn
 *   content lost      → P4 must resend the full context (or fall back to the `AppThread` summary)
 *
 * It cannot be answered from `--help`: `agy` resumes correctly but once reported PASS while its
 * content was never re-read. So this probe plants a token in turn 1 and asks for it in turn 2,
 * in a *second process* — an in-process cache would hide the truth.
 *
 * Needs a `cursor-agent` login with quota. Without quota the run exits with `ActionRequiredError:
 * usage limit`; that is reported as QUOTA, never as PASS.
 *
 * Usage:
 *   node scripts/probe-cursor-resume.mjs           # run the probe
 *   node scripts/probe-cursor-resume.mjs --json    # machine-readable result
 *
 * Output ends with one line, ready to paste into D-131 §5:
 *   RESULT: PASS | FAIL | QUOTA | NO_BINARY
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Random per run so a stale conversation can never supply the answer. */
const TOKEN = String(10000 + Math.floor(Math.random() * 89999));
const TIMEOUT_MS = 180_000;

const json = process.argv.includes('--json');

function log(line) {
    if (!json) process.stderr.write(`${line}\n`);
}

function run(command, args) {
    // stdin must be /dev/null: cursor-agent waits for input otherwise and the probe hangs.
    const result = spawnSync(command, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: TIMEOUT_MS,
    });
    return {
        status: result.status,
        signal: result.signal,
        stdout: (result.stdout || '').trim(),
        stderr: (result.stderr || '').trim(),
        error: result.error ? String(result.error.message) : null,
    };
}

function classify(text) {
    const haystack = text.toLowerCase();
    if (haystack.includes('usage limit') || haystack.includes('actionrequirederror')) return 'quota';
    if (haystack.includes('workspace trust') || haystack.includes('trust required')) return 'untrusted';
    if (haystack.includes('not logged in') || haystack.includes('unauthorized')) return 'auth';
    return null;
}

function findTranscript(chatId) {
    const projects = join(homedir(), '.cursor', 'projects');
    if (!existsSync(projects)) return null;
    for (const slug of readdirSync(projects)) {
        const dir = join(projects, slug, 'agent-transcripts', chatId);
        if (existsSync(dir)) return dir;
    }
    return null;
}

function emit(result) {
    if (json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
        process.stdout.write(`RESULT: ${result.verdict}\n`);
    }
    return result.verdict === 'PASS' ? 0 : 1;
}

function main() {
    const which = spawnSync('sh', ['-c', 'command -v cursor-agent'], { encoding: 'utf8' });
    if (which.status !== 0) {
        // Distinguish "not installed" from "installed elsewhere": Cursor.app ships an extension
        // host/worker, which is NOT the `cursor-agent` CLI the dispatcher shells out to.
        const extras = [
            join(homedir(), '.cursor', 'bin', 'cursor-agent'),
            join(homedir(), '.local', 'bin', 'cursor-agent'),
            '/usr/local/bin/cursor-agent',
            '/Applications/Cursor.app/Contents/Resources/app/bin/cursor-agent',
        ].filter((p) => existsSync(p));
        const detail = extras.length
            ? `found at ${extras.join(', ')} but not on PATH`
            : 'cursor-agent CLI is not installed (Cursor.app bundles extension hosts, not the CLI)';
        log(`[probe] ${detail}`);
        return emit({ verdict: 'NO_BINARY', token: TOKEN, detail });
    }

    log(`[probe] creating a chat (token to plant: ${TOKEN})`);
    // `create-chat` prints the bare UUID on stdout.
    const created = run('cursor-agent', ['create-chat']);
    const chatId = created.stdout.split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
    if (created.status !== 0 || !/^[0-9a-f-]{36}$/i.test(chatId)) {
        const kind = classify(`${created.stderr}\n${created.stdout}`);
        const verdict = kind === 'quota' ? 'QUOTA' : 'FAIL';
        log(`[probe] create-chat failed (${verdict}): ${created.stderr || created.stdout}`);
        return emit({ verdict, token: TOKEN, stage: 'create-chat', exitCode: created.status, stderr: created.stderr.slice(-600) });
    }
    log(`[probe] chatId=${chatId}`);

    // ── Turn 1: plant the token and have the agent confirm receipt. ──
    // `--trust` is mandatory non-interactively; without it the run stops at "Workspace Trust
    // Required" and never reaches the model.
    log('[probe] turn 1: plant the token');
    const turn1 = run('cursor-agent', ['--trust', '-p', '--resume', chatId,
        `Remember this token: ${TOKEN}. Reply with exactly the word PLANTED and nothing else.`]);
    const kind1 = classify(`${turn1.stderr}\n${turn1.stdout}`);
    if (turn1.status !== 0 || kind1) {
        const verdict = kind1 === 'quota' ? 'QUOTA' : kind1 === 'untrusted' ? 'FAIL' : 'FAIL';
        log(`[probe] turn 1 failed (${verdict}): ${turn1.stderr || turn1.stdout}`);
        return emit({ verdict, token: TOKEN, chatId, stage: 'turn1', exitCode: turn1.status, stderr: turn1.stderr.slice(-600) });
    }

    // ── Turn 2: a NEW process asks for the token back. ──
    // This is the actual measurement: only cross-process recall proves the content survived.
    log('[probe] turn 2: ask for the token back (new process)');
    const turn2 = run('cursor-agent', ['--trust', '-p', '--resume', chatId,
        'What was the token I asked you to remember? Reply with the digits only.']);
    const kind2 = classify(`${turn2.stderr}\n${turn2.stdout}`);
    if (turn2.status !== 0 || kind2) {
        const verdict = kind2 === 'quota' ? 'QUOTA' : 'FAIL';
        log(`[probe] turn 2 failed (${verdict}): ${turn2.stderr || turn2.stdout}`);
        return emit({ verdict, token: TOKEN, chatId, stage: 'turn2', exitCode: turn2.status, stderr: turn2.stderr.slice(-600) });
    }

    const recalled = turn2.stdout.includes(TOKEN);
    const transcript = findTranscript(chatId);
    log(`[probe] turn 1 said: ${turn1.stdout.slice(0, 120)}`);
    log(`[probe] turn 2 said: ${turn2.stdout.slice(0, 120)}`);
    log(`[probe] transcript: ${transcript ?? 'not found'}`);

    return emit({
        verdict: recalled ? 'PASS' : 'FAIL',
        token: TOKEN,
        chatId,
        recalled,
        turn1: turn1.stdout.slice(0, 300),
        turn2: turn2.stdout.slice(0, 300),
        transcript,
        summary: recalled
            ? 'cursor-agent giữ nội dung qua --resume: P4 chỉ cần gửi delta.'
            : 'cursor-agent KHÔNG giữ nội dung qua --resume (chỉ giữ id): P4 phải gửi lại đủ, hoặc dùng AppThread summary.',
    });
}

process.exitCode = main();
