import { ChangeDetectionStrategy, Component, ElementRef, HostListener, OnInit, computed, effect, inject, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatCheckboxModule } from '@angular/material/checkbox';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
import { HostModelSheetComponent } from '../components/host-model-sheet.component.js';
import type { HostDto, HostRuntimeDto, HostRuntimeHealth, HostRuntimeKind, HostModelTier, HostModelTierDto } from '../../../../../../../libs/api-client/types.js';

const RUNTIME_KINDS: Array<{ value: HostRuntimeKind; label: string }> = [
    { value: 'ide-native', label: 'IDE native' },
    { value: 'cli', label: 'CLI' },
    { value: 'acp', label: 'ACP' },
];

const HEALTH_STATES: HostRuntimeHealth[] = ['unknown', 'healthy', 'degraded', 'offline'];

const MODEL_TIERS: HostModelTier[] = ['fast', 'balanced', 'reasoning'];

type TierForm = Record<HostModelTier, { model: string; effort: string }>;

function emptyTiers(): TierForm {
    return { fast: { model: '', effort: '' }, balanced: { model: '', effort: '' }, reasoning: { model: '', effort: '' } };
}

const HOST_CATALOG: Array<{ type: string; label: string; runtimeId: string; kind: HostRuntimeKind }> = [
    { type: 'cursor', label: 'Cursor', runtimeId: 'cursor-agent', kind: 'cli' },
    { type: 'agy', label: 'Antigravity', runtimeId: 'agy', kind: 'acp' },
    { type: 'dsh', label: 'DSH', runtimeId: 'dsh', kind: 'cli' },
    { type: 'claude', label: 'Claude', runtimeId: 'claude', kind: 'cli' },
    { type: 'codex', label: 'Codex', runtimeId: 'codex', kind: 'cli' },
    { type: 'paseo', label: 'Paseo', runtimeId: 'paseo', kind: 'acp' },
    { type: 'orca', label: 'Orca', runtimeId: 'orca', kind: 'acp' },
];

type DialogMode = 'register' | 'host' | 'runtime';

@Component({
    selector: 'eso-hosts-page',
    standalone: true,
    imports: [FormsModule, MatButtonModule, MatCheckboxModule, MatFormFieldModule, MatInputModule, MatSelectModule, HostModelSheetComponent],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './hosts.page.html',
    styleUrl: './hosts.page.scss',
})
export class HostsPage implements OnInit {
    private readonly service = inject(ConsumerProfileService);

    readonly runtimeKinds = RUNTIME_KINDS;
    readonly healthStates = HEALTH_STATES;
    readonly hostCatalog = HOST_CATALOG;
    readonly modelTiers = MODEL_TIERS;

    readonly loading = signal(true);
    readonly saving = signal(false);
    readonly error = signal<string | null>(null);
    readonly notice = signal<string | null>(null);
    readonly hosts = signal<HostDto[]>([]);
    readonly heartbeatBusy = signal<string | null>(null);
    readonly modelsDialogRuntime = signal<HostRuntimeDto | null>(null);
    readonly modelsSearch = signal('');

    readonly dialogOpen = signal(false);
    readonly dialogMode = signal<DialogMode>('register');
    readonly editingHostId = signal<string | null>(null);
    readonly editingRuntimeId = signal<string | null>(null);
    readonly submitted = signal(false);
    /** BUG-20: save failures belong inside the dialog, not on the page banner hidden by its backdrop. */
    readonly dialogError = signal('');
    readonly formHostId = signal('');
    readonly formHostType = signal('cursor');
    readonly formHostLabel = signal('');
    readonly formRuntimeId = signal('');
    readonly formRuntimeKind = signal<HostRuntimeKind>('cli');
    readonly formLeadEligible = signal(false);
    readonly formHealth = signal<HostRuntimeHealth>('unknown');
    readonly formRemoteUrl = signal('');
    readonly formModelTiers = signal<TierForm>(emptyTiers());

    private readonly dialogPanel = viewChild<ElementRef<HTMLElement>>('dialogPanel');
    private readonly hostIdInput = viewChild<ElementRef<HTMLInputElement>>('hostIdInput');

