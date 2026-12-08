import { Controller, Get, HttpException, Req } from '@nestjs/common';

import { AuthService } from './auth.js';
import { AuthMode, Public } from './unified-auth.decorators.js';

@Controller('api/v1/auth')
export class PlatformAuthController {
    constructor(private readonly auth: AuthService) {}

    @Get('me')
    @AuthMode('any')
    me(@Req() request: any) {
        return this.auth.me(request.headers?.authorization);
    }

    @Get('dev-credential')
    @Public()
    devCredential(@Req() request: any) {
        const remote = request.ip || request.socket?.remoteAddress || request.raw?.socket?.remoteAddress || '';
        const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
        const environment = process.env.ESO_ENV || process.env.NODE_ENV || 'development';
        if (!isLoopback || environment === 'production') {
            throw new HttpException({ code: 'NOT_FOUND', message: 'Not found' }, 404);
        }
        return this.auth.devCredential();
    }
}
