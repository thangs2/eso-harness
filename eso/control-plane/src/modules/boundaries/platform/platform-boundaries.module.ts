import { Module } from '@nestjs/common';

import { PgPlatformStore } from '../../../platform/registry/store.js';
import { BoundaryPolicyService } from '../boundary-policy.service.js';
import { PlatformBoundariesController } from './platform-boundaries.controller.js';

@Module({
    controllers: [PlatformBoundariesController],
    providers: [
        {
            provide: BoundaryPolicyService,
            useFactory: (store: PgPlatformStore) => new BoundaryPolicyService(store),
            inject: [PgPlatformStore],
        },
    ],
})
export class PlatformBoundariesModule {}
