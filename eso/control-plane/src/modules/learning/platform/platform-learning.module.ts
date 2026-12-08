import { Module } from '@nestjs/common';
import { PgPlatformStore } from '../../../platform/registry/store.js';
import { LearningService } from '../learning.service.js';
import { PlatformLearningController } from './platform-learning.controller.js';

@Module({
    controllers: [PlatformLearningController],
    providers: [
        { provide: LearningService, useFactory: (store: PgPlatformStore) => new LearningService(store), inject: [PgPlatformStore] },
    ],
})
export class PlatformLearningModule {}
