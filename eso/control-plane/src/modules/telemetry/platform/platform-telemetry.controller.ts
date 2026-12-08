import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';

import { Public } from '../../../common/auth/unified-auth.decorators.js';
import { TelemetryService } from '../telemetry.service.js';

@Controller('api/v1/telemetry')
export class PlatformTelemetryController {
    constructor(private readonly telemetry: TelemetryService) {}

    @Post('ui')
    @Public()
    @HttpCode(202)
    record(@Body() body: any) {
        return this.telemetry.record({
            surface: body?.surface,
            consumerId: body?.consumerId,
            session: body?.session,
        });
    }

    @Get('summary')
    summary(@Query() query: any) {
        return this.telemetry.summary({
            from: query?.from,
            to: query?.to,
            consumerId: query?.consumer ?? query?.consumerId,
        });
    }
}
