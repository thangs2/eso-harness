import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { ActivatedRoute } from '@angular/router';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
import type { LearningProposalDto } from '../../../../../../../libs/api-client/types.js';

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

    ngOnInit(): void { this.load(); }

    load(): void {
        this.service.learningProposals(this.consumerId)
            .then((result) => this.proposals.set(result.proposals))
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not load proposals'));
    }

    act(proposal: LearningProposalDto, action: 'approve' | 'reject' | 'apply' | 'revert'): void {
        if ((action === 'revert' || action === 'apply') && !window.confirm(`${action} proposal ${proposal.proposal_id}?`)) return;
        this.error.set('');
        this.service.learningAction(this.consumerId, proposal.proposal_id, action)
            .then(() => this.load())
            .catch((err) => this.error.set(err?.detail || err?.message || `Could not ${action} proposal`));
    }
}
