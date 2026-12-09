import { Injectable, inject } from '@angular/core';
import { CONTROL_PLANE_API_CLIENT } from '../../../core/tokens.js';
import type { JevBandDiscoverResultDto, LearningProposalDto } from '../../../../../../../libs/api-client/types.js';

/** Feature gateway for Phase 4 learning proposals (list / discover / human action). */
@Injectable({ providedIn: 'root' })
export class LearningProposalsService {
    private readonly client = inject(CONTROL_PLANE_API_CLIENT, { optional: true });

    list(consumerId: string): Promise<{ consumerId: string; proposals: LearningProposalDto[] }> {
        if (!this.client) return Promise.reject(new Error('API client is not configured'));
        return this.client.learningProposals(consumerId);
    }

    discover(consumerId: string): Promise<JevBandDiscoverResultDto> {
        if (!this.client) return Promise.reject(new Error('API client is not configured'));
        return this.client.discoverJevBandProposals(consumerId);
    }

    act(consumerId: string, proposalId: string, action: 'approve' | 'reject' | 'apply' | 'revert', reason?: string): Promise<LearningProposalDto> {
        if (!this.client) return Promise.reject(new Error('API client is not configured'));
        const body = reason?.trim() ? { reason: reason.trim() } : {};
        return this.client.learningAction(consumerId, proposalId, action, body);
    }
}
