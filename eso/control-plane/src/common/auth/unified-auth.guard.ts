import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { AuthService, parseAuthorization } from './auth.js';
import { HostTokenService } from './host-token.service.js';
import { fail } from '../../platform/registry/errors.js';
import { AUTH_MODE, IS_PUBLIC, type UnifiedAuthMode } from './unified-auth.decorators.js';

@Injectable()
export class UnifiedAuthGuard implements CanActivate {
    constructor(
        private readonly reflector: Reflector,
        private readonly auth: AuthService,
        private readonly hostTokens: HostTokenService,
    ) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const publicRoute = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
            context.getHandler(),
            context.getClass(),
        ]);
        if (publicRoute) return true;

        const mode = this.reflector.getAllAndOverride<UnifiedAuthMode>(AUTH_MODE, [
            context.getHandler(),
            context.getClass(),
        ]) ?? 'any';
        const request = context.switchToHttp().getRequest<any>();
        const header = request.headers?.authorization;
        const parsed = parseAuthorization(header);
        if (!parsed) fail('AUTH_REQUIRED');

        let actor: any;
        if (mode === 'basic') {
            if (parsed.scheme !== 'basic') fail('AUTH_INVALID');
            actor = this.auth.authenticate(header);
        } else if (mode === 'bearer') {
            if (parsed.scheme !== 'bearer') fail('AUTH_INVALID');
            actor = this.auth.authenticate(header);
        } else if (mode === 'host') {
            // Mirrors server.ts `scopedHostOrOperator`: operator/machine first, then a host token.
            try {
                actor = this.auth.authenticate(header);
            } catch (error) {
                if (parsed.scheme !== 'bearer') throw error;
                actor = await this.hostTokens.authenticate(parsed.value);
            }
        } else {
            actor = this.auth.authenticate(header);
        }

        if (actor?.kind === 'host') {
            const scopedId = String(request.params?.id ?? request.params?.consumer ?? '');
            if (scopedId && actor.consumerId !== scopedId) fail('AUTH_INVALID');
        }
        request.actor = actor;
        return true;
    }
}
