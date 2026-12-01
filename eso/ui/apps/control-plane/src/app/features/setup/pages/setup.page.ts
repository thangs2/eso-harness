import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatSelectModule } from '@angular/material/select';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';

@Component({
    selector: 'eso-setup-page',
    standalone: true,
    imports: [FormsModule, MatButtonModule, MatFormFieldModule, MatInputModule, MatSlideToggleModule, MatCheckboxModule, MatSelectModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './setup.page.html',
    styleUrl: './setup.page.scss',
})
export class SetupPage {
    private readonly service = inject(ConsumerProfileService);
    private readonly router = inject(Router);

    readonly steps = [
        { n: 1, label: 'Repo' },
        { n: 2, label: 'Consumer' },
        { n: 3, label: 'Observe' },
        { n: 4, label: 'Preview' },
    ];
    readonly eventKinds = [
        { id: 'prompt.submitted', label: 'Prompt request', description: 'Request sent by the user to the host.' },
        { id: 'turn.completed', label: 'Turn result', description: 'Turn result and status.' },
        { id: 'turn.no_evidence', label: 'Turn result (no file evidence)', description: 'The turn closed but produced no file evidence.' },
        { id: 'tool.called', label: 'Tool call', description: 'Tool/MCP call and result.' },
        { id: 'file.changed', label: 'File change', description: 'File changed during the turn.' },
    ];

    readonly step = signal(1);
    readonly furthest = signal(1);
    readonly root = signal('');
    readonly consumerId = signal('');
    readonly name = signal('');
    readonly sdlcRoot = signal('sdlc');
    readonly consent = signal(true);
    readonly events = signal<string[]>(['prompt.submitted', 'turn.completed', 'turn.no_evidence', 'tool.called']);
    readonly jevMode = signal<'off' | 'shadow' | 'active'>('off');
    readonly saving = signal(false);
    readonly error = signal<string | null>(null);
    readonly errorCode = signal('');
    readonly rootResolving = signal(false);
    readonly rootError = signal<string | null>(null);
    readonly rootErrorCode = signal('');

    toggleEvent(id: string): void {
        this.events.set(this.events().includes(id) ? this.events().filter((event) => event !== id) : [...this.events(), id]);
    }

    selectAllEvents(): void {
        this.events.set(this.eventKinds.map((event) => event.id));
    }

    clearEvents(): void {
        this.events.set([]);
    }

    back(): void {
        this.error.set(null);
        this.errorCode.set('');
        this.step.set(Math.max(1, this.step() - 1));
    }

    next(): void {
        const error = this.validate();
        if (error) { this.errorCode.set(error.code); this.error.set(error.message); return; }
        this.error.set(null);
        this.errorCode.set('');
        const next = Math.min(4, this.step() + 1);
        this.step.set(next);
        this.furthest.set(Math.max(this.furthest(), next));
    }

    validate(): { code: string; message: string } | null {
        if (this.step() === 1 && !this.root().trim()) return { code: 'SETUP_ROOT_REQUIRED', message: 'Root repo is required.' };
        if (this.step() === 3 && this.jevMode() !== 'off' && !this.consent()) return { code: 'SETUP_JEV_NEEDS_CONSENT', message: 'JEV shadow/active requires observation consent.' };
        if (this.step() === 2) {
            if (!/^[a-z][a-z0-9-]{1,31}$/.test(this.consumerId())) return { code: 'SETUP_ID_INVALID', message: 'Consumer id must be a lowercase slug (2–32 characters).' };
            if (!this.name().trim()) return { code: 'SETUP_NAME_REQUIRED', message: 'Consumer name is required.' };
            if (!this.sdlcRoot().trim()) return { code: 'SETUP_SDLC_ROOT_REQUIRED', message: 'SDLC root is required.' };
        }
        return null;
    }

    onRootFolder(event: Event): void {
        const input = event.target as HTMLInputElement;
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        const name = relative.split('/')[0];
        if (!name) return;
        this.rootResolving.set(true);
        this.rootError.set(null);
        this.service.resolveDirectory(name)
            .then((result) => {
                if (result.matches.length === 1) {
                    this.root.set(result.matches[0]);
                    return;
                }
                if (result.matches.length === 0) {
                    this.rootErrorCode.set('SETUP_ROOT_UNRESOLVED');
                    this.rootError.set(`Folder "${name}" is not inside the control-plane filesystem root.`);
                    return;
                }
                this.rootErrorCode.set('SETUP_ROOT_AMBIGUOUS');
                this.rootError.set(`Multiple folders named "${name}". Choose a more specific repository folder.`);
            })
            .catch((err) => {
                this.rootErrorCode.set('SETUP_UPSTREAM_FAILED');
                this.rootError.set(err?.detail || err?.message || 'Could not resolve selected folder');
            })
            .finally(() => this.rootResolving.set(false));
    }

    apply(): void {
        const invalid = this.validate();
        if (invalid) { this.errorCode.set(invalid.code); this.error.set(invalid.message); return; }
        this.saving.set(true);
        this.error.set(null);
        this.errorCode.set('');
        this.service
            .createSetup({
                id: this.consumerId().trim(),
                name: this.name().trim(),
                root: this.root().trim(),
                sdlcRoot: this.sdlcRoot().trim(),
                profile: {
                    canonical: { agents: 'agents', harness: '.harness' },
                    observation: { consent: this.consent(), events: this.events() },
                    integration: { jev: { mode: this.jevMode(), consent: this.consent() } },
                },
            })
            .then((result) => this.router.navigate(['/consumers', result.id], { queryParams: { created: '1' } }))
            .catch((error) => {
                const status = (error as { status?: number })?.status;
                this.errorCode.set(status === 401 || status === 403 ? 'SETUP_DENIED' : 'SETUP_UPSTREAM_FAILED');
                this.error.set((error as { detail?: string; message?: string })?.detail || (error as Error)?.message || 'Unable to create consumer');
            })
            .finally(() => this.saving.set(false));
    }
}