    readonly summary = computed(() => {
        const hosts = this.hosts();
        const runtimes = hosts.flatMap((host) => host.runtimes);
        const models = new Set<string>();
        for (const runtime of runtimes) for (const model of runtime.models) models.add(model);
        return {
            hosts: hosts.length,
            runtimes: runtimes.length,
            healthy: runtimes.filter((runtime) => runtime.health === 'healthy').length,
            models: models.size,
        };
    });

    /** Known host types: active when any registered host has this host type. */
    readonly catalogEntries = computed(() => HOST_CATALOG.map((item) => {
        const host = this.hosts().find((entry) => entry.hostType === item.type);
        return { ...item, state: host ? 'active' as const : 'not-registered' as const, host };
    }));

    readonly runtimeKeyPreview = computed(() => {
        const hostId = this.formHostId().trim() || 'host-id';
        const runtimeId = this.formRuntimeId().trim() || 'runtime-id';
        return `${hostId}:${runtimeId}`;
    });

    readonly dialogEyebrow = computed(() => {
        const mode = this.dialogMode();
        if (mode === 'host') return 'Host metadata';
        if (mode === 'runtime') return this.editingRuntimeId() ? 'Edit runtime' : 'New runtime';
        return 'New host';
    });

    readonly dialogTitle = computed(() => {
        const mode = this.dialogMode();
        if (mode === 'host') return `Edit ${this.editingHostId()}`;
        if (mode === 'runtime') return this.editingRuntimeId() ? `Edit ${this.editingHostId()}:${this.editingRuntimeId()}` : `Add runtime to ${this.editingHostId()}`;
        return 'Register host';
    });

    readonly saveLabel = computed(() => {
        if (this.saving()) return 'Saving…';
        if (this.dialogMode() === 'register') return 'Register';
        return 'Save changes';
    });

