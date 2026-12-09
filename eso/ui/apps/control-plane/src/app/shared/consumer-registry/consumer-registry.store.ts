import { Injectable, signal } from '@angular/core';

/** Cross-feature signal: the shell and every consumer feature read one registry revision. */
@Injectable({ providedIn: 'root' })
export class ConsumerRegistryStore {
    readonly version = signal(0);

    bump(): void {
        this.version.update((value) => value + 1);
    }
}
