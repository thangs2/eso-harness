import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';

import { CurrentActor } from '../../../common/auth/unified-auth.decorators.js';
import { BoundaryPolicyService } from '../boundary-policy.service.js';

@Controller('api/v1')
export class PlatformBoundariesController {
    constructor(private readonly boundaries: BoundaryPolicyService) {}

    @Post('boundaries/rollout')
    @HttpCode(200)
    rollout(@CurrentActor() actor: any) {
        return this.boundaries.rollout(actor);
    }

    @Get('consumers/:id/boundaries')
    get(@Param('id') id: string) {
        return this.boundaries.get(id);
    }

    @Put('consumers/:id/boundaries')
    save(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.boundaries.save(id, body?.policies, actor, body?.enforcement);
    }

    @Post('consumers/:id/boundaries/grants')
    @HttpCode(200)
    createGrant(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.boundaries.createGrant(id, body, actor);
    }

    @Delete('consumers/:id/boundaries/grants/:grantId')
    revokeGrant(@Param('id') id: string, @Param('grantId') grantId: string, @CurrentActor() actor: any) {
        return this.boundaries.revokeGrant(id, grantId, actor);
    }
}
