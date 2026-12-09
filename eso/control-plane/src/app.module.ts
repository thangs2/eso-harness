import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { PgPersistenceModule } from './common/infrastructure/persistence/pg-persistence.module.js';
import { PlatformAuthModule } from './common/auth/platform-auth.module.js';
import { PlatformHealthModule } from './modules/health/platform/platform-health.module.js';
import { PlatformFsBrowseModule } from './common/fs/platform-fs-browse.module.js';
import { PlatformTelemetryModule } from './modules/telemetry/platform/platform-telemetry.module.js';
import { PlatformBoundariesModule } from './modules/boundaries/platform/platform-boundaries.module.js';
import { PlatformMailboxModule } from './modules/mailbox/platform/platform-mailbox.module.js';
import { PlatformObservationsModule } from './modules/observations/platform/platform-observations.module.js';
import { PlatformMemoryTransferModule } from './modules/memory/platform/platform-memory-transfer.module.js';
import { PlatformHostsModule } from './modules/hosts/platform/platform-hosts.module.js';
import { PlatformPluginsModule } from './modules/plugins/platform/platform-plugins.module.js';
import { PlatformProvisioningModule } from './modules/provisioning/platform/platform-provisioning.module.js';
import { PlatformConsumersModule } from './modules/consumers/platform/platform-consumers.module.js';
import { PlatformEvidenceModule } from './modules/evidence-ledger/platform/platform-evidence.module.js';
import { PlatformVerdictObservatoryModule } from './modules/verdict/platform/platform-verdict-observatory.module.js';
import { PlatformLearningModule } from './modules/learning/platform/platform-learning.module.js';
import { PlatformWorkersFlowsRulesModule } from './modules/flows/platform/platform-workers-flows-rules.module.js';
import { PlatformKnowledgeModule } from './modules/knowledge/platform/platform-knowledge.module.js';
import { CorsAndTraversalMiddleware } from './common/http/cors-traversal.middleware.js';
import { UnifiedAuthGuard } from './common/auth/unified-auth.guard.js';
import { PlatformExceptionFilter } from './common/filters/platform-exception.filter.js';

/**
 * Production boundary. Demo-only HTTP modules and AppModule were removed in MP-7.4b.
 */
@Module({
    imports: [
        PgPersistenceModule,
        PlatformAuthModule,
        PlatformHealthModule,
        PlatformFsBrowseModule,
        PlatformTelemetryModule,
        PlatformBoundariesModule,
        PlatformMailboxModule,
        PlatformObservationsModule,
        PlatformMemoryTransferModule,
        PlatformHostsModule,
        PlatformPluginsModule,
        PlatformProvisioningModule,
        PlatformConsumersModule,
        PlatformEvidenceModule,
        PlatformVerdictObservatoryModule,
        PlatformLearningModule,
        PlatformWorkersFlowsRulesModule,
        PlatformKnowledgeModule,
    ],
    providers: [
        { provide: APP_GUARD, useClass: UnifiedAuthGuard },
        { provide: APP_FILTER, useClass: PlatformExceptionFilter },
    ],
})
export class PlatformAppModule implements NestModule {
    configure(consumer: MiddlewareConsumer): void {
        consumer.apply(CorsAndTraversalMiddleware).forRoutes('*');
    }
}
