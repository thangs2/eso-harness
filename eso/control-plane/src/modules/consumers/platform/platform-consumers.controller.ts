import { All, Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query } from '@nestjs/common';

import { PgPlatformStore, stackVersionsHash } from '../../../platform/registry/store.js';
import { PgConsumerRepository } from '../../../common/infrastructure/persistence/repositories/pg-consumer.repository.js';
import { PgStackVersionRepository } from '../../../common/infrastructure/persistence/repositories/pg-stack-version.repository.js';
import { PlatformError } from '../../../platform/registry/errors.js';
import { RegistryService } from '../../../platform/registry/service.js';
import { RegistryQueryService } from '../query/registry-query.service.js';
import { RegistrationService } from '../registration/registration.service.js';
import { UpdateConsumerService } from '../update/update.service.js';
import { LifecycleService } from '../lifecycle/lifecycle.service.js';
import { PurgeService } from '../purge/purge.service.js';
import { ProfileService } from '../../profiles/profile.service.js';
import { HarnessMigrationService } from '../migration/harness-migration.service.js';
import { LegacyHarnessService } from '../legacy/legacy-harness.service.js';
import { IsolationService } from '../../../common/db/isolation.js';
import type { ScopedDb } from '../../../common/db/isolation.js';
import { SCOPED_DB } from '../../../common/infrastructure/persistence/pg-persistence.module.js';
import { CurrentActor } from '../../../common/auth/unified-auth.decorators.js';
import { PlatformProvisioningService } from '../../provisioning/platform/platform-provisioning.service.js';

@Controller('api/v1')
export class PlatformConsumersController {
    constructor(
        private readonly store: PgPlatformStore,
        private readonly consumersRepo: PgConsumerRepository,
        private readonly stackVersionsRepo: PgStackVersionRepository,
        @Inject(SCOPED_DB) private readonly scoped: ScopedDb,
        private readonly registry: RegistryService,
        private readonly query: RegistryQueryService,
        private readonly registration: RegistrationService,
        private readonly updates: UpdateConsumerService,
        private readonly lifecycle: LifecycleService,
        private readonly purge: PurgeService,
        private readonly profiles: ProfileService,
        private readonly migration: HarnessMigrationService,
        private readonly legacy: LegacyHarnessService,
        private readonly provisioning: PlatformProvisioningService,
        private readonly isolation: IsolationService,
    ) {}

    private async stackVersionView(consumerId: string) {
        const consumer = await this.consumersRepo.getConsumer(consumerId);
        const versions = await this.stackVersionsRepo.listByConsumer(consumerId);
        return { consumerId, version: consumer?.version ?? null, versionsHash: stackVersionsHash(versions), versions };
    }

    @Get('consumers')
    list(@Query() query: any) {
        return this.query.list({
            includeDeleted: query?.include_deleted === 'true' || query?.include_deleted === true,
            status: typeof query?.status === 'string' && query.status ? query.status : null,
            limit: query?.limit === undefined || query?.limit === '' ? undefined : Number(query.limit),
            offset: query?.offset === undefined || query?.offset === '' ? undefined : Number(query.offset),
        });
    }

    @Post('consumers/plan')
    @HttpCode(200)
    plan(@Body() body: any) {
        if (!body?.id || !body?.root) throw new PlatformError('INVALID_CONSUMER_ID', 'id and root are required for a plan');
        return {
            root: body.root,
            consumer: body.id,
            profile: body.profile ?? {},
            files: [{ relative: '.harness/config.json', action: 'create-if-missing', preview: { id: body.id, name: body.name, root: body.root, profile: body.profile } }],
            warnings: [],
            generatedAt: new Date().toISOString(),
        };
    }

    @Post('consumers')
    @HttpCode(201)
    async create(@Body() body: any, @CurrentActor() actor: any) {
        const record = await this.registration.register({
            id: body?.id,
            name: body?.name,
            root: body?.root,
            sdlcRoot: body?.sdlcRoot ?? null,
            profile: body?.profile,
            zones: body?.zones,
            actor,
        });
        if (body?.profile?.canonical) {
            await this.provisioning.provisionNew(record.id, body);
            return this.query.get(record.id);
        }
        return record;
    }

    @Get('consumers/:id')
    get(@Param('id') id: string) { return this.query.get(id); }

    @Put('consumers/:id')
    async update(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        const result = await this.updates.update(id, {
            id: body?.id,
            name: body?.name,
            profile: body?.profile,
            zones: body?.zones,
            expected_version: body?.expected_version,
            actor,
        });
        await this.provisioning.reprovision(id, { ...body, preserveProfileHash: true });
        return result.consumer;
    }

