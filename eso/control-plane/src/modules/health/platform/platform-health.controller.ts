import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';

import { PgPoolService } from '../../../common/infrastructure/persistence/pg-pool.service.js';
import { Public } from '../../../common/auth/unified-auth.decorators.js';

@Controller('health')
export class PlatformHealthController {
    constructor(private readonly pool: PgPoolService) {}

    private async check() {
        try {
            await this.pool.query('SELECT 1');
            return {
                status: 'ok',
                service: 'eso-control-plane',
                timestamp: new Date().toISOString(),
            };
        } catch {
            throw new ServiceUnavailableException({
                code: 'STORE_UNAVAILABLE',
                message: 'Control plane store check failed',
            });
        }
    }

    @Get()
    @Public()
    checkHealth() {
        return this.check();
    }

    @Get('live')
    @Public()
    live() {
        return {
            status: 'ok',
            service: 'eso-control-plane',
            check: 'live',
            timestamp: new Date().toISOString(),
        };
    }

    @Get('ready')
    @Public()
    ready() {
        return this.check();
    }
}
