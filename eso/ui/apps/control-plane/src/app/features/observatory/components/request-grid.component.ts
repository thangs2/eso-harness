import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { RouterLink } from '@angular/router';
import { CONTROL_PLANE_API_CLIENT } from '../../../core/tokens.js';
import { statusTone, verdictTone } from '../../../shared/status-tone.js';
import type { HostDto, PromptSummaryDto, RequestSummaryDto } from '../../../../../../../libs/api-client/types.js';

const PAGE_SIZE = 50;

const HOST_META: Record<string, { label: string; color: string }> = {
    cursor: { label: 'Cursor', color: '#22d3ee' },
    agy: { label: 'AGY', color: '#c084fc' },
    antigravity: { label: 'Antigravity', color: '#c084fc' },
    claude: { label: 'Claude', color: '#f59e0b' },
    codex: { label: 'Codex', color: '#4ec97a' },
    dsh: { label: 'DSH', color: '#5aa9ff' },
    orca: { label: 'Orca', color: '#f472b6' },
    paseo: { label: 'Paseo', color: '#2dd4bf' },
};

interface ConversationGroup {
    conversationId: string;
    host: string;
    items: RequestSummaryDto[];
    latest: string;
}

@Component({
    selector: 'eso-request-grid',
    standalone: true,
    imports: [MatButtonModule, RouterLink],
    templateUrl: './request-grid.component.html',
    styleUrl: './request-grid.component.scss',
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RequestGridComponent {
    readonly consumerId = input.required<string>();
    readonly streamTrace = output<string>();
    private readonly api = inject(CONTROL_PLANE_API_CLIENT, { optional: true });

    readonly PAGE_SIZE = PAGE_SIZE;
    readonly requests = signal<RequestSummaryDto[]>([]);
    readonly loading = signal(false);
    readonly error = signal('');
    readonly query = signal('');
    readonly hostFilter = signal('all');
    readonly hosts = signal<HostDto[]>([]);
    readonly prompts = signal<PromptSummaryDto[]>([]);
    readonly expanded = signal<Set<string>>(new Set());
    readonly groupByConversation = signal(true);
    readonly failuresOnly = signal(false);
    /** Set from the band summary's "View mismatches" CTA, or by the local checkbox. */
    readonly mismatchOnlyRequested = input(false);
    readonly mismatchOnlyLocal = signal(false);
    readonly mismatchOnly = computed(() => this.mismatchOnlyRequested() || this.mismatchOnlyLocal());
    readonly offset = signal(0);

    readonly filtered = computed(() => {
        const query = this.query().trim().toLowerCase();
        const host = this.hostFilter();
        return this.requests().filter((row) => {
            if (host !== 'all' && row.hostId !== host) return false;
            if (this.failuresOnly() && !row.hasFailures) return false;
            // Only a reported mismatch counts; a turn without JEV evidence is not a mismatch.
            if (this.mismatchOnly() && row.jev?.match !== false) return false;
            if (!query) return true;
            return [row.id, row.traceId, row.workerId, row.userQuery, row.model, row.conversationId].some((value) =>
                String(value || '').toLowerCase().includes(query),
            );
        });
    });

    readonly paged = computed(() => this.filtered().slice(this.offset(), this.offset() + PAGE_SIZE));
    readonly pageStart = computed(() => (this.filtered().length ? this.offset() + 1 : 0));
    readonly pageEnd = computed(() => Math.min(this.offset() + this.paged().length, this.filtered().length));

    readonly groups = computed<ConversationGroup[]>(() => {
        const map = new Map<string, RequestSummaryDto[]>();
        for (const row of this.paged()) {
            const key = row.conversationId || '(no conversation)';
            map.set(key, [...(map.get(key) || []), row]);
        }
        return [...map.entries()]
            .map(([conversationId, items]) => ({
                conversationId,
                host: items[0]?.hostId || 'unknown',
                items: [...items].sort(
                    (a, b) => String(b.startedAt).localeCompare(String(a.startedAt)) || (b.boundaryIndex ?? 0) - (a.boundaryIndex ?? 0),
                ),
                latest: items[0]?.startedAt || '',
            }))
            .sort((a, b) => String(b.latest).localeCompare(String(a.latest)));
    });

    readonly hostOptions = computed(() => {
        const used = new Set(this.requests().map((row) => row.hostId).filter(Boolean));
        const installed = this.hosts().map((host) => host.hostId).filter(Boolean);
        const ids = [...new Set([...used, ...installed])];
        return ids
            .map((id) => ({
                id,
                label: HOST_META[id]?.label || id,
                color: HOST_META[id]?.color || '#94a3b8',
                used: used.has(id),
                installed: installed.includes(id),
            }))
            .sort((left, right) => Number(right.used) - Number(left.used) || left.label.localeCompare(right.label));
    });

    constructor() {
        effect(() => {
            const id = this.consumerId();
            if (id) void this.load(id);
        });
    }

    async load(consumerId = this.consumerId()): Promise<void> {
        if (!this.api || !consumerId) return;
        this.loading.set(true);
        this.error.set('');
        try {
            const [requests, hosts, prompts] = await Promise.all([
                this.api.listRequests(consumerId, 200),
                this.api.getHosts().catch(() => []),
                this.api.listPrompts(consumerId, 500).catch(() => []),
            ]);
            this.requests.set(requests);
            this.hosts.set(hosts);
            this.prompts.set(prompts);
            this.expanded.set(new Set());
        } catch (error) {
            this.error.set((error as Error)?.message || 'Unable to load requests');
        } finally {
            this.loading.set(false);
        }
    }

    onSearchInput(event: Event): void {
        this.onQuery((event.target as HTMLInputElement).value);
    }

    onGroupToggle(event: Event): void {
        this.groupByConversation.set((event.target as HTMLInputElement).checked);
    }

    onFailuresToggle(event: Event): void {
        this.setFailures((event.target as HTMLInputElement).checked);
    }

    onQuery(value: string): void {
        this.query.set(value);
        this.offset.set(0);
    }

    isExpanded(traceId: string): boolean {
        return this.expanded().has(traceId);
    }

    toggle(traceId: string): void {
        const next = new Set(this.expanded());
        if (next.has(traceId)) next.delete(traceId);
        else next.add(traceId);
        this.expanded.set(next);
    }

    subagents(traceId: string): PromptSummaryDto[] {
        return this.prompts()
            .filter((prompt) => prompt.traceId === traceId && prompt.source !== 'agent')
            .sort((left, right) => left.at.localeCompare(right.at));
    }

    promptPreview(value: string): string {
        const clean = (value || '').replace(/\s+/g, ' ').trim();
        return clean.length > 240 ? `${clean.slice(0, 240)}…` : clean || '—';
    }

    setHost(value: string): void {
        this.hostFilter.set(value);
        this.offset.set(0);
    }

    setFailures(value: boolean): void {
        this.failuresOnly.set(value);
        this.offset.set(0);
    }

    onMismatchToggle(event: Event): void {
        this.mismatchOnlyLocal.set((event.target as HTMLInputElement).checked);
        this.offset.set(0);
    }

    prevPage(): void {
        this.offset.set(Math.max(0, this.offset() - PAGE_SIZE));
    }

    nextPage(): void {
        this.offset.set(this.offset() + PAGE_SIZE);
    }

    queryPreview(value: string): string {
        return value.length > 140 ? `${value.slice(0, 140)}…` : value || '—';
    }

    shortConversation(value: string): string {
        return value.length > 16 ? `${value.slice(0, 16)}…` : value;
    }

    hostLabel(value: string): string {
        return HOST_META[value]?.label || value || 'Unknown';
    }

    hostColor(value: string): string {
        return HOST_META[value]?.color || '#94a3b8';
    }

    /**
     * Chronological sequence, not display position. The list is newest-first, so the newest
     * prompt carries the highest number (8 → 1 top-to-bottom). A host-provided boundaryIndex wins.
     */
    sequence(row: { boundaryIndex?: number | null }, position: number, total: number): number {
        const boundary = Number(row.boundaryIndex);
        if (Number.isFinite(boundary) && boundary > 0) return boundary;
        return Math.max(1, total - position);
    }

    verdictText(value: string): string {
        return !value || value === '—' ? 'unknown' : value;
    }

    /** Templates resolve members, not module bindings; the mapping itself lives once in shared/status-tone. */
    statusTone(value: string): string {
        return statusTone(value);
    }

    verdictTone(value: string): string {
        return verdictTone(value);
    }

    modelShort(value: string): string {
        return !value || value === '—' ? 'not captured' : value.split('/').pop() || value;
    }

    token(value: number | null): string {
        return value == null ? 'not captured' : new Intl.NumberFormat('en-US').format(value);
    }

    checks(row: RequestSummaryDto): string {
        if (!row.checksPass && !row.checksFail) return '—';
        return `${row.checksPass}/${row.checksFail}`;
    }

    relative(value: string): string {
        if (!value) return '—';
        const ms = Date.now() - new Date(value).getTime();
        if (Number.isNaN(ms)) return value;
        const minutes = Math.floor(ms / 60000);
        if (minutes < 1) return 'just now';
        if (minutes < 60) return `${minutes}m ago`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `${hours}h ago`;
        const days = Math.floor(hours / 24);
        if (days < 7) return `${days}d ago`;
        return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(
            new Date(value),
        );
    }

    fullTime(value: string): string {
        return value ? new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(value)) : '—';
    }
}
