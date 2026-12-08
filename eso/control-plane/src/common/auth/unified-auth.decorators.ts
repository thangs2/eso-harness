import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';

export const IS_PUBLIC = 'eso:auth:public';
export const AUTH_MODE = 'eso:auth:mode';

export type UnifiedAuthMode = 'basic' | 'bearer' | 'any' | 'host';

/** Route is reachable without any credential. */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Credential shape accepted by the global guard. Default is `any` (Basic or machine Bearer). */
export const AuthMode = (mode: UnifiedAuthMode) => SetMetadata(AUTH_MODE, mode);

/** The actor resolved by UnifiedAuthGuard. */
export const CurrentActor = createParamDecorator(
    (_data: unknown, context: ExecutionContext) => context.switchToHttp().getRequest()?.actor,
);
