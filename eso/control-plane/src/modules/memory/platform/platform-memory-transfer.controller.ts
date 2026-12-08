import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query } from '@nestjs/common';

import { AuthMode, CurrentActor } from '../../../common/auth/unified-auth.decorators.js';
import { MemoryService } from '../../memory/memory.service.js';
import { TransferService } from '../../transfer/transfer.service.js';

@Controller('api/v1/consumers/:id')
export class PlatformMemoryTransferController {
    constructor(
        private readonly memory: MemoryService,
        private readonly transfers: TransferService,
    ) {}

    @Post('memory/facts')
    @AuthMode('host')
    @HttpCode(201)
    propose(@Param('id') id: string, @Body() body: any, @Headers('idempotency-key') headerKey: string | undefined, @CurrentActor() actor: any) {
        const key = String(headerKey ?? '').trim();
        const input = { ...(body || {}) };
        if (key && !input.idempotencyKey) input.idempotencyKey = key;
        return this.memory.propose(id, input, actor);
    }

    @Get('memory/facts')
    list(@Param('id') id: string, @Query() query: any) {
        return this.memory.list(id, query || {});
    }

    @Get('memory/read')
    @AuthMode('host')
    read(@Param('id') id: string, @Query() query: any) {
        return this.memory.read(id, query || {});
    }

    @Get('memory/working')
    @AuthMode('host')
    working(@Param('id') id: string, @Query() query: any) {
        return this.memory.working(id, query || {});
    }

    @Get('memory/facts/:factId')
    get(@Param('id') id: string, @Param('factId') factId: string) {
        return this.memory.get(id, factId);
    }

    @Post('memory/facts/:factId/approve')
    @HttpCode(200)
    approve(@Param('id') id: string, @Param('factId') factId: string, @CurrentActor() actor: any) {
        return this.memory.approve(id, factId, actor);
    }

    @Post('memory/facts/:factId/reject')
    @HttpCode(200)
    reject(@Param('id') id: string, @Param('factId') factId: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.memory.reject(id, factId, actor, body?.reason);
    }

    @Post('transfers')
    @HttpCode(201)
    proposeTransfer(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.transfers.propose(id, body || {}, actor);
    }

    @Get('transfers')
    listTransfers(@Param('id') id: string, @Query() query: any) {
        return this.transfers.list(id, query || {});
    }

    @Get('transfers/entries')
    entries(@Param('id') id: string, @Query() query: any) {
        return this.transfers.entries(id, query || {});
    }

    @Post('transfers/:proposalId/approve')
    @HttpCode(200)
    approveTransfer(@Param('id') id: string, @Param('proposalId') proposalId: string, @CurrentActor() actor: any) {
        return this.transfers.approve(id, proposalId, actor);
    }
}
