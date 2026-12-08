import { Module } from '@nestjs/common';

import { FsBrowseService } from './fs-browse.service.js';
import { PlatformFsBrowseController } from './platform-fs-browse.controller.js';

@Module({
    controllers: [PlatformFsBrowseController],
    providers: [FsBrowseService],
})
export class PlatformFsBrowseModule {}
