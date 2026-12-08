import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { CurrentActor } from '../../../common/auth/unified-auth.decorators.js';
import { LearningService } from '../learning.service.js';

@Controller('api/v1/consumers/:id/learning')
export class PlatformLearningController {
    constructor(private readonly learning: LearningService) {}

    @Get('proposals')
    list(@Param('id') id: string) {
        return this.learning.list(id);
    }

    @Post('proposals')
    @HttpCode(200)
    propose(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.learning.propose(id, body, actor);
    }

    @Post('jev-band/discover')
    @HttpCode(200)
    discover(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.learning.discoverJevBandOpenModule(id, actor, {
            ...(Number.isFinite(Number(body?.limit)) ? { limit: Number(body.limit) } : {}),
            ...(typeof body?.window === 'string' && body.window.trim() ? { window: body.window } : {}),
        });
    }

    @Post('proposals/:proposalId/approve')
    @HttpCode(200)
    approve(@Param('id') id: string, @Param('proposalId') proposalId: string, @CurrentActor() actor: any) {
        return this.learning.approve(id, proposalId, actor);
    }

    @Post('proposals/:proposalId/reject')
    @HttpCode(200)
    reject(@Param('id') id: string, @Param('proposalId') proposalId: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.learning.reject(id, proposalId, actor, body?.reason);
    }

    @Post('proposals/:proposalId/apply')
    @HttpCode(200)
    apply(@Param('id') id: string, @Param('proposalId') proposalId: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.learning.apply(id, proposalId, actor, body?.window);
    }

    @Post('proposals/:proposalId/measure')
    @HttpCode(200)
    measure(@Param('id') id: string, @Param('proposalId') proposalId: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.learning.measure(id, proposalId, body?.metrics, actor, body?.now);
    }

    @Post('proposals/:proposalId/revert')
    @HttpCode(200)
    revert(@Param('id') id: string, @Param('proposalId') proposalId: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.learning.revert(id, proposalId, actor, body?.reason);
    }
}
