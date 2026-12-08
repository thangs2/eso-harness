import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put } from '@nestjs/common';
import { EvidenceIngestService } from '../../ingest/ingest.service.js';
import { EvidenceLedgerService } from '../evidence-ledger.service.js';
import { EvidenceScoreService } from '../../evidence-score/evidence-score.service.js';

@Controller('api/v1/consumers/:id')
export class PlatformEvidenceController {
    constructor(
        private readonly ingest: EvidenceIngestService,
        private readonly evidence: EvidenceLedgerService,
        private readonly score: EvidenceScoreService,
    ) {}

    @Post('ingest/events')
    @HttpCode(202)
    ingestEvents(@Param('id') id: string, @Body() body: any) {
        return this.ingest.ingest(id, body ?? {});
    }

    @Get('ingest/events')
    records(@Param('id') id: string) {
        return this.ingest.records(id);
    }

    @Post('evidence')
    @HttpCode(201)
    append(@Param('id') id: string, @Body() body: any) {
        return this.evidence.append(id, body ?? {});
    }

    @Get('evidence/:evidenceId')
    get(@Param('id') id: string, @Param('evidenceId') evidenceId: string) {
        return this.evidence.get(id, evidenceId);
    }

    @Put('evidence/:evidenceId')
    @HttpCode(405)
    update() {
        return { code: 'METHOD_NOT_ALLOWED', message: 'evidence ledger is append-only' };
    }

    @Delete('evidence/:evidenceId')
    @HttpCode(405)
    remove() {
        return { code: 'METHOD_NOT_ALLOWED', message: 'evidence ledger is append-only' };
    }

    @Post('evidence-score')
    @HttpCode(200)
    scoreEvidence(@Param('id') id: string, @Body() body: any) {
        return this.score.score(id, body ?? {});
    }
}
