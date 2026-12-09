import { Injectable, computed, inject, signal } from '@angular/core';
import { LearningProposalsService } from '../data/learning-proposals.service.js';
import type { JevBandDiscoverResultDto, LearningProposalDto } from '../../../../../../../libs/api-client/types.js';

export type LearningStatus = 'all' | LearningProposalDto['status'];

@Injectable({ providedIn: 'root' })
export class LearningProposalsStore {
    private readonly gateway = inject(LearningProposalsService);
    private generation = 0;

    readonly proposals = signal<LearningProposalDto[]>([]);
    readonly discovered = signal<JevBandDiscoverResultDto | null>(null);
    readonly loading = signal(true);
    readonly discovering = signal(false);
    readonly busyProposalId = signal<string | null>(null);
    readonly error = signal('');
    readonly statusFilter = signal<LearningStatus>('all');
    readonly counts = computed(() => {
        const counts: Record<LearningProposalDto['status'], number> = { proposed: 0, approved: 0, rejected: 0, applied: 0, reverted: 0 };
        for (const proposal of this.proposals()) counts[proposal.status] += 1;
        return counts;
    });
    readonly visible = computed(() => {
        const filter = this.statusFilter();
        return filter === 'all' ? this.proposals() : this.proposals().filter((p) => p.status === filter);
    });

    async load(consumerId: string): Promise<void> {
        const generation = ++this.generation;
        this.loading.set(true);
        this.error.set('');
        try {
            const result = await this.gateway.list(consumerId);
            if (generation === this.generation) this.proposals.set(result.proposals || []);
        } catch (err) {
            if (generation === this.generation) this.error.set(this.message(err, 'Could not load proposals'));
        } finally {
            if (generation === this.generation) this.loading.set(false);
        }
    }

    async discover(consumerId: string): Promise<void> {
        const generation = this.generation;
        this.discovering.set(true);
        this.error.set('');
        try {
            const result = await this.gateway.discover(consumerId);
            if (generation === this.generation) {
                this.discovered.set(result);
                await this.load(consumerId);
            }
        } catch (err) {
            if (generation === this.generation) this.error.set(this.message(err, 'Could not scan JEV open-module turns'));
        } finally {
            this.discovering.set(false);
        }
    }

    async act(consumerId: string, proposal: LearningProposalDto, action: 'approve' | 'reject' | 'apply' | 'revert', reason?: string): Promise<boolean> {
        this.busyProposalId.set(proposal.proposal_id);
        this.error.set('');
        try {
            await this.gateway.act(consumerId, proposal.proposal_id, action, reason);
            await this.load(consumerId);
            return true;
        } catch (err) {
            this.error.set(this.message(err, `Could not ${action} proposal`));
            return false;
        } finally {
            this.busyProposalId.set(null);
        }
    }

    reset(): void {
        this.generation += 1;
        this.proposals.set([]);
        this.discovered.set(null);
        this.error.set('');
        this.loading.set(false);
    }

    private message(err: unknown, fallback: string): string {
        const e = err as { code?: string; detail?: string; message?: string };
        return `${e?.code ? `${e.code} — ` : ''}${e?.detail || e?.message || fallback}`;
    }
}
