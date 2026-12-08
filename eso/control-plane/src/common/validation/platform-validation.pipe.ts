import { BadRequestException, ValidationPipe } from '@nestjs/common';

/** Shared strict pipe for PlatformAppModule; the demo factory keeps its own pipe. */
export function createPlatformValidationPipe(): ValidationPipe {
    return new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: false },
        exceptionFactory: (errors) => new BadRequestException({
            code: 'VALIDATION_FAILED',
            message: 'Request validation failed',
            detail: errors
                .flatMap((error) => Object.values(error.constraints ?? {}))
                .join('; '),
        }),
    });
}
