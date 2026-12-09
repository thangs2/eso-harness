import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, inject, signal } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatSelectModule } from '@angular/material/select';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { combineLatest, distinctUntilChanged, map } from 'rxjs';
import { ArchitectureImpactStore } from '../state/architecture-impact.store.js';
import type { GraphImpactQuery } from '../data/graph-impact.service.js';

interface ArchitectureQueryState {
    id: string;
    target: string;
    kind: string;
    direction: 'downstream' | 'upstream';
    depth: number;
}

@Component({
    selector: 'eso-architecture-page',
    standalone: true,
    imports: [ReactiveFormsModule, MatButtonModule, MatFormFieldModule, MatInputModule, MatSelectModule],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './architecture.page.html',
    styleUrl: './architecture.page.scss',
})
export class ArchitecturePage implements OnInit {
    private readonly route = inject(ActivatedRoute);
    private readonly router = inject(Router);
    private readonly destroyRef = inject(DestroyRef);
    private readonly store = inject(ArchitectureImpactStore);

    readonly consumerId = signal('');
    readonly result = this.store.result;
    readonly loading = this.store.loading;
    readonly error = this.store.error;
    readonly form = new FormGroup({
        target: new FormControl('', { nonNullable: true, validators: [Validators.required] }),
        kind: new FormControl('module', { nonNullable: true }),
        direction: new FormControl<'downstream' | 'upstream'>('downstream', { nonNullable: true }),
        depth: new FormControl(2, { nonNullable: true, validators: [Validators.min(1), Validators.max(5)] }),
    });

    ngOnInit(): void {
        combineLatest([this.route.paramMap, this.route.queryParamMap]).pipe(
            map(([params, query]) => this.fromUrl(params.get('id') || '', query)),
            distinctUntilChanged((left, right) => left.id === right.id
                && left.target === right.target
                && left.kind === right.kind
                && left.direction === right.direction
                && left.depth === right.depth),
            takeUntilDestroyed(this.destroyRef),
        ).subscribe((state) => {
            this.consumerId.set(state.id);
            this.form.setValue({
                target: state.target,
                kind: state.kind,
                direction: state.direction,
                depth: state.depth,
            }, { emitEvent: false });
            if (state.target.trim()) void this.run(state);
            else this.store.reset();
        });
    }

    submit(): void {
        this.form.markAllAsTouched();
        if (!this.consumerId() || this.form.invalid) return;
        const query = this.queryFromForm();
        const current = this.route.snapshot.queryParamMap;
        const unchanged = current.get('target') === query.target
            && (current.get('kind') || 'module') === query.kind
            && (current.get('direction') || 'downstream') === query.direction
            && Number(current.get('depth') || 2) === query.depth;
        if (unchanged) {
            void this.run(this.queryState(query));
            return;
        }
        void this.router.navigate([], {
            relativeTo: this.route,
            queryParams: { target: query.target, kind: query.kind, direction: query.direction, depth: query.depth },
            queryParamsHandling: 'merge',
            replaceUrl: true,
        });
    }

    retry(): void {
        void this.run(this.queryState(this.queryFromForm()));
    }

    coveragePct(value: number): string {
        return Number.isFinite(value) ? `${Math.round(value * 100)}%` : '—';
    }

    private run(state: ArchitectureQueryState): Promise<void> {
        if (!state.id || !state.target.trim()) return Promise.resolve();
        return this.store.run(state.id, {
            target: state.target.trim(),
            kind: state.kind,
            direction: state.direction,
            depth: state.depth,
        });
    }

    private queryFromForm(): GraphImpactQuery {
        return {
            target: this.form.controls.target.value.trim(),
            kind: this.form.controls.kind.value,
            direction: this.form.controls.direction.value,
            depth: Number(this.form.controls.depth.value) || 2,
        };
    }

    private queryState(query: GraphImpactQuery): ArchitectureQueryState {
        return { id: this.consumerId(), ...query };
    }

    private fromUrl(id: string, query: { get(name: string): string | null }): ArchitectureQueryState {
        const direction = query.get('direction') === 'upstream' ? 'upstream' : 'downstream';
        const depthValue = Number(query.get('depth'));
        const depth = Number.isFinite(depthValue) && depthValue >= 1 && depthValue <= 5 ? Math.trunc(depthValue) : 2;
        const kind = ['module', 'file', 'call'].includes(query.get('kind') || '') ? query.get('kind')! : 'module';
        return { id, target: query.get('target')?.trim() || '', kind, direction, depth };
    }
}
