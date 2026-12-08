import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';

import { AuthMode, CurrentActor } from '../../../common/auth/unified-auth.decorators.js';
import { PgPlatformStore } from '../../../platform/registry/store.js';
import { PgConsumerRepository } from '../../../common/infrastructure/persistence/repositories/pg-consumer.repository.js';
import { PlatformError } from '../../../platform/registry/errors.js';
import { PluginService } from '../../plugins/plugin.service.js';
import { McpDiscoveryService } from '../../../common/mcp/mcp-discovery.service.js';
import { ConsumerConfigService } from '../../consumer-config/consumer-config.service.js';
import { ConfigSnapshotService, RUNTIME_KEY_PATTERN, etagMatches } from '../../config-snapshot/config-snapshot.service.js';
import { HarnessPackagingService } from '../../harness-packaging/harness-packaging.service.js';
import { SelfUpgradeService } from '../../self-upgrade/self-upgrade.service.js';

@Controller('api/v1')
export class PlatformPluginsController {
    constructor(
        private readonly store: PgPlatformStore,
        private readonly consumersRepo: PgConsumerRepository,
        private readonly plugins: PluginService,
        private readonly mcp: McpDiscoveryService,
        private readonly consumerConfig: ConsumerConfigService,
        private readonly snapshot: ConfigSnapshotService,
        private readonly packaging: HarnessPackagingService,
        private readonly selfUpgrade: SelfUpgradeService,
    ) {}

    @Get('plugins')
    listPlugins() { return this.plugins.list(); }

    @Post('plugins')
    @HttpCode(200)
    installPlugin(@Body() body: any) { return this.plugins.install(body || {}); }

    @Delete('plugins/:pluginId')
    removePlugin(@Param('pluginId') pluginId: string) { return this.plugins.remove(pluginId); }

    @Get('consumers/:id/plugins')
    consumerPlugins(@Param('id') id: string) { return this.plugins.consumer(id); }

    @Put('consumers/:id/plugins/:pluginId')
    configurePlugin(@Param('id') id: string, @Param('pluginId') pluginId: string, @Body() body: any) {
        return this.plugins.configure(id, pluginId, body || {});
    }

    @Post('consumers/:id/plugins/:pluginId/test')
    @HttpCode(200)
    testPlugin(@Param('id') id: string, @Param('pluginId') pluginId: string) {
        return this.plugins.test(id, pluginId);
    }

    @Post('consumers/:id/plugins/:pluginId/sync')
    @HttpCode(200)
    syncPlugin(@Param('id') id: string, @Param('pluginId') pluginId: string) {
        return this.plugins.sync(id, pluginId);
    }

    @Get('consumers/:id/plugins/:pluginId/projects')
    pluginProjects(@Param('id') id: string, @Param('pluginId') pluginId: string) {
        return this.plugins.discoverProjects(id, pluginId);
    }

    @Get('consumers/:id/provider-records')
    providerRecords(@Param('id') id: string, @Query('provider') provider?: string) {
        return this.store.listProviderRecords(id, provider);
    }

    @Get('consumers/:id/mcp')
    async mcpDiscovery(@Param('id') id: string) {
        const consumer = await this.consumersRepo.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);
        return this.mcp.discover(consumer.id, consumer.root);
    }

    @Get('consumers/:id/config/preview')
    configPreview(@Param('id') id: string) { return this.consumerConfig.preview(id); }

    @Put('consumers/:id/config')
    configSave(@Param('id') id: string, @Body() body: any) { return this.consumerConfig.save(id, body || {}); }

    @Get('consumers/:id/config-snapshot')
    @AuthMode('host')
    async configSnapshot(
        @Param('id') id: string,
        @Query('runtimeKey') rawRuntimeKey: string | undefined,
        @Headers('if-none-match') ifNoneMatch: string | undefined,
        @CurrentActor() actor: any,
        @Res({ passthrough: true }) reply: any,
    ) {
        const runtimeKey = rawRuntimeKey === undefined ? undefined : String(rawRuntimeKey);
        if (runtimeKey !== undefined && !RUNTIME_KEY_PATTERN.test(runtimeKey)) {
            throw new PlatformError('HOST_RUNTIME_INVALID', 'runtimeKey must be hostId:runtimeId');
        }
        if (actor?.kind === 'host') {
            if (actor.consumerId !== id) throw new PlatformError('AUTH_INVALID', 'Host token consumer scope mismatch');
            if (!runtimeKey || runtimeKey !== `${actor.hostId}:${actor.runtimeId}`) {
                throw new PlatformError('AUTH_INVALID', 'Host token runtime scope mismatch');
            }
        }
        const snapshot = await this.snapshot.get(id);
        const etag = `"${snapshot.version}"`;
        if (etagMatches(String(ifNoneMatch || ''), snapshot.version)) {
            reply.code(304).header('etag', etag);
            return undefined;
        }
        reply.header('etag', etag).header('cache-control', 'no-cache');
        return snapshot;
    }

    @Get('packaging/report')
    packagingReport() { return this.packaging.inspect(); }

    @Get('self-upgrade/proposals')
    proposals() { return this.selfUpgrade.list(); }

    @Post('self-upgrade/proposals')
    @HttpCode(201)
    propose(@Body() body: any, @CurrentActor() actor: any) {
        return this.selfUpgrade.propose(body || {}, actor);
    }

    @Post('self-upgrade/proposals/:proposalId/approve')
    @HttpCode(200)
    approve(@Param('proposalId') proposalId: string, @CurrentActor() actor: any) {
        return this.selfUpgrade.approve(proposalId, actor);
    }

    @Post('self-upgrade/proposals/:proposalId/apply')
    @HttpCode(200)
    apply(@Param('proposalId') proposalId: string, @CurrentActor() actor: any, @Body() body: any) {
        return this.selfUpgrade.apply(proposalId, actor, body || undefined);
    }
}
