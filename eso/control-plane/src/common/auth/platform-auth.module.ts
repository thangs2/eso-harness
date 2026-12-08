import { Global, Module } from '@nestjs/common';

import { AuthService, loadAuthConfig } from './auth.js';
import { HostTokenService } from './host-token.service.js';
import { PlatformAuthController } from './platform-auth.controller.js';
import { HOST_TOKEN_STORE } from './host-token-store.port.js';
import { PgHostTokenRepository } from '../infrastructure/persistence/repositories/pg-host-token.repository.js';
import { PgPoolService } from '../infrastructure/persistence/pg-pool.service.js';

@Global()
@Module({
    controllers: [PlatformAuthController],
    providers: [
        {
            provide: AuthService,
            useFactory: () => new AuthService(loadAuthConfig({ env: process.env })),
        },
        HostTokenService,
        {
            provide: HOST_TOKEN_STORE,
            useFactory: (pool: PgPoolService) => new PgHostTokenRepository(pool),
            inject: [PgPoolService],
        },
    ],
    exports: [AuthService, HostTokenService],
})
export class PlatformAuthModule {}
