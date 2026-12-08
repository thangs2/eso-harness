import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { IsString } from 'class-validator';

import { PlatformExceptionFilter } from '../src/common/filters/platform-exception.filter.js';
import { createPlatformValidationPipe } from '../src/common/validation/platform-validation.pipe.js';
import { PlatformError } from '../src/platform/registry/errors.js';

function capture(exception: unknown) {
    let status = 0;
    let body: any = null;
    let contentType = '';
    const reply = {
        code(value: number) { status = value; return this; },
        header(key: string, value: string) { if (key.toLowerCase() === 'content-type') contentType = value; return this; },
        send(value: any) { body = value; return this; },
    };
    const host = { switchToHttp: () => ({ getResponse: () => reply, getRequest: () => ({ headers: {} }) }) };
    const filter = new PlatformExceptionFilter({ httpAdapter: {} } as any);
    filter.catch(exception, host as any);
    return { status, body, contentType };
}

test('PlatformExceptionFilter maps PlatformError, 404, validation, 413, and unknown errors', () => {
    const platform = capture(new PlatformError('CONSUMER_NOT_FOUND', 'missing'));
    assert.equal(platform.status, 404);
    assert.deepEqual(platform.body, { code: 'CONSUMER_NOT_FOUND', message: 'Consumer not found', detail: 'missing' });

    const notFound = capture(new NotFoundException());
    assert.equal(notFound.status, 404);
    assert.deepEqual(notFound.body, { code: 'CONSUMER_NOT_FOUND', message: 'Consumer not found' });

    const validation = capture(new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Request validation failed',
        detail: 'name must be a string',
    }));
    assert.equal(validation.status, 400);
    assert.equal(validation.body.code, 'VALIDATION_FAILED');

    const fastify = capture({ statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE', message: 'Request body is too large' });
    assert.equal(fastify.status, 413);
    assert.equal(fastify.body.code, 'FST_ERR_CTP_BODY_TOO_LARGE');
    assert.equal(fastify.contentType, 'application/json; charset=utf-8');

    const unknown = capture(new Error('postgres://secret'));
    assert.equal(unknown.status, 500);
    assert.equal(unknown.body.code, 'INTERNAL_ERROR');
    assert.doesNotMatch(unknown.body.message, /postgres|secret/);
});

test('createPlatformValidationPipe rejects a DTO violation as VALIDATION_FAILED', async () => {
    class ProbeDto {
        @IsString()
        name!: string;
    }
    const pipe = createPlatformValidationPipe();
    await assert.rejects(
        () => pipe.transform({}, { type: 'body', metatype: ProbeDto }),
        (error: any) => error instanceof BadRequestException
            && error.getStatus() === 400
            && error.getResponse()?.code === 'VALIDATION_FAILED',
    );
});
