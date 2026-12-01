import { ChangeDetectionStrategy, Component, OnInit, Optional, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { MatCardModule } from '@angular/material/card';
import { OnboardingService } from '../data/onboarding.service.js';
import type { ConsumerOption, ProvisioningError, ProvisioningPreview, ProvisioningSuccess } from '../models/onboarding.model.js';

@Component({
    selector: 'eso-onboarding-page',
    standalone: true,
    imports: [
        RouterLink,
        FormsModule,
        MatButtonModule,
        MatFormFieldModule,
        MatSelectModule,
        MatCardModule,
    ],
    changeDetection: ChangeDetectionStrategy.OnPush,
    templateUrl: './onboarding.page.html',
    styleUrl: './onboarding.page.scss',
})
export class OnboardingPage implements OnInit {
    private readonly service: OnboardingService;

    constructor(@Optional() service?: OnboardingService | null) {
        this.service = service ?? inject(OnboardingService);
    }

    readonly loading = signal<boolean>(true);
    readonly consumers = signal<ConsumerOption[]>([]);
    readonly selectedConsumerId = signal<string>('');
    readonly submitting = signal<boolean>(false);
    readonly success = signal<ProvisioningSuccess | null>(null);
    readonly error = signal<ProvisioningError | null>(null);

    readonly selectedConsumer = computed(() =>
        this.consumers().find((c) => c.id === this.selectedConsumerId()) ?? null
    );

    readonly preview = computed<ProvisioningPreview | null>(() => {
        const c = this.selectedConsumer();
        return c ? this.service.derivePreview(c) : null;
    });

    async ngOnInit(): Promise<void> {
        await this.loadConsumers();
    }

    async loadConsumers(): Promise<void> {
        this.loading.set(true);
        this.error.set(null);
        try {
            const list = await this.service.loadReadyConsumers();
            this.consumers.set(list);
            if (list.length > 0 && !this.selectedConsumerId()) {
                this.selectedConsumerId.set(list[0].id);
            }
        } catch (err: unknown) {
            const errorObj = err as Record<string, unknown> | undefined;
            const code = typeof errorObj?.code === 'string' ? errorObj.code : 'LOAD_FAILED';
            const message =
                typeof errorObj?.message === 'string'
                    ? errorObj.message
                    : typeof errorObj?.detail === 'string'
                    ? errorObj.detail
                    : 'Unable to load consumers.';
            const status = typeof errorObj?.status === 'number' ? errorObj.status : undefined;
            this.error.set({ code, message, status });
        } finally {
            this.loading.set(false);
        }
    }

    onSelectConsumer(id: string): void {
        this.selectedConsumerId.set(id);
        this.error.set(null);
        this.success.set(null);
    }

    async submitProvision(): Promise<void> {
        const consumerId = this.selectedConsumerId();
        if (!consumerId || this.submitting()) {
            return;
        }

        this.submitting.set(true);
        this.error.set(null);
        this.success.set(null);

        try {
            const result = await this.service.provision(consumerId);
            this.success.set(result);
        } catch (err: unknown) {
            const errorObj = err as Record<string, unknown> | undefined;
            const code =
                typeof errorObj?.code === 'string'
                    ? errorObj.code
                    : typeof errorObj?.title === 'string'
                    ? errorObj.title.toUpperCase().replace(/\s+/g, '_')
                    : 'PROVISION_FAILED';
            const message =
                typeof errorObj?.detail === 'string'
                    ? errorObj.detail
                    : typeof errorObj?.message === 'string'
                    ? errorObj.message
                    : 'Provisioning failed.';
            const status = typeof errorObj?.status === 'number' ? errorObj.status : undefined;
            this.error.set({ code, message, status });
        } finally {
            this.submitting.set(false);
        }
    }
}
