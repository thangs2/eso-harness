import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, OnInit, computed, inject, signal, viewChild } from '@angular/core';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { combineLatest, distinctUntilChanged, map } from 'rxjs';
import { LearningProposalsStore, type LearningStatus } from '../state/learning-proposals.store.js';
import type { LearningProposalDto } from '../../../../../../../libs/api-client/types.js';

type HumanAction = 'approve' | 'reject' | 'apply' | 'revert';
interface PendingAction { proposal: LearningProposalDto; action: HumanAction; }

@Component({
    selector: 'eso-learning-page',
    standalone: true,
    imports: [ReactiveFormsModule, MatButtonModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './learning.page.html',
    styleUrl: './learning.page.scss',
})
export class LearningPage implements OnInit {
    private readonly route = inject(ActivatedRoute);
    private readonly router = inject(Router);
    private readonly destroyRef = inject(DestroyRef);
    private readonly store = inject(LearningProposalsStore);
    private readonly dialog = viewChild<ElementRef<HTMLDialogElement>>('actionDialog');
    private returnFocus: HTMLElement | null = null;

    readonly consumerId = signal('');
    readonly proposals = this.store.proposals;
    readonly visible = this.store.visible;
    readonly counts = this.store.counts;
    readonly discovered = this.store.discovered;
    readonly loading = this.store.loading;
    readonly discovering = this.store.discovering;
    readonly busyProposalId = this.store.busyProposalId;
    readonly statusFilter = this.store.statusFilter;
    readonly error = this.store.error;
    readonly actionNotice = signal('');
    readonly pending = signal<PendingAction | null>(null);
    readonly reason = new FormControl('', { nonNullable: true });
    readonly statusOptions: Array<{ value: LearningStatus; label: string }> = [
        { value: 'all', label: 'All' },
        { value: 'proposed', label: 'Proposed' },
        { value: 'approved', label: 'Approved' },
        { value: 'applied', label: 'Applied' },
        { value: 'rejected', label: 'Rejected' },
        { value: 'reverted', label: 'Reverted' },
    ];
    readonly pendingTitle = computed(() => {
        const pending = this.pending();
        return pending ? `${pending.action.charAt(0).toUpperCase() + pending.action.slice(1)} proposal?` : '';
    });
    readonly confirmColor = computed(() => {
        const action = this.pending()?.action;
        return action === 'reject' || action === 'revert' ? 'warn' : 'primary';
    });

    ngOnInit(): void {
        combineLatest([this.route.paramMap, this.route.queryParamMap]).pipe(
            map(([params, query]) => ({ id: params.get('id') || '', status: this.parseStatus(query.get('status')) })),
            distinctUntilChanged((left, right) => left.id === right.id && left.status === right.status),
            takeUntilDestroyed(this.destroyRef),
        ).subscribe(({ id, status }) => {
            this.store.statusFilter.set(status);
            if (id !== this.consumerId()) {
                this.consumerId.set(id);
                this.store.reset();
                if (id) void this.store.load(id);
            }
        });
    }

    load(): void {
        if (this.consumerId()) void this.store.load(this.consumerId());
    }

    discover(): void {
        if (this.consumerId()) void this.store.discover(this.consumerId());
    }

    onStatusChange(status: LearningStatus): void {
        this.store.statusFilter.set(status);
        void this.router.navigate([], {
            relativeTo: this.route,
            queryParams: { status: status === 'all' ? null : status },
            queryParamsHandling: 'merge',
            replaceUrl: true,
        });
    }

    act(proposal: LearningProposalDto, action: HumanAction): void {
        if (action === 'approve') {
            void this.store.act(this.consumerId(), proposal, action);
            return;
        }
        this.returnFocus = document.activeElement as HTMLElement | null;
        this.pending.set({ proposal, action });
        this.reason.setValue('');
        const dialog = this.dialog()?.nativeElement;
        if (dialog && !dialog.open) dialog.showModal();
    }

    closeDialog(): void {
        this.pending.set(null);
        this.reason.setValue('');
        const dialog = this.dialog()?.nativeElement;
        if (dialog?.open) dialog.close();
        this.returnFocus?.focus();
    }

    async confirmPending(): Promise<void> {
        const pending = this.pending();
        if (!pending) return;
        const reason = pending.action === 'apply' ? undefined : this.reason.value;
        const ok = await this.store.act(this.consumerId(), pending.proposal, pending.action, reason);
        if (ok) {
            this.actionNotice.set(`${pending.action} completed for ${pending.proposal.proposal_id}.`);
            this.closeDialog();
        }
    }

    countFor(status: LearningStatus): number {
        return status === 'all' ? this.proposals().length : this.counts()[status];
    }

    createdCount(): number {
        return this.discovered()?.outcomes.filter((outcome) => !!outcome.proposal).length ?? 0;
    }

    statusClass(status: LearningProposalDto['status']): string {
        return `status-${status}`;
    }

    revertLabel(proposal: LearningProposalDto): string {
        const action = (proposal.revert as { action?: unknown } | null)?.action;
        return typeof action === 'string' && action.trim() ? action : '—';
    }

    formatDate(value?: string | null): string {
        if (!value) return '—';
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
    }

    private parseStatus(value: string | null): LearningStatus {
        return value === 'proposed' || value === 'approved' || value === 'applied' || value === 'rejected' || value === 'reverted' ? value : 'all';
    }
}
