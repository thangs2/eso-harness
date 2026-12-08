import { Controller, Get, Query } from '@nestjs/common';

import { FsBrowseService } from './fs-browse.service.js';

@Controller('api/v1/fs')
export class PlatformFsBrowseController {
    constructor(private readonly fs: FsBrowseService) {}

    @Get('list')
    list(@Query('path') path?: string) {
        return this.fs.list(path);
    }

    @Get('resolve-directory')
    resolveDirectory(@Query('name') name?: string) {
        return this.fs.resolveDirectory(name ?? '');
    }
}
