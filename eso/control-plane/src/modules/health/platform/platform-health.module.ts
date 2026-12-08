import { Module } from '@nestjs/common';

import { PlatformHealthController } from './platform-health.controller.js';

@Module({
    controllers: [PlatformHealthController],
})
export class PlatformHealthModule {}
