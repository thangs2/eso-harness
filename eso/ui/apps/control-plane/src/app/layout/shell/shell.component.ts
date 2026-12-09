import { ChangeDetectionStrategy, Component, HostListener, computed, effect, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs/operators';
import { MatMenuModule } from '@angular/material/menu';
import { AuthService } from '../../core/auth/auth.service.js';
import { ConsumerProfileService } from '../../core/consumers/consumer-profile.service.js';
import { ConsumerRegistryStore } from '../../shared/consumer-registry/consumer-registry.store.js';
import { ShellSummaryStore } from '../../shared/shell-summary/shell-summary.store.js';
import type { ConsumerListResponse } from '../../../../../../libs/api-client/types.js';

const PAGE_LABELS: Record<string, string> = {
    consumers: 'Consumers',
    settings: 'Settings',
    flows: 'Flows',
    plugins: 'Providers',
    reconciliation: 'Reconciliation Guard',
    architecture: 'Architecture',
    learning: 'Learning',
    work: 'Work',
    hosts: 'Hosts',
    plugins_registry: 'Registry',
};

@Component({
    selector: 'eso-shell',
    standalone: true,
    imports: [RouterOutlet, RouterLink, RouterLinkActive, MatMenuModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './shell.component.html',
    styleUrl: './shell.component.scss',
})
export class ShellComponent {
    readonly auth = inject(AuthService);
    private readonly router = inject(Router);
    private readonly profiles = inject(ConsumerProfileService);
    private readonly registry = inject(ConsumerRegistryStore);
    private readonly shellSummary = inject(ShellSummaryStore);
    private readonly url = signal(this.router.url);
    readonly menuOpen = signal(false);
    readonly consumers = signal<ConsumerListResponse['items']>([]);
    readonly consumersLoaded = signal(false);
    // G-71 — layout/ must not import features/. The feature that owns gaps now publishes the count
    // into this shared store, and the shell reads it for the consumer it is displaying, so a stale
    // publish for another consumer cannot show up as this consumer's badge.
    readonly reconGapsCount = computed(() => this.shellSummary.openGapCountFor(this.consumerId() ?? ''));
    readonly consumerStatus = computed(() => {
        const status = this.activeConsumer()?.status;
        return status || (this.consumersLoaded() ? 'ready' : 'loading');
    });

    readonly initials = computed(() => this.auth.user().slice(0, 2).toUpperCase());
    readonly consumerId = computed(() => {
        const match = /^\/consumers\/([^/?]+)/.exec(this.url());
        if (match?.[1] && match[1] !== '') return match[1];
        const query = this.url().split('?')[1] || '';
        return this.onObservatory()
            ? (new URLSearchParams(query).get('consumer') || new URLSearchParams(query).get('project'))
            : null;
    });
    readonly onObservatory = computed(() => {
        const path = this.url().split('?')[0];
        return path === '/observatory' || path.startsWith('/observatory/') || path.startsWith('/work-overview');
    });
    readonly onGraph = computed(() => this.url().startsWith('/event-graph'));
    readonly onOffice = computed(() => this.url().startsWith('/office'));
    readonly onRequests = computed(() => this.url().startsWith('/observatory/requests'));
    readonly activeConsumer = computed(() => this.consumers().find((item) => item.id === this.consumerId()) ?? null);
    readonly paletteOpen = signal(false);
    readonly paletteQuery = signal('');
    readonly paletteResults = computed(() => {
        const query = this.paletteQuery().trim().toLowerCase();
        const pages = [
            { label: 'Consumers', path: '/consumers', group: 'Operate' },
            { label: 'Observatory', path: '/observatory', group: 'Operate' },
            { label: 'Office 3D', path: '/office', group: 'Operate' },
            { label: 'Hosts', path: '/hosts', group: 'System' },
            { label: 'Registry', path: '/plugins', group: 'System' },
        ];
        const id = this.consumerId();
        const consumerPages = id
            ? [
                { label: 'Consumer overview', path: `/consumers/${id}`, group: 'Consumer' },
                { label: 'Reconciliation Guard', path: `/consumers/${id}/reconciliation`, group: 'Consumer' },
                { label: 'Settings', path: `/consumers/${id}/settings`, group: 'Consumer' },
                { label: 'Flows', path: `/consumers/${id}/flows`, group: 'Consumer' },
                { label: 'Providers', path: `/consumers/${id}/plugins`, group: 'Consumer' },
                { label: 'Architecture', path: `/consumers/${id}/architecture`, group: 'Consumer' },
                { label: 'Learning', path: `/consumers/${id}/learning`, group: 'Consumer' },
                { label: 'Office 3D', path: `/office?consumer=${id}`, group: 'Consumer' },
            ]
            : [];
        const consumers = this.consumers().map((item) => ({ label: `Consumer · ${item.name || item.id}`, path: `/consumers/${item.id}`, group: 'Consumers' }));
        const all = [...consumerPages, ...pages, ...consumers];
        return (query ? all.filter((item) => `${item.label} ${item.group}`.toLowerCase().includes(query)) : all).slice(0, 12);
    });
    readonly pageLabel = computed(() => {
        const parts = this.url().split('?')[0].split('/').filter(Boolean);
        const last = parts[parts.length - 1] || 'consumers';
        if (parts.length === 1 && last === 'consumers') return 'Consumers';
        return PAGE_LABELS[last] ?? last;
    });

    constructor() {
        effect(() => {
            if (this.auth.isAuthenticated()) {
                this.registry.version();
                this.loadConsumers();
            }
        });
        this.loadConsumers();
        this.router.events.pipe(filter((event) => event instanceof NavigationEnd)).subscribe((event) => {
            this.url.set((event as NavigationEnd).urlAfterRedirects);
            this.menuOpen.set(false);
        });
    }

    private loadConsumers(): void {
        this.profiles.list().then((result) => {
            this.consumers.set(result.items ?? []);
            this.consumersLoaded.set(true);
        }).catch(() => {
            this.consumers.set([]);
            this.consumersLoaded.set(true);
        });
    }

    @HostListener('document:keydown', ['$event'])
    onKeydown(event: KeyboardEvent): void {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault();
            this.paletteOpen.set(true);
        }
    }

    setPaletteQuery(event: Event): void {
        this.paletteQuery.set((event.target as HTMLInputElement).value);
    }

    go(path: string): void {
        this.paletteOpen.set(false);
        this.paletteQuery.set('');
        void this.router.navigateByUrl(path);
    }

    logout(): void {
        this.auth.clear();
        void this.router.navigateByUrl('/login');
    }
}
