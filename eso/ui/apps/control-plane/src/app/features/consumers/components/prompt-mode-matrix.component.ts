import { ChangeDetectionStrategy, Component } from '@angular/core';

interface MatrixRow {
    host: string;
    prompt: string;
    mode: 'A' | 'B' | 'SLP' | 'SWARM' | '—';
    protocol: string;
    target: string;
    tone: 'ok' | 'warn' | 'bad' | 'info';
}

/**
 * Prompt × host × mode × protocol matrix. This is reference material: it is rendered from the
 * documented contract (sdlc/02.governance/01.standard/17.prompt-mode-guideline.md §9) so an operator
 * can see which prompt triggers which execution path from which host before changing placement.
 */
@Component({
    selector: 'eso-prompt-mode-matrix',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './prompt-mode-matrix.component.html',
    styleUrl: './prompt-mode-matrix.component.scss',
})
export class PromptModeMatrixComponent {
    readonly rows: MatrixRow[] = [
        { host: 'AGY', prompt: 'review X', mode: '—', protocol: 'chat-native', target: 'AGY local', tone: 'ok' },
        { host: 'DSH', prompt: 'review X', mode: '—', protocol: 'chat-native', target: 'DSH local', tone: 'ok' },
        { host: 'Cursor', prompt: 'review X', mode: '—', protocol: 'chat-native', target: 'Cursor local', tone: 'ok' },
        { host: 'AGY', prompt: 'mode=A review X', mode: 'A', protocol: 'PreInvocation injectSteps → router → run', target: 'agy:agy', tone: 'ok' },
        { host: 'DSH', prompt: 'mode=A review X', mode: 'A', protocol: 'UserPromptSubmit additionalContext → router → run', target: 'dsh:main-chat', tone: 'ok' },
        { host: 'Cursor', prompt: 'mode=A review X', mode: 'A', protocol: 'skill mode-router → router → run', target: 'cursor:cursor-agent', tone: 'warn' },
        { host: 'AGY', prompt: 'mode=B review X', mode: 'B', protocol: 'inject → router → host-runtime dispatch', target: 'dsh:main-chat', tone: 'ok' },
        { host: 'DSH', prompt: 'mode=B review X', mode: 'B', protocol: 'inject → router → dispatch', target: 'agy:agy', tone: 'ok' },
        { host: 'Cursor', prompt: 'mode=B review X', mode: 'B', protocol: 'skill → router → dispatch', target: 'agy:agy', tone: 'warn' },
        { host: 'any', prompt: 'impl ESO-123 slp g', mode: 'SLP', protocol: 'SLP skill → subagents (default)', target: 'host hiện tại', tone: 'info' },
        { host: 'AGY', prompt: 'impl ESO-123 slp g swarm', mode: 'SWARM', protocol: 'inject → SLP skill → swarm workers + board', target: 'AGY local', tone: 'ok' },
        { host: 'AGY', prompt: 'impl ESO-123 slp g swarm=qc', mode: 'SWARM', protocol: 'inject → SLP skill → swarm chỉ phase qc', target: 'AGY local', tone: 'ok' },
        { host: 'DSH', prompt: 'impl ESO-123 slp g swarm', mode: 'SWARM', protocol: 'guard blocks (ESO_SWARM_SUPPORTED=1 to opt in)', target: '—', tone: 'bad' },
        { host: 'any', prompt: 'mode=B impl ESO-123 slp g swarm', mode: 'SWARM', protocol: 'router rejects (swarm stays local)', target: '—', tone: 'bad' },
        // `P5`: SLP + mode=B runs cross-host. SLP + mode=A is still rejected (locally the SLP skill
        // runs the pack itself), so the row splits instead of saying "not wired" for both.
        { host: 'any', prompt: 'mode=B impl ESO-123 slp g', mode: 'SLP', protocol: 'router → dispatch cross-host (mailbox khi NAT) → SLP skill ở host đích', target: 'host từ placement', tone: 'ok' },
        { host: 'any', prompt: 'mode=A impl ESO-123 slp g', mode: 'SLP', protocol: 'router rejects (local SLP skill runs the pack itself)', target: '—', tone: 'bad' },
        { host: 'any', prompt: 'mode=B … to=dsh:main-chat', mode: 'B', protocol: 'router rejects (target from placement)', target: '—', tone: 'bad' },
        { host: 'any', prompt: 'mode=A (no task)', mode: 'A', protocol: 'router rejects (task required)', target: '—', tone: 'bad' },
        { host: 'any', prompt: 'mode=auto …', mode: '—', protocol: 'not supported', target: '—', tone: 'bad' },
    ];

    statusText(tone: MatrixRow['tone']): string {
        return tone === 'ok' ? 'hard injector' : tone === 'warn' ? 'skill-followed' : tone === 'info' ? 'SLP path' : 'rejected';
    }
}
