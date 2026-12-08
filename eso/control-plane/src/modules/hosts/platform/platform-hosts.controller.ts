import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, Put, Query, Res } from '@nestjs/common';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { PgPlatformStore } from '../../../platform/registry/store.js';
import { HostRuntimeService } from '../../host-runtime/host-runtime.service.js';
import { HostDiscoveryService } from '../../../common/hosts/host-discovery.service.js';
import { HostProbeService } from '../../host-probe/host-probe.service.js';
import { HostSyncService } from '../../host-sync/host-sync.service.js';
import { PgConsumerRepository } from '../../../common/infrastructure/persistence/repositories/pg-consumer.repository.js';
import { HostTokenService } from '../../../common/auth/host-token.service.js';
import { PlatformError } from '../../../platform/registry/errors.js';

@Controller('api/v1')
export class PlatformHostsController {
    private readonly cards = new Map<string, any>();

    constructor(
        private readonly store: PgPlatformStore,
        private readonly hostRuntime: HostRuntimeService,
        private readonly hostDiscovery: HostDiscoveryService,
        private readonly hostProbe: HostProbeService,
        private readonly hostSync: HostSyncService,

        private readonly consumersRepo: PgConsumerRepository,
        private readonly hostTokens: HostTokenService,
    ) {}

    @Get('hosts')
    listHosts() {
        return this.hostRuntime.listHosts();
    }

    @Put('hosts/:hostId')
    putHost(@Param('hostId') hostId: string, @Body() body: any) {
        return this.hostRuntime.putHost(hostId, body || {});
    }

    @Put('hosts/:hostId/runtimes/:runtimeId')
    putRuntime(@Param('hostId') hostId: string, @Param('runtimeId') runtimeId: string, @Body() body: any) {
        return this.hostRuntime.putHostRuntime(hostId, runtimeId, body || {});
    }

    @Post('hosts/:hostId/runtimes/:runtimeId/heartbeat')
    @HttpCode(200)
    heartbeat(@Param('hostId') hostId: string, @Param('runtimeId') runtimeId: string, @Body() body: any) {
        return this.hostRuntime.heartbeat(hostId, runtimeId, body || {});
    }

    @Get('host-runtimes')
    listRuntimes() {
        return this.hostRuntime.listHostRuntimes();
    }

    @Post('hosts/:hostId/runtimes/:runtimeId/tokens')
    @HttpCode(201)
    issueToken(@Param('hostId') hostId: string, @Param('runtimeId') runtimeId: string, @Body() body: any) {
        const consumerId = String(body?.consumerId || '').trim();
        if (!consumerId) throw new PlatformError('INVALID_CONSUMER_ID', 'consumerId is required');
        return this.hostTokens.issue(hostId, runtimeId, consumerId);
    }

    @Delete('hosts/:hostId/runtimes/:runtimeId/tokens/:tokenId')
    @HttpCode(204)
    async revokeToken(@Param('hostId') hostId: string, @Param('runtimeId') runtimeId: string, @Param('tokenId') tokenId: string, @Res({ passthrough: true }) reply: any) {
        await this.hostTokens.revoke(hostId, runtimeId, tokenId);
        reply.code(204);
        return undefined;
    }

    @Get('consumers/:id/hosts')
    async consumerHosts(@Param('id') id: string) {
        const consumer = await this.consumersRepo.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);
        return this.hostDiscovery.discover(consumer.id, consumer.root);
    }

    @Post('consumers/:id/hosts/sync')
    @HttpCode(200)
    hostSyncRoute(@Body() body: any) {
        return this.hostSync.sync(body || {});
    }

    @Get('consumers/:id/worker-placement')
    listPlacements(@Param('id') id: string) {
        return this.hostRuntime.listWorkerPlacements(id);
    }

    @Put('consumers/:id/workers/:workerId/placement')
    putPlacement(@Param('id') id: string, @Param('workerId') workerId: string, @Body() body: any) {
        return this.hostRuntime.putWorkerPlacement(id, workerId, body || {});
    }

    @Post('consumers/:id/hosts/:hostId/capability')
    @HttpCode(200)
    async capability(@Param('id') id: string, @Param('hostId') hostId: string, @Body() body: any) {
        const card = this.hostProbe.assess({ ...(body || {}), host: { ...((body || {}).host || {}), id: hostId } });
        this.cards.set(`${id}::${hostId}`, card);
        const consumer = await this.store.getConsumer(id).catch(() => null);
        if (consumer?.root) {
            try {
                mkdirSync(join(consumer.root, '.harness'), { recursive: true });
                writeFileSync(join(consumer.root, '.harness', 'host-capability.json'), JSON.stringify(card, null, 2));
            } catch { /* best effort */ }
        }
        return card;
    }

    @Get('consumers/:id/hosts/:hostId/capability')
    async getCapability(@Param('id') id: string, @Param('hostId') hostId: string) {
        const card = this.cards.get(`${id}::${hostId}`);
        if (!card) throw new NotFoundException({ code: 'NOT_FOUND', message: 'capability card not found' });
        return card;
    }
}
