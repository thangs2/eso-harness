import { Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { PgPlatformStore } from '../../../platform/registry/store.js';
import { PlatformError } from '../../../platform/registry/errors.js';
import { KnowledgeIndexService } from '../knowledge-index.service.js';
import { ArtifactLifecycleService } from '../artifact-lifecycle.service.js';
import { ReconciliationScannerService } from '../reconciliation-scanner.service.js';
import { KnowledgeCheckService } from '../knowledge-check.service.js';
import { LocalEmbeddingService } from '../local-embedding.service.js';
import { KnowledgeRetrievalService } from '../knowledge-retrieval.service.js';
import { KnowledgeEvalService } from '../knowledge-eval.service.js';
import { InventoryService } from '../../inventory/inventory.service.js';
import { SufficiencyService } from '../../sufficiency/sufficiency.service.js';
import { KnowledgeMappingService } from '../knowledge-mapping.service.js';
import { KnowledgeMappingCheckService } from '../knowledge-mapping-check.service.js';
import { GraphImpactService } from '../../graph/application/services/graph-impact.service.js';
import { ArchQueryService } from '../../arch-query/arch-query.service.js';

function templateKinds(value: unknown): string[] | undefined {
    if (typeof value !== 'string' || !value.trim()) return undefined;
    const kinds = value.split(',').map((kind) => kind.trim()).filter(Boolean);
    return kinds.length > 0 ? kinds : undefined;
}

@Controller('api/v1')
export class PlatformKnowledgeController {
    constructor(
        private readonly store: PgPlatformStore,
        private readonly knowledgeIndex: KnowledgeIndexService,
        private readonly artifacts: ArtifactLifecycleService,
        private readonly reconciliation: ReconciliationScannerService,
        private readonly knowledgeCheck: KnowledgeCheckService,
        private readonly embedding: LocalEmbeddingService,
        private readonly retrieval: KnowledgeRetrievalService,
        private readonly evaluation: KnowledgeEvalService,
        private readonly inventory: InventoryService,
        private readonly sufficiency: SufficiencyService,
        private readonly mapping: KnowledgeMappingService,
        private readonly mappingCheck: KnowledgeMappingCheckService,
        private readonly graphImpact: GraphImpactService,
        private readonly archQuery: ArchQueryService,
    ) {}

    @Get('consumers/:id/knowledge')
    summary(@Param('id') id: string) { return this.store.knowledgeSummary(id); }

    @Get('consumers/:id/knowledge/flows')
    flows(@Param('id') id: string) { return this.store.knowledgeFlows(id); }

    @Get('consumers/:id/knowledge/edge-claims')
    edgeClaims(@Param('id') id: string, @Query('edgeId') edgeId?: string) { return this.store.knowledgeEdgeClaims(id, edgeId); }

    @Get('consumers/:id/knowledge/external-refs')
    externalRefs(@Param('id') id: string, @Query('docId') docId?: string) { return this.store.knowledgeExternalRefs(id, docId); }

    @Get('consumers/:id/knowledge/coverage')
    coverage(@Param('id') id: string) { return this.store.knowledgeCoverage(id); }

    @Get('consumers/:id/knowledge/inventory')
    inventoryView(@Param('id') id: string, @Query('kinds') kinds?: string) { const value = templateKinds(kinds); return this.inventory.inventory(id, value ? { template: value } : undefined); }

    @Get('consumers/:id/knowledge/sufficiency')
    sufficiencyView(@Param('id') id: string, @Query('kinds') kinds?: string) { const value = templateKinds(kinds); return this.sufficiency.check(id, value ? { template: value } : undefined); }

    @Post('consumers/:id/knowledge/check')
    @HttpCode(200)
    check(@Param('id') id: string) { return this.knowledgeCheck.check(id); }

    @Get('consumers/:id/knowledge/docs')
    docs(@Param('id') id: string, @Query('q') q?: string, @Query('limit') limit?: string) { return this.store.knowledgeDocs(id, typeof q === 'string' ? q : '', Number(limit) || 50); }

    @Get('consumers/:id/knowledge/docs/:docId')
    doc(@Param('id') id: string, @Param('docId') docId: string) { return this.store.knowledgeDoc(id, docId); }

    @Get('consumers/:id/knowledge/findings')
    findings(@Param('id') id: string, @Query('limit') limit?: string) { return this.store.knowledgeFindings(id, Number(limit) || 50); }

    @Post('consumers/:id/knowledge/index')
    @HttpCode(200)
    index(@Param('id') id: string) { return this.knowledgeIndex.index(id); }

    @Post('consumers/:id/knowledge/evaluate')
    @HttpCode(200)
    evaluate(@Param('id') id: string, @Body() body: any) { return this.evaluation.evaluate(id, Array.isArray(body?.cases) ? body.cases : [], body?.k, body?.weights); }

    @Get('consumers/:id/knowledge/embeddings')
    embeddings(@Param('id') id: string) { return this.embedding.status(id); }

    @Post('consumers/:id/knowledge/embed')
    @HttpCode(200)
    embed(@Param('id') id: string, @Body() body: any) { return this.embedding.embedPending(id, Number(body?.batchSize) || 8); }

    @Post('consumers/:id/knowledge/retrieve')
    @HttpCode(200)
    retrieve(@Param('id') id: string, @Body() body: any) { return this.retrieval.retrieve(id, String(body?.query || ''), { type: body?.type, status: body?.status, limit: body?.limit, graphDepth: body?.graphDepth, weights: body?.weights, tier: body?.tier, budgetTokens: body?.budgetTokens, context: body?.context }); }

    @Get('consumers/:id/knowledge/search')
    search(@Param('id') id: string, @Query() q: any) {
        let context: any;
        if (q?.context) { try { context = JSON.parse(String(q.context)); } catch {} }
        return this.retrieval.retrieve(id, String(q?.q || ''), { type: q?.type, status: q?.status, limit: Number(q?.limit) || 20, tier: q?.tier, budgetTokens: q?.budgetTokens, context });
    }

    @Get('consumers/:id/knowledge/mapping')
    mappingView(@Param('id') id: string) { return this.mapping.mapping(id); }

    @Get('consumers/:id/knowledge/mapping/check')
    mappingCheckView(@Param('id') id: string) { return this.mappingCheck.check(id); }

    @Post('consumers/:id/artifacts')
    @HttpCode(201)
    ingest(@Param('id') id: string, @Body() body: any) { return this.artifacts.ingest(id, body || {}); }

    @Get('consumers/:id/artifacts')
    listArtifacts(@Param('id') id: string, @Query() q: any) { return this.artifacts.list(id, { origin: q?.origin, ktState: q?.ktState }); }

    @Post('consumers/:id/artifacts/:artifactId/promote')
    @HttpCode(200)
    promote(@Param('id') id: string, @Param('artifactId') artifactId: string) { return this.artifacts.promote(id, artifactId); }

    @Get('consumers/:id/artifacts/:artifactId')
    async getArtifact(@Param('id') id: string, @Param('artifactId') artifactId: string) {
        const artifact = await this.artifacts.get(id, artifactId);
        if (!artifact) throw new NotFoundException({ code: 'NOT_FOUND', message: `Artifact ${artifactId} not found` });
        return artifact;
    }

    @Post('consumers/:id/reconciliation/scan')
    @HttpCode(200)
    scan(@Param('id') id: string, @Body() body: any) { return this.reconciliation.scan(id, { scope: body?.scope }); }

    @Get('consumers/:id/reconciliation/gaps')
    gaps(@Param('id') id: string) { return this.reconciliation.getLastScan(id); }

    @Post('consumers/:id/reconciliation/ignore')
    @HttpCode(200)
    ignore(@Param('id') id: string, @Body() body: any) { return this.reconciliation.ignoreGap(id, { gapId: body?.gapId, filePath: body?.filePath, symbol: body?.symbol, reason: body?.reason }); }

    @Post('consumers/:id/reconciliation/relock')
    @HttpCode(200)
    relock(@Param('id') id: string, @Body() body: any) { return this.reconciliation.relockHash(id, { gapId: body?.gapId, filePath: body?.filePath }); }

    @Post('consumers/:id/reconciliation/sync-index')
    @HttpCode(200)
    syncIndex(@Param('id') id: string) { return this.reconciliation.syncIndex(id); }

    @Get('consumers/:id/graph/impact')
    impact(@Param('id') id: string, @Query() q: any) { return this.graphImpact.impact(id, { target: q?.target, kind: q?.kind, direction: q?.direction, depth: q?.depth, fanout: q?.fanout, project: q?.project, buildId: q?.buildId }); }

    @Post('consumers/:id/arch/ask')
    @HttpCode(200)
    async archScoped(@Param('id') id: string, @Body() body: any) {
        const consumer = await this.store.getConsumer(id);
        if (!consumer) throw new PlatformError('CONSUMER_NOT_FOUND', id);
        if (!consumer.root) throw new PlatformError('ROOT_NOT_FOUND', id);
        return this.archQuery.assertContract(this.archQuery.ask(body ?? {}, consumer.root));
    }

    @Post('arch/ask')
    @HttpCode(200)
    arch(@Body() body: any) { return this.archQuery.assertContract(this.archQuery.ask(body ?? {})); }
}
