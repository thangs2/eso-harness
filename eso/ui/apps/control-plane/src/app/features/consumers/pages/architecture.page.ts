import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { ActivatedRoute } from '@angular/router';
import { ConsumerProfileService } from '../../../core/consumers/consumer-profile.service.js';
import type { GraphImpactResponseDto } from '../../../../../../../libs/api-client/types.js';

@Component({
    selector: 'eso-architecture-page',
    standalone: true,
    imports: [FormsModule, MatButtonModule, MatFormFieldModule, MatInputModule, MatSelectModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './architecture.page.html',
    styleUrl: './architecture.page.scss',
})
export class ArchitecturePage implements OnInit {
    private readonly route = inject(ActivatedRoute);
    private readonly service = inject(ConsumerProfileService);
    readonly consumerId = this.route.snapshot.paramMap.get('id') || '';
    readonly target = signal('src/foo.ts');
    readonly kind = signal('module');
    readonly direction = signal<'downstream' | 'upstream'>('downstream');
    readonly depth = signal(2);
    readonly loading = signal(false);
    readonly error = signal('');
    readonly result = signal<GraphImpactResponseDto | null>(null);

    ngOnInit(): void { this.run(); }

    run(): void {
        if (!this.target().trim()) { this.error.set('Target is required.'); return; }
        this.loading.set(true);
        this.error.set('');
        this.service.graphImpact(this.consumerId, {
            target: this.target().trim(), kind: this.kind(), direction: this.direction(),
            depth: Number(this.depth()) || 2, fanout: 50,
        }).then((result) => this.result.set(result))
            .catch((err) => this.error.set(err?.detail || err?.message || 'Could not query graph impact'))
            .finally(() => this.loading.set(false));
    }
}
