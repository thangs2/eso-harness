import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { MatSlideToggleModule } from '@angular/material/slide-toggle';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
import type { ConsumerPluginDto, PluginPropertyDto } from '../../../../../../../libs/api-client/types.js';

@Component({
    selector: 'eso-consumer-plugins-page',
    standalone: true,
    imports: [FormsModule, MatButtonModule, MatFormFieldModule, MatInputModule, MatSelectModule, MatSlideToggleModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './consumer-plugins.page.html',
    styleUrl: './consumer-plugins.page.scss',
})
export class ConsumerPluginsPage implements OnInit {
    private readonly service = inject(ConsumerProfileService);
    private readonly route = inject(ActivatedRoute);
    private readonly router = inject(Router);
    readonly consumerId = this.route.snapshot.paramMap.get('id') || '';
    readonly plugins = signal<ConsumerPluginDto[]>([]);
    readonly selectedId = signal('');
    readonly selected = computed(() => this.plugins().find((plugin) => plugin.id === this.selectedId()) || null);
    readonly providers = computed(() => this.plugins().filter((plugin) => plugin.type === 'provider'));
    readonly hostCount = computed(() => this.plugins().filter((plugin) => plugin.type === 'host').length);
    readonly enabledCount = computed(() => this.providers().filter((plugin) => plugin.enabled).length);
    readonly healthyCount = computed(() => this.providers().filter((plugin) => plugin.health === 'healthy').length);
    readonly groups = computed(() => {
        const labels: Record<string, string> = { work: 'Work management', design: 'Design management', content: 'Content management', other: 'Other providers' };
        return Object.entries(labels).map(([id, label]) => ({ id, label, plugins: this.providers().filter((plugin) => (plugin.category || 'other') === id) })).filter((group) => group.plugins.length > 0);
    });
    readonly config = signal<Record<string, any>>({});
    readonly secrets = signal<Record<string, string>>({});
    readonly error = signal('');
    readonly saving = signal(false);
    readonly syncing = signal(false);
    readonly testResult = signal<any | null>(null);
    readonly syncResult = signal<any | null>(null);
    readonly projects = signal<any[]>([]);
    readonly projectsLoading = signal(false);
    readonly projectsError = signal('');
    readonly properties = computed(() => {
        const plugin = this.selected();
        if (!plugin) return [];
        return Object.entries(plugin.configSchema?.properties || {})
            .filter(([key]) => !(plugin.id === 'jira' && key === 'projectKey'))
            .map(([key, property]) => ({ key, property: property as PluginPropertyDto }));
    });

    ngOnInit(): void { this.load(); }

    private load(): Promise<void> {
        return this.service.getConsumerPlugins(this.consumerId)
            .then((plugins) => {
                this.plugins.set(plugins);
                const preferred = this.selectedId() && plugins.some((plugin) => plugin.id === this.selectedId() && plugin.type === 'provider')
                    ? this.selectedId()
                    : (plugins.find((plugin) => plugin.id === 'jira' && plugin.type === 'provider')?.id || plugins.find((plugin) => plugin.type === 'provider')?.id || '');
                this.selectId(preferred);
            })
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not load providers'));
    }

    select(plugin: ConsumerPluginDto): void { this.selectId(plugin.id); }

    private selectId(id: string): void {
        this.selectedId.set(id);
        const plugin = this.plugins().find((item) => item.id === id);
        const config = { ...(plugin?.config || {}) };
        if (plugin?.id === 'jira' && !config.projectKey) config.projectKey = '__none__';
        this.config.set(config);
        this.secrets.set({ ...(plugin?.secretRefs || {}) });
        this.testResult.set(null);
        this.syncResult.set(null);
        this.projects.set([]);
        this.projectsError.set('');
        if (plugin?.id === 'jira' && plugin.enabled) { void this.loadProjects(); }
    }

    hasMatchingProject(): boolean {
        const id = this.consumerId.toLowerCase();
        return this.projects().some((project) => project.key.toLowerCase() === id || project.name.toLowerCase() === id || project.name.toLowerCase().includes(id));
    }

    projectErrorLabel(reason: string): string {
        if (reason === 'SECRET_MISSING') return 'Control plane cannot read the API token. Set env:JIRA_API_TOKEN on the control-plane process.';
        if (reason === 'CONFIG_INCOMPLETE') return 'Base URL and email are required before loading projects.';
        return reason;
    }

    loadProjects(): void {
        const plugin = this.selected();
        if (!plugin || plugin.id !== 'jira') return;
        this.projectsLoading.set(true);
        this.projectsError.set('');
        this.service.getPluginProjects(this.consumerId, 'jira')
            .then((projects) => this.projects.set(projects))
            .catch((err) => this.projectsError.set(err?.detail || err?.message || 'Could not load projects'))
            .finally(() => this.projectsLoading.set(false));
    }

    categoryLabel(category: string): string {
        return ({ host: 'Host adapter', work: 'Work management', design: 'Design management', content: 'Content management' } as Record<string, string>)[category] || 'Provider';
    }

    pluginStatus(plugin: ConsumerPluginDto): string {
        if (!plugin.enabled) return 'disabled';
        if (plugin.health === 'healthy') return 'healthy';
        if (plugin.health === 'unreachable') return 'unreachable';
        if (this.missingFields(plugin).length > 0) return 'needs config';
        return 'configured';
    }

    isConfigured(plugin: ConsumerPluginDto): boolean { return this.missingFields(plugin).length === 0; }

    missingFields(plugin: ConsumerPluginDto): string[] {
        return (plugin.configSchema?.required || []).filter((key) => {
            const value = this.config()[key];
            return value === undefined || value === null || String(value).trim() === '';
        });
    }

    fieldValue(key: string): any { return this.config()[key] ?? ''; }
    secretValue(key: string): string { return this.secrets()[key] ?? ''; }
    setField(key: string, value: any): void { this.config.update((config) => ({ ...config, [key]: value })); }
    setSecret(key: string, value: string): void { this.secrets.update((secrets) => ({ ...secrets, [key]: value })); }

    fieldPlaceholder(key: string): string {
        return ({ baseUrl: 'https://company.atlassian.net', projectKey: 'ESO', email: 'you@company.com', fileKey: 'Figma file key', teamId: 'Penpot team id', databaseId: 'Notion database id', spaceKey: 'Confluence space key' } as Record<string, string>)[key] || '';
    }

    toggle(plugin: ConsumerPluginDto, enabled: boolean): void {
        this.savePayload(plugin, { enabled });
    }

    save(): void {
        const plugin = this.selected();
        if (!plugin) return;
        this.savePayload(plugin, { enabled: plugin.enabled });
    }

    private savePayload(plugin: ConsumerPluginDto, patch: { enabled: boolean }): void {
        this.saving.set(true);
        this.error.set('');
        this.service.configureConsumerPlugin(this.consumerId, plugin.id, {
            enabled: patch.enabled, config: this.config(), secretRefs: this.secrets(),
        })
            .then((result) => {
                if (!result.ok) {
                    this.error.set(result.reason + (result.missing?.length ? ': ' + result.missing.join(', ') : ''));
                    return;
                }
                void this.load().then(() => {
                    if (plugin.id === 'jira' && patch.enabled) this.loadProjects();
                });
            })
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not save provider'))
            .finally(() => this.saving.set(false));
    }

    test(): void {
        const plugin = this.selected();
        if (!plugin) return;
        this.service.testConsumerPlugin(this.consumerId, plugin.id)
            .then(async (result) => {
                await this.load();
                this.testResult.set(result);
                if (plugin.id === 'jira') this.loadProjects();
            })
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not test provider'));
    }

    sync(): void {
        const plugin = this.selected();
        if (!plugin) return;
        if (plugin.id === 'jira' && this.fieldValue('projectKey') === '__none__') {
            this.error.set('No Jira project linked. Choose a project or All accessible projects before syncing.');
            return;
        }
        this.syncing.set(true);
        this.syncResult.set(null);
        this.service.syncConsumerPlugin(this.consumerId, plugin.id)
            .then(async (result) => {
                await this.load();
                this.syncResult.set(result);
            })
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not sync provider'))
            .finally(() => this.syncing.set(false));
    }

    formatDate(value: string): string {
        try { return new Date(value).toLocaleString(); } catch { return value; }
    }

    openRegistry(): void { void this.router.navigate(['/plugins']); }
    openHosts(): void { void this.router.navigate(['/consumers', this.consumerId, 'settings'], { queryParams: { tab: 'workers' } }); }
    back(): void { void this.router.navigate(['/consumers', this.consumerId]); }
}
