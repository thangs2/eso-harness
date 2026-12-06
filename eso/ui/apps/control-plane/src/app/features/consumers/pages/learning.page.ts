import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { ActivatedRoute } from '@angular/router';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
import type { JevBandDiscoverResultDto, LearningProposalDto } from '../../../../../../../libs/api-client/types.js';

@Component({
    selector: 'eso-learning-page',
    standalone: true,
    imports: [MatButtonModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './learning.page.html',
    styleUrl: './learning.page.scss',
})
export class LearningPage implements OnInit {
    private readonly route = inject(ActivatedRoute);
    private readonly service = inject(ConsumerProfileService);
    readonly consumerId = this.route.snapshot.paramMap.get('id') || '';
    readonly proposals = signal<LearningProposalDto[]>([]);
    readonly error = signal('');
    readonly discovering = signal(false);
    readonly discovered = signal<JevBandDiscoverResultDto | null>(null);

    ngOnInit(): void { this.load(); }

    load(): void {
        this.service.learningProposals(this.consumerId)
            .then((result) => this.proposals.set(result.proposals))
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not load proposals'));
    }

    /**
     * Scan the consumer's turns for `jev_band_open_module` candidates. It only creates proposals —
     * approve/apply stays a separate, human action (INV-KB-02).
     */
    discover(): void {
        this.discovering.set(true);
        this.error.set('');
        this.service.discoverJevBandProposals(this.consumerId)
            .then((result) => {
                this.discovered.set(result);
                this.load();
            })
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not scan JEV open-module turns'))
            .finally(() => this.discovering.set(false));
    }

    createdCount(): number {
        return this.discovered()?.outcomes.filter((outcome) => !!outcome.proposal).length ?? 0;
    }

    act(proposal: LearningProposalDto, action: 'approve' | 'reject' | 'apply' | 'revert'): void {
        if ((action === 'revert' || action === 'apply') && !window.confirm(`${action} proposal ${proposal.proposal_id}?`)) return;
        this.error.set('');
        this.service.learningAction(this.consumerId, proposal.proposal_id, action)
            .then(() => this.load())
            .catch((err) => this.error.set(err?.detail || err?.message || `Could not ${action} proposal`));
    }
}
