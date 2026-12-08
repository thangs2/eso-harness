import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';

import { AuthMode, CurrentActor } from '../../../common/auth/unified-auth.decorators.js';
import { SseStream } from '../../../common/sse/sse-stream.js';
import { ObservationService } from '../observation.service.js';
import { EventReader } from '../../../platform/events/read/event-reader.js';

@Controller('api/v1/consumers/:id')
export class PlatformObservationsController {
    constructor(
        private readonly observations: ObservationService,
        private readonly events: EventReader,
    ) {}

    @Post('observations')
    @AuthMode('host')
    @HttpCode(200)
    ingest(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.observations.ingest(id, body || {}, actor || {});
    }

    @Get('observations')
    list(@Param('id') id: string, @Query('limit') limit?: string) {
        return this.observations.list(id, Number(limit) || 200);
    }

    @Get('observations/stream')
    async stream(@Param('id') id: string, @Res() reply: any, @Req() request: any) {
        const stream = new SseStream(reply, request);
        stream.open(request.headers?.origin);
        const write = async () => {
            try {
                const result = await this.observations.list(id, 200);
                stream.write('snapshot', { items: result.items || [] });
            } catch (error) {
                stream.write('error', { message: error instanceof Error ? error.message : String(error) });
            }
        };
        stream.write('hello', { consumerId: id, at: new Date().toISOString() });
        await write();
        const timer = setInterval(() => { void write(); }, 1500);
        timer.unref?.();
        request.raw.on('close', () => clearInterval(timer));
    }

    @Get('events')
    eventsList(@Param('id') id: string, @Query('limit') limit?: string) {
        return this.events.list(id, Number(limit) || 100);
    }
}
