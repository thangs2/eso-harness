import { Injectable, inject } from '@angular/core';
import { CONTROL_PLANE_API_CLIENT } from '../../../core/tokens.js';
import type { GraphImpactResponseDto } from '../../../../../../../libs/api-client/types.js';

export interface GraphImpactQuery {
    target: string;
    kind: string;
    direction: 'downstream' | 'upstream';
    depth: number;
}

/** Feature gateway for the read-only graph-impact endpoint. */
@Injectable({ providedIn: 'root' })
export class GraphImpactService {
    private readonly client = inject(CONTROL_PLANE_API_CLIENT, { optional: true });

    query(consumerId: string, query: GraphImpactQuery): Promise<GraphImpactResponseDto> {
        if (!this.client) return Promise.reject(new Error('API client is not configured'));
        return this.client.graphImpact(consumerId, {
            target: query.target,
            kind: query.kind,
            direction: query.direction,
            depth: query.depth,
            fanout: 50,
        });
    }
}
