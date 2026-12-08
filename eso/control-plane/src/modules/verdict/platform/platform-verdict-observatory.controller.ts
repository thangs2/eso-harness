import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { AuthMode, CurrentActor } from '../../../common/auth/unified-auth.decorators.js';
import { PlatformError } from '../../../platform/registry/errors.js';
import { RequestService } from '../../requests/request.service.js';
import { ReceiptService } from '../../receipt/receipt.service.js';
import { TeamObservatoryService } from '../../observatory/team-observatory.service.js';
import { JevService } from '../../judgment/jev.service.js';
import { ParityService } from '../../parity/parity.service.js';
import { JudgmentService } from '../../judgment/judgment.service.js';
import { ScopeService } from '../../scope/scope.service.js';

@Controller('api/v1/consumers/:id')
export class PlatformVerdictObservatoryController {
    constructor(
        private readonly requests: RequestService,
        private readonly receipts: ReceiptService,
        private readonly team: TeamObservatoryService,
        private readonly jev: JevService,
        private readonly parity: ParityService,
        private readonly judgment: JudgmentService,
        private readonly scope: ScopeService,
    ) {}

    @Get('requests')
    listRequests(@Param('id') id: string, @Query('limit') limit?: string) {
        return this.requests.list(id, Number(limit) || 200);
    }

    @Get('requests/:requestId')
    getRequest(@Param('id') id: string, @Param('requestId') requestId: string) {
        return this.requests.get(id, requestId);
    }

    @Get('requests/:requestId/verdict')
    getVerdict(@Param('id') id: string, @Param('requestId') requestId: string) {
        return this.requests.getVerdict(id, requestId);
    }

    @Get('requests/:requestId/receipt')
    getReceipt(@Param('id') id: string, @Param('requestId') requestId: string) {
        return this.requests.getReceipt(id, requestId);
    }

    @Get('receipts/:receiptId/verify')
    verifyReceipt(@Param('id') id: string, @Param('receiptId') receiptId: string) {
        return this.receipts.verify(id, receiptId);
    }

    @Get('prompts')
    listPrompts(@Param('id') id: string, @Query('limit') limit?: string) {
        return this.requests.listPrompts(id, Number(limit) || 500);
    }

    @Get('observatory/team')
    teamSummary(@Param('id') id: string, @Query('limit') limit?: string) {
        return this.team.summary(id, limit === undefined ? undefined : Number(limit));
    }

    @Get('observatory/jev-band-summary')
    jevBandSummary(@Param('id') id: string, @Query('from') from?: string, @Query('to') to?: string, @Query('limit') limit?: string) {
        return this.requests.jevBandSummary(id, {
            from: typeof from === 'string' && from.trim() ? from.trim() : null,
            to: typeof to === 'string' && to.trim() ? to.trim() : null,
            limit: Number(limit) > 0 ? Number(limit) : undefined,
        });
    }

    @Post('jev/decide')
    @HttpCode(200)
    decide(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.jev.decide(id, body ?? {}, actor);
    }

    @Post('parity')
    @HttpCode(200)
    compare(@Param('id') id: string, @Body() body: any) {
        return this.parity.compare(id, body ?? {});
    }

    @Post('sufficiency')
    @HttpCode(200)
    @AuthMode('host')
    sufficiency(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        if (actor?.kind === 'host' && actor.consumerId !== id) throw new PlatformError('AUTH_INVALID', 'host token is scoped to another consumer');
        return this.judgment.evaluate(id, body ?? {}, actor);
    }

    @Post('scope/check')
    @HttpCode(200)
    checkScope(@Param('id') id: string, @Body() body: any) {
        return this.scope.check(id, {
            allowedFiles: body?.allowedFiles,
            target: body?.target,
            emptyScope: body?.emptyScope === true,
            traceId: body?.traceId,
            actor: body?.actor,
        });
    }
}