    @Post('consumers/:id/retire') @HttpCode(200)
    retire(@Param('id') id: string, @CurrentActor() actor: any) { return this.lifecycle.transition(id, 'retire', actor); }

    @Post('consumers/:id/reactivate') @HttpCode(200)
    reactivate(@Param('id') id: string, @CurrentActor() actor: any) { return this.lifecycle.transition(id, 'reactivate', actor); }

    @Post('consumers/:id/delete') @HttpCode(200)
    remove(@Param('id') id: string, @CurrentActor() actor: any) { return this.lifecycle.transition(id, 'delete', actor); }

    @Post('consumers/:id/restore') @HttpCode(200)
    restore(@Param('id') id: string, @CurrentActor() actor: any) { return this.lifecycle.transition(id, 'restore', actor); }

    @Post('consumers/:id/purge') @HttpCode(200)
    purgeConsumer(@Param('id') id: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.purge.purge(id, body?.confirm_id, actor);
    }

    @Get('consumers/:id/stack-versions')
    async stackVersions(@Param('id') id: string) {
        const consumer = await this.consumersRepo.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);
        return this.stackVersionView(consumer.id);
    }

    @Put('consumers/:id/stack-versions')
    async replaceStackVersions(@Param('id') id: string, @Body() body: any) {
        const consumer = await this.consumersRepo.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', `Consumer not found: ${id}`);
        const currentVersions = await this.stackVersionsRepo.listByConsumer(consumer.id);
        const currentHash = stackVersionsHash(currentVersions);
        const base = body?.baseVersion;
        if (base === undefined || base === null || base === '') throw new PlatformError('STALE_VERSION', 'baseVersion is required for a replace-all stack-version write');
        const baseString = String(base);
        const matchesConsumer = /^\d+$/.test(baseString) && Number(baseString) === consumer.version;
        if (!matchesConsumer && baseString !== currentHash) {
            throw new PlatformError('STALE_VERSION', `baseVersion is stale: send consumer version ${consumer.version} or hash ${currentHash}`);
        }
        const now = new Date().toISOString();
        const versions = Array.isArray(body?.versions) ? body.versions : [];
        const normalized = versions.map((item: any) => ({
            consumerId: consumer.id,
            version: Number(item?.version),
            status: item?.status === 'draft' || item?.status === 'retired' ? item.status : 'published',
            layers: Array.isArray(item?.layers) ? item.layers : [],
            publishedAt: item?.publishedAt ?? (item?.status === 'published' ? now : null),
            createdAt: item?.createdAt ?? now,
        }));
        const applied = await this.store.replaceStackVersions(consumer.id, normalized, {
            consumerVersion: consumer.version,
            versionsHash: currentHash,
        });
        if (!applied) throw new PlatformError('STALE_VERSION', 'stack versions changed while this write was in flight');
        return this.stackVersionView(consumer.id);
    }

    @Get('consumers/:id/profile') profile(@Param('id') id: string) { return this.profiles.get(id); }
    @Post('consumers/:id/profile/check') @HttpCode(200) check(@Param('id') id: string) { return this.profiles.check(id); }
    @Post('consumers/:id/profile/materialize') @HttpCode(200) materialize(@Param('id') id: string) { return this.profiles.materialize(id); }

    @Get('consumers/:id/harness-migration/preview') preview(@Param('id') id: string) { return this.migration.preview(id); }
    @Post('consumers/:id/harness-migration/conflicts/:entryId/resolve') @HttpCode(200)
    resolve(@Param('id') id: string, @Param('entryId') entryId: string, @Body() body: any, @CurrentActor() actor: any) {
        return this.migration.resolveConflict(id, entryId, body?.strategy, actor);
    }
    @Post('consumers/:id/harness-migration/apply') @HttpCode(200)
    applyMigration(@Param('id') id: string, @CurrentActor() actor: any) { return this.migration.apply(id, actor); }

    @Get('consumers/:id/legacy-harness') legacyHarness(@Param('id') id: string) { return this.legacy.inspect(id); }
    @Post('consumers/:id/legacy-harness/archive') @HttpCode(200)
    archiveLegacy(@Param('id') id: string, @CurrentActor() actor: any) { return this.legacy.archive(id, actor); }

    @All('c/:consumer/*')
    async consumerScoped(@Param('consumer') consumer: string) {
        return this.isolation.run(consumer, async (session: any) => ({
            consumer,
            searchPath: session.searchPath,
            ok: true,
        }));
    }
}
