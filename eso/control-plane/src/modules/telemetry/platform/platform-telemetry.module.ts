import { Module } from '@nestjs/common';

import { PgPlatformStore } from '../../../platform/registry/store.js';
import { TelemetryService } from '../telemetry.service.js';
import { PlatformTelemetryController } from './platform-telemetry.controller.js';

@Module({
    controllers: [PlatformTelemetryController],
    providers: [
        {
            provide: TelemetryService,
            useFactory: (store: PgPlatformStore) => new TelemetryService(store),
            inject: [PgPlatformStore],
        },
    ],
})
export class PlatformTelemetryModule {}