    readonly formError = computed(() => {
        if (this.dialogMode() !== 'runtime') {
            const hostId = this.formHostId().trim();
            if (!hostId) return 'Host ID is required.';
            if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(hostId)) return 'Host ID must be a lowercase slug: a-z, 0-9, dash, underscore.';
            if (this.dialogMode() === 'register' && this.hosts().some((host) => host.hostId === hostId)) return 'A host with this host ID already exists.';
            if (!this.formHostType().trim()) return 'Host type is required.';
            if (!this.formHostLabel().trim()) return 'Host label is required.';
        }
        if (this.dialogMode() === 'register' || (this.dialogMode() === 'runtime' && !this.editingRuntimeId())) {
            const runtimeId = this.formRuntimeId().trim();
            if (!runtimeId) return 'Runtime ID is required.';
            if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(runtimeId)) return 'Runtime ID must be a lowercase slug: a-z, 0-9, dash, underscore.';
            const host = this.hosts().find((entry) => entry.hostId === this.editingHostId() || entry.hostId === this.formHostId().trim());
            if (host && host.runtimes.some((runtime) => runtime.runtimeId === runtimeId)) return 'This host already has a runtime with this runtime ID.';
        }
        return '';
    });

    constructor() {
        effect(() => {
            if (!this.dialogOpen()) return;
            setTimeout(() => this.hostIdInput()?.nativeElement.focus());
        });
    }

    ngOnInit(): void {
        void this.load();
    }

    private load(): Promise<void> {
        this.loading.set(true);
        this.error.set(null);
        return this.service.getHosts()
            .then((hosts) => this.hosts.set(hosts.map((host) => ({
                ...host,
                runtimes: [...(host.runtimes || [])].sort((a, b) => a.runtimeId.localeCompare(b.runtimeId)),
            })).sort((a, b) => a.hostId.localeCompare(b.hostId))))
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not load hosts'))
            .finally(() => this.loading.set(false));
    }

    openRegister(): void {
        this.configureDialog('register', null);
        this.formHostId.set('');
        this.formHostType.set('cursor');
        this.formHostLabel.set('');
        this.formRuntimeId.set('');
        this.formRuntimeKind.set('cli');
        this.formLeadEligible.set(false);
        this.formHealth.set('unknown');
        this.formRemoteUrl.set('');
        this.formModelTiers.set(emptyTiers());
    }

    openRegisterFor(type: string): void {
        const item = HOST_CATALOG.find((entry) => entry.type === type);
        this.openRegister();
        if (item) {
            this.formHostId.set(item.type);
            this.formHostType.set(item.type);
            this.formHostLabel.set(item.label);
            this.formRuntimeId.set(item.runtimeId);
            this.formRuntimeKind.set(item.kind);
        }
    }

    openEditHost(host: HostDto): void {
        this.configureDialog('host', host.hostId);
        this.formHostId.set(host.hostId);
        this.formHostType.set(host.hostType);
        this.formHostLabel.set(host.label || '');
    }

    openAddRuntime(host: HostDto): void {
        this.configureDialog('runtime', host.hostId);
        this.formHostId.set(host.hostId);
        this.formHostType.set(host.hostType);
        this.formHostLabel.set(host.label || '');
        this.formRuntimeId.set('');
        this.formRuntimeKind.set('cli');
        this.formLeadEligible.set(false);
        this.formHealth.set('unknown');
        this.formRemoteUrl.set('');
        this.formModelTiers.set(emptyTiers());
    }

    openEditRuntime(host: HostDto, runtime: HostRuntimeDto): void {
        this.configureDialog('runtime', host.hostId);
        this.editingRuntimeId.set(runtime.runtimeId);
        this.formHostId.set(host.hostId);
        this.formHostType.set(host.hostType);
        this.formHostLabel.set(host.label || '');
        this.formRuntimeId.set(runtime.runtimeId);
        this.formRuntimeKind.set(runtime.runtimeKind);
        this.formLeadEligible.set(runtime.leadEligible);
        this.formHealth.set(runtime.health);
        this.formRemoteUrl.set(runtime.remoteUrl || '');
        const tiers = emptyTiers();
        for (const tier of MODEL_TIERS) {
            const value = runtime.modelTiers?.[tier];
            if (value) tiers[tier] = { model: value.model || '', effort: value.effort || '' };
        }
        this.formModelTiers.set(tiers);
    }

    private configureDialog(mode: DialogMode, hostId: string | null): void {
        this.dialogMode.set(mode);
        this.editingHostId.set(hostId);
        this.editingRuntimeId.set(null);
        this.submitted.set(false);
        this.notice.set(null);
        this.error.set(null);
        this.dialogError.set('');
        this.dialogOpen.set(true);
    }

    @HostListener('document:keydown.escape')
    onEscape(): void {
        if (this.modelsDialogRuntime()) { this.closeModels(); return; }
        if (this.dialogOpen() && !this.saving()) this.closeDialog();
    }

    closeDialog(): void {
        if (this.saving()) return;
        this.dialogOpen.set(false);
        this.dialogMode.set('register');
        this.editingHostId.set(null);
        this.editingRuntimeId.set(null);
        this.submitted.set(false);
        this.error.set(null);
        this.dialogError.set('');
    }

    trapFocus(event: KeyboardEvent): void {
        if (event.key !== 'Tab') return;
        const panel = this.dialogPanel()?.nativeElement;
        if (!panel) return;
        const focusable = Array.from(panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'));
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (!first || !last) return;
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    }

    save(): void {
        this.submitted.set(true);
        if (this.formError() || this.saving()) return;
        this.saving.set(true);
        this.error.set(null);
        this.dialogError.set('');
        const mode = this.dialogMode();
        const hostId = this.formHostId().trim();
        const hostType = this.formHostType();
        const label = this.formHostLabel().trim();
        const runtimeId = this.formRuntimeId().trim();
        const runtime: HostRuntimeDto = {
            hostId,
            hostType,
            runtimeId,
            runtimeKey: `${hostId}:${runtimeId}`,
            runtimeKind: this.formRuntimeKind(),
            models: this.findRuntime(hostId, runtimeId)?.models ?? [],
            defaultModel: this.findRuntime(hostId, runtimeId)?.defaultModel || '',
            leadEligible: this.formLeadEligible(),
            health: this.formHealth(),
            lastHeartbeat: this.findRuntime(hostId, runtimeId)?.lastHeartbeat ?? null,
            remoteUrl: this.formRemoteUrl().trim() || null,
            modelTiers: this.formModelTierPayload(),
        };
        const saveHost = mode === 'runtime' ? Promise.resolve(null) : this.service.saveHost({ hostId, hostType, label });
        saveHost
            .then(() => mode === 'host' ? null : this.service.saveHostRuntime(runtime))
            .then((savedRuntime) => {
                const savedId = savedRuntime?.runtimeKey || runtime.runtimeKey;
                if (mode === 'register') this.notice.set(`Host ${hostId} registered with runtime ${savedId}.`);
                else if (mode === 'host') this.notice.set(`Host ${hostId} updated.`);
                else this.notice.set(`Runtime ${savedId} saved.`);
                this.dialogOpen.set(false);
                this.editingHostId.set(null);
                this.editingRuntimeId.set(null);
                this.submitted.set(false);
                return this.load();
            })
            .catch((err) => this.dialogError.set(err?.detail || err?.message || 'Could not save host'))
            .finally(() => this.saving.set(false));
    }

    setTierModel(tier: HostModelTier, value: string): void {
        this.formModelTiers.update((tiers) => ({ ...tiers, [tier]: { ...tiers[tier], model: value } }));
    }

    setTierEffort(tier: HostModelTier, value: string): void {
        this.formModelTiers.update((tiers) => ({ ...tiers, [tier]: { ...tiers[tier], effort: value } }));
    }

    private formModelTierPayload(): Partial<Record<HostModelTier, HostModelTierDto>> | undefined {
        const payload: Partial<Record<HostModelTier, HostModelTierDto>> = {};
        const tiers = this.formModelTiers();
        for (const tier of MODEL_TIERS) {
            const model = tiers[tier].model.trim();
            if (!model) continue;
            const effort = tiers[tier].effort.trim();
            payload[tier] = effort ? { model, effort } : { model };
        }
        return Object.keys(payload).length ? payload : undefined;
    }

    tierSummary(runtime: HostRuntimeDto): string {
        const tiers = runtime.modelTiers;
        if (!tiers) return '';
        const names = MODEL_TIERS.filter((tier) => tiers[tier]?.model);
        return names.length ? `tiers ${names.join(' / ')}` : '';
    }

    private findRuntime(hostId: string, runtimeId: string): HostRuntimeDto | undefined {
        return this.hosts().find((host) => host.hostId === hostId)?.runtimes.find((runtime) => runtime.runtimeId === runtimeId);
    }

    sendHeartbeat(runtime: HostRuntimeDto): void {
        if (this.heartbeatBusy()) return;
        this.heartbeatBusy.set(runtime.runtimeKey);
        this.error.set(null);
        this.service.heartbeatHostRuntime(runtime.hostId, runtime.runtimeId)
            .then((updated) => {
                if (!updated) {
                    this.error.set(`Heartbeat response missing for ${runtime.runtimeKey}.`);
                    return;
                }
                const next: HostRuntimeDto = { ...runtime, ...updated, hostId: runtime.hostId, hostType: runtime.hostType, runtimeId: runtime.runtimeId, runtimeKey: runtime.runtimeKey };
                this.hosts.update((hosts) => hosts.map((host) => host.hostId === runtime.hostId
                    ? { ...host, runtimes: host.runtimes.map((item) => item.runtimeKey === runtime.runtimeKey ? next : item) }
                    : host));
                this.notice.set(`Heartbeat recorded for ${runtime.runtimeKey}.`);
            })
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not record heartbeat'))
            .finally(() => this.heartbeatBusy.set(null));
    }

    hostTypeLabel(type: string): string {
        return HOST_CATALOG.find((item) => item.type === type)?.label || type;
    }

    kindLabel(kind: HostRuntimeKind): string {
        return RUNTIME_KINDS.find((item) => item.value === kind)?.label || kind;
    }

    healthLabel(health: HostRuntimeHealth): string {
        return health.charAt(0).toUpperCase() + health.slice(1);
    }

    defaultModelOf(runtime: HostRuntimeDto): string {
        return runtime.defaultModel || runtime.models[0] || '';
    }

    openModels(runtime: HostRuntimeDto): void {
        this.modelsSearch.set('');
        this.modelsDialogRuntime.set(runtime);
    }

    closeModels(): void {
        this.modelsDialogRuntime.set(null);
    }

    heartbeatLabel(value: string | null): string {
        if (!value) return 'Never';
        const time = new Date(value).getTime();
        if (!Number.isFinite(time)) return value;
        const diff = Date.now() - time;
        if (diff < 60_000) return 'Just now';
        const minutes = Math.floor(diff / 60_000);
        if (minutes < 60) return `${minutes} min ago`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `${hours} h ago`;
        const days = Math.floor(hours / 24);
        if (days < 30) return `${days} d ago`;
        return new Date(time).toLocaleDateString();
    }
}
