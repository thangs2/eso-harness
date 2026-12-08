import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { PlatformError } from '../../../platform/registry/errors.js';
import { PgPlatformStore } from '../../../platform/registry/store.js';
import { FlowFileService } from '../flow-file.service.js';
import { FlowProposalService } from '../flow-proposal.service.js';
import { WorkerFileService } from '../../workers/worker-file.service.js';
import { WorkerImportService } from '../../workers/worker-import.service.js';
import { WorkerPolicyService } from '../../workers/worker-policy.service.js';
import { RuleFileService } from '../../rules/rule-file.service.js';

function assertFlowOk(result: any, action: string): void {
    if (result?.ok !== false) return;
    if (result?.validation) {
        const errors = Array.isArray(result.validation.errors) ? result.validation.errors : [];
        throw new PlatformError('FLOW_INVALID', errors.length ? errors.join(', ') : `Flow ${action} validation failed`);
    }
    const reason = String(result?.reason || 'FLOW_INVALID');
    if (reason === 'NO_DRAFT') throw new PlatformError('FLOW_NO_DRAFT', `No draft to ${action}`);
    if (reason === 'VERSION_NOT_FOUND') throw new PlatformError('NOT_FOUND', 'Flow version not found');
    if (reason === 'INVALID_DEFAULT') throw new PlatformError('FLOW_INVALID', 'flowId/version must identify a published version');
    throw new PlatformError('FLOW_INVALID', reason);
}

@Controller('api/v1/consumers/:id')
export class PlatformWorkersFlowsRulesController {
    constructor(
        private readonly flows: FlowFileService,
        private readonly flowProposal: FlowProposalService,
        private readonly workers: WorkerFileService,
        private readonly workerImport: WorkerImportService,
        private readonly workerPolicy: WorkerPolicyService,
        private readonly rules: RuleFileService,
        private readonly store: PgPlatformStore,
    ) {}

    @Get('flows')
    listFlows(@Param('id') id: string) { return this.flows.list(id); }

    @Get('slp/flow-proposal')
    proposal(@Param('id') id: string) { return this.flowProposal.preview(id); }

    @Post('slp/flow-proposal/apply')
    @HttpCode(200)
    applyProposal(@Param('id') id: string) { return this.flowProposal.apply(id); }

    @Get('flows/default')
    defaultFlow(@Param('id') id: string) { return this.flows.defaultFlow(id); }

    @Put('flows/default')
    async setDefault(@Param('id') id: string, @Body() body: any) {
        const result = await this.flows.setDefault(id, String(body?.flowId || ''), Number(body?.version) || 0);
        assertFlowOk(result, 'set default');
        return result;
    }

    @Get('workers/sync/status')
    syncStatus(@Param('id') id: string) { return this.workers.sourceStatus(id); }

    @Post('workers/sync')
    @HttpCode(200)
    async sync(@Param('id') id: string) { await this.workers.refreshIndex(id); return this.workers.sourceStatus(id); }

    @Post('workers/sync/promote/:workerId')
    @HttpCode(200)
    promote(@Param('id') id: string, @Param('workerId') workerId: string) { return this.workers.promoteProjection(id, workerId); }

    @Post('workers/import/preview')
    @HttpCode(200)
    importPreview(@Param('id') id: string, @Body() body: any) { return this.workerImport.preview(id, Array.isArray(body?.files) ? body.files : []); }

    @Post('workers/import/audit')
    @HttpCode(200)
    async importAudit(@Param('id') id: string, @Body() body: any) {
        await this.store.recordWorkerImport(id, { sourceFile: String(body?.sourceFile || ''), sourceHash: String(body?.sourceHash || ''), sourceType: String(body?.sourceType || 'unknown'), workerId: String(body?.workerId || ''), action: String(body?.action || 'import'), detail: body?.detail || {} });
        return { ok: true };
    }

    @Get('workers/imports')
    imports(@Param('id') id: string, @Query('limit') limit?: string) { return this.store.listWorkerImports(id, Number(limit) || 50); }

    @Get('rules')
    listRules(@Param('id') id: string) { return this.rules.list(id); }

    @Post('rules/import/preview')
    @HttpCode(200)
    rulePreview(@Param('id') id: string, @Body() body: any) { return this.rules.preview(id, Array.isArray(body?.files) ? body.files : []); }

