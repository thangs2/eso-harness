import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req, Res } from '@nestjs/common';

import { AuthMode, CurrentActor } from '../../../common/auth/unified-auth.decorators.js';
import { SseStream } from '../../../common/sse/sse-stream.js';
import { MailboxService } from '../mailbox.service.js';
import { AppThreadService } from '../../threads/app-thread.service.js';

@Controller('api/v1/consumers/:id')
export class PlatformMailboxController {
    constructor(
        private readonly mailbox: MailboxService,
        private readonly threads: AppThreadService,
    ) {}

    @Get('mailbox/stream')
    @AuthMode('host')
    async stream(@Param('id') id: string, @Query() query: any, @CurrentActor() actor: any, @Res() reply: any, @Req() request: any) {
        const first = await this.mailbox.list(id, query, actor || {});
        const stream = new SseStream(reply, request);
        stream.open(request.headers?.origin);
        stream.write('hello', { consumerId: id, at: new Date().toISOString() });
        stream.write('snapshot', { items: first.items || [] });
        const timer = setInterval(() => {
            if (stream.isClosed) { clearInterval(timer); return; }
            void this.mailbox.list(id, query, actor || {})
                .then((result) => stream.write('snapshot', { items: result.items || [] }))
                .catch((error) => stream.write('error', { message: error instanceof Error ? error.message : String(error) }));
        }, 1500);
        timer.unref?.();
        request.raw.on('close', () => clearInterval(timer));
    }

    @Post('mailbox')
    @AuthMode('host')
    @HttpCode(202)
    async post(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        const result = await this.mailbox.post(id, body || {}, actor || {});
        return { msgId: result.message.msgId, created: result.created, message: result.message };
    }

    @Get('mailbox')
    @AuthMode('host')
    list(@Param('id') id: string, @Query() query: any, @CurrentActor() actor: any) {
        return this.mailbox.list(id, query || {}, actor || {});
    }

    @Post('mailbox/:msgId/ack')
    @AuthMode('host')
    @HttpCode(200)
    ack(@Param('id') id: string, @Param('msgId') msgId: string, @CurrentActor() actor: any) {
        return this.mailbox.ack(id, msgId, actor || {});
    }

    @Put('app-threads/:threadId')
    @AuthMode('host')
    upsertThread(@Param('id') id: string, @Param('threadId') threadId: string, @Body() body: any) {
        return this.threads.upsertThread(id, { ...body, threadId });
    }

    @Get('app-threads/:threadId')
    @AuthMode('host')
    getThread(@Param('id') id: string, @Param('threadId') threadId: string) {
        return this.threads.getThread(id, threadId);
    }

    @Post('app-threads/:threadId/turns')
    @AuthMode('host')
    async appendTurn(@Param('id') id: string, @Param('threadId') threadId: string, @Body() body: any, @Res({ passthrough: true }) reply: any) {
        const result = await this.threads.appendTurn(id, threadId, body || {});
        reply.code(result.created ? 201 : 200);
        return { created: result.created, turn: result.turn };
    }

    @Get('app-threads/:threadId/turns')
    @AuthMode('host')
    listTurns(@Param('id') id: string, @Param('threadId') threadId: string, @Query() query: any) {
        return this.threads.listTurns(id, threadId, query || {});
    }
}
