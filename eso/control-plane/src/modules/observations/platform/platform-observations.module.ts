import { Module } from '@nestjs/common';

import { PgPlatformStore } from '../../../platform/registry/store.js';
import { ObservationService } from '../observation.service.js';
import { EventReader } from '../../../platform/events/read/event-reader.js';
import { PlatformObservationsController } from './platform-observations.controller.js';

@Module({
    controllers: [PlatformObservationsController],
    providers: [
        { provide: ObservationService, useFactory: (store: PgPlatformStore) => new ObservationService(store), inject: [PgPlatformStore] },
        { provide: EventReader, useFactory: (store: PgPlatformStore) => new EventReader(store), inject: [PgPlatformStore] },
    ],
})
export class PlatformObservationsModule {}
