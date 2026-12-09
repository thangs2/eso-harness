import { Injectable, inject, signal } from '@angular/core';
import { GraphImpactService, type GraphImpactQuery } from '../data/graph-impact.service.js';
import type { GraphImpactResponseDto } from '../../../../../../../libs/api-client/types.js';

@Injectable({ providedIn: 'root' })
export class ArchitectureImpactStore {
    private readonly gateway = inject(GraphImpactService);
    private sequence = 0;

    readonly result = signal<GraphImpactResponseDto | null>(null);
    readonly loading = signal(false);
    readonly error = signal('');

    async run(consumerId: string, query: GraphImpactQuery): Promise<void> {
        const generation = ++this.sequence;
        this.loading.set(true);
        this.error.set('');
        try {
            const result = await this.gateway.query(consumerId, query);
            if (generation === this.sequence) this.result.set(result);
        } catch (err) {
            if (generation === this.sequence) {
                const e = err as { code?: string; detail?: string; message?: string };
                this.error.set(`${e?.code ? `${e.code} — ` : ''}${e?.detail || e?.message || 'Could not query graph impact'}`);
            }
        } finally {
            if (generation === this.sequence) this.loading.set(false);
        }
    }

    reset(): void {
        this.sequence += 1;
        this.result.set(null);
        this.loading.set(false);
        this.error.set('');
    }
}
