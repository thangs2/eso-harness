import { ChangeDetectionStrategy, Component, OnInit, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
import type { PluginManifestDto } from '../../../../../../../libs/api-client/types.js';

@Component({
    selector: 'eso-plugins-page',
    standalone: true,
    imports: [FormsModule, MatButtonModule, MatFormFieldModule, MatInputModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './plugins.page.html',
    styleUrl: './plugins.page.scss',
})
export class PluginsPage implements OnInit {
    private readonly service = inject(ConsumerProfileService);
    private readonly router = inject(Router);
    readonly plugins = signal<PluginManifestDto[]>([]);
    readonly error = signal('');
    readonly installedCount = computed(() => this.plugins().filter((plugin) => plugin.installed).length);
    readonly providerCount = computed(() => this.plugins().filter((plugin) => plugin.type === 'provider').length);
    readonly hostCount = computed(() => this.plugins().filter((plugin) => plugin.type === 'host').length);
    readonly groups = computed(() => {
        const labels: Record<string, string> = { host: 'Hosts', work: 'Work management', design: 'Design management', content: 'Content management', other: 'Other' };
        return Object.entries(labels).map(([id, label]) => ({ id, label, plugins: this.plugins().filter((plugin) => (plugin.category || 'other') === id) })).filter((group) => group.plugins.length > 0);
    });
    readonly installing = signal(false);
    readonly installError = signal('');
    manifestJson = '';

    ngOnInit(): void {
        this.service.getPlugins()
            .then((plugins) => this.plugins.set(plugins))
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not load plugins'));
    }

    install(): void {
        this.installError.set('');
        let manifest: any;
        try { manifest = JSON.parse(this.manifestJson); } catch { this.installError.set('Manifest must be valid JSON'); return; }
        this.installing.set(true);
        this.service.installPlugin(manifest)
            .then((result) => {
                if (!result.ok) { this.installError.set(result.reason || 'Install failed'); return; }
                this.manifestJson = '';
                return this.service.getPlugins().then((plugins) => this.plugins.set(plugins));
            })
            .catch((err) => this.installError.set(err?.detail || err?.message || 'Install failed'))
            .finally(() => this.installing.set(false));
    }

    back(): void { void this.router.navigate(['/consumers']); }
}
