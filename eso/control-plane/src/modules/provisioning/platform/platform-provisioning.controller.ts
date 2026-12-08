import { Body, Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';

import { PlatformProvisioningService } from './platform-provisioning.service.js';

@Controller('api/v1/consumers/:id')
export class PlatformProvisioningController {
    constructor(private readonly provisioning: PlatformProvisioningService) {}

    @Post('provision')
    @HttpCode(200)
    provision(@Param('id') id: string, @Body() body: any) {
        return this.provisioning.provision(id, body);
    }

    @Get('setup')
    setup(@Param('id') id: string) {
        return this.provisioning.readSetup(id);
    }
}