    @Post('rules/import/apply')
    @HttpCode(200)
    ruleApply(@Param('id') id: string, @Body() body: any) { return this.rules.apply(id, Array.isArray(body?.candidates) ? body.candidates : []); }

    @Get('material/summary')
    material(@Param('id') id: string) { return this.rules.materialCounts(id); }

    @Get('flows/:flowId')
    getFlow(@Param('id') id: string, @Param('flowId') flowId: string, @Query('version') version?: string) { return this.flows.get(id, flowId, Number(version) || undefined); }

    @Put('flows/:flowId')
    saveFlow(@Param('id') id: string, @Param('flowId') flowId: string, @Body() body: any) { return this.flows.saveDraft(id, flowId, body || {}); }

    @Post('flows/:flowId/validate')
    @HttpCode(200)
    validateFlow(@Param('id') id: string, @Param('flowId') flowId: string, @Body() body: any) { return this.flows.validate(id, body || {}, flowId); }

    @Delete('flows/:flowId/draft')
    deleteDraft(@Param('id') id: string, @Param('flowId') flowId: string) { return this.flows.deleteDraft(id, flowId); }

    @Post('flows/:flowId/publish')
    @HttpCode(200)
    async publish(@Param('id') id: string, @Param('flowId') flowId: string) { const result = await this.flows.publish(id, flowId); assertFlowOk(result, 'publish'); return result; }

    @Get('flows/:flowId/versions')
    versions(@Param('id') id: string, @Param('flowId') flowId: string) { return this.flows.listVersions(id, flowId); }

    @Get('workers')
    readWorkers(@Param('id') id: string) { return this.workers.read(id); }

    @Put('workers')
    writeWorkers(@Param('id') id: string, @Body() body: any) {
        if (Array.isArray(body?.edges) && body.edges.length > 0) throw new PlatformError('EDGES_MOVED_TO_FLOW', 'Use PUT /consumers/:id/flows/:flowId and publish');
        return this.workers.write(id, { workers: Array.isArray(body?.workers) ? body.workers : [], edges: Array.isArray(body?.edges) ? body.edges : [], bindings: Array.isArray(body?.bindings) ? body.bindings : [] });
    }

    @Post('workers/:workerId/check')
    @HttpCode(200)
    check(@Param('id') id: string, @Param('workerId') workerId: string, @Body() body: any) { return this.workerPolicy.checkAndRecord(id, workerId, { verb: body?.verb, path: body?.path, evidence: Array.isArray(body?.evidence) ? body.evidence : [] }); }

    @Post('workers/:workerId/write')
    @HttpCode(200)
    write(@Param('id') id: string, @Param('workerId') workerId: string, @Body() body: any) { return this.workerPolicy.write(id, workerId, { path: body?.path, content: body?.content, evidence: Array.isArray(body?.evidence) ? body.evidence : [] }); }

    @Post('workers/:workerId/handoff')
    @HttpCode(200)
    handoff(@Param('id') id: string, @Param('workerId') workerId: string, @Body() body: any) { return this.workerPolicy.handoff(id, workerId, String(body?.toWorkerId || ''), Array.isArray(body?.evidence) ? body.evidence : [], body?.work || {}, String(body?.outcome || '')); }

    @Post('workers/:workerId/handoffs/:handoffId/accept')
    @HttpCode(200)
    acceptHandoff(@Param('id') id: string, @Param('workerId') workerId: string, @Param('handoffId') handoffId: string) { return this.workerPolicy.acceptHandoff(id, workerId, handoffId); }

    @Get('workers/:workerId/handoffs')
    handoffs(@Param('id') id: string, @Param('workerId') workerId: string, @Query('limit') limit?: string) { return this.workerPolicy.listHandoffs(id, workerId, Number(limit) || 50); }

    @Get('workers/:workerId/events')
    workerEvents(@Param('id') id: string, @Param('workerId') workerId: string, @Query('limit') limit?: string) { return this.workerPolicy.listEvents(id, workerId, Number(limit) || 50); }

    @Delete('rules/:ruleId')
    removeRule(@Param('id') id: string, @Param('ruleId') ruleId: string) { return this.rules.remove(id, ruleId); }
}
