import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import {
    FastifyAdapter,
    NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { ValidationPipe } from '@nestjs/common';
import { AppModule, PlatformAppModule } from './app.module.js';
import { DatabaseService } from './common/infrastructure/database.service.js';
import { AuthConfig } from './common/guards/auth-config.service.js';
import { ProblemDetailsFilter } from './common/filters/problem-details.filter.js';
import type { AuthConfig as PlatformAuthConfig } from './common/auth/auth.js';
import { createPlatformValidationPipe } from './common/validation/platform-validation.pipe.js';
import { PgPlatformStore } from './platform/registry/store.js';
import { SCOPED_DB } from './common/infrastructure/persistence/pg-persistence.module.js';
import { ensureMemorySchema } from './modules/store/postgres.store.js';
import { corsHeaders } from './common/errors/cors.js';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export interface NestControlPlaneOptions {
    db?: any;
    authToken?: string;
    authProject?: string;
    port?: number;
    host?: string;
}

export async function createNestFastifyControlPlane(
    options: NestControlPlaneOptions = {}
): Promise<NestFastifyApplication> {
    const adapter = new FastifyAdapter();
    const app = await NestFactory.create<NestFastifyApplication>(
        AppModule,
        adapter,
        { logger: false }
    );

    // Global validation pipe
    app.useGlobalPipes(
        new ValidationPipe({
            whitelist: true,
            forbidNonWhitelisted: true,
            transform: true,
            transformOptions: { enableImplicitConversion: false },
        })
    );

    // Global Problem Details RFC 9457 exception filter
    app.useGlobalFilters(new ProblemDetailsFilter());

    // Enable graceful shutdown
    app.enableShutdownHooks();

    // Wire database service
    if (options.db) {
        const dbService = app.get(DatabaseService);
        if (dbService) {
            dbService.setDatabase(options.db);
        }
    }

    // Demo UI on :4200 calls this server directly.
    app.enableCors({
        origin: ['http://localhost:4200', 'http://127.0.0.1:4200'],
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization'],
    });

    // Wire auth config
    const authConfig = app.get(AuthConfig);
    if (authConfig) {
        if (options.authToken !== undefined) {
            authConfig.token = options.authToken;
        }
        if (options.authProject !== undefined) {
            authConfig.project = options.authProject;
        } else if (!authConfig.project && process.env.ESO_AUTH_PROJECT) {
            authConfig.project = process.env.ESO_AUTH_PROJECT;
        }
    }

    return app;
}

export interface PlatformControlPlaneOptions {
    auth?: PlatformAuthConfig;
    port?: number;
    host?: string;
}

/**
 * Phase 1 production skeleton: PlatformAppModule on FastifyAdapter + pg.
 * The demo factory above stays untouched for start-be/demo-eso-v2 until Phase 5.
 */
export async function createPlatformControlPlane(
    options: PlatformControlPlaneOptions = {},
): Promise<NestFastifyApplication> {
    const envKeys = ['ESO_AUTH_USER', 'ESO_AUTH_PASSWORD', 'ESO_API_TOKEN'] as const;
    const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
    if (options.auth) {
        process.env.ESO_AUTH_USER = options.auth.user;
        process.env.ESO_AUTH_PASSWORD = options.auth.password;
        process.env.ESO_API_TOKEN = options.auth.token;
    }

    try {
        const adapter = new FastifyAdapter({ logger: false, bodyLimit: 2_000_000 });
        // Raw onRequest, before routing normalizes `..`/`%2f`; same guard as server.ts.
        adapter.getInstance().addHook('onRequest', async (request: any, reply: any) => {
            const rawUrl = String(request.raw?.url ?? request.url ?? '');
            if (rawUrl.startsWith('/api/v1/c/') && /(%2e|%2f|\.\.)/i.test(rawUrl)) {
                for (const [key, value] of Object.entries(corsHeaders(request.headers?.origin))) reply.header(key, value);
                reply.code(400).send({ code: 'INVALID_CONSUMER_ID', message: 'Invalid consumer id' });
                return;
            }
            for (const [key, value] of Object.entries(corsHeaders(request.headers?.origin))) reply.header(key, value);
            if (request.method === 'OPTIONS') {
                reply.code(204).send();
                return;
            }
        });
        const app = await NestFactory.create<NestFastifyApplication>(
            PlatformAppModule,
            adapter,
            { logger: false, abortOnError: false },
        );

        app.useGlobalPipes(createPlatformValidationPipe());
        app.enableShutdownHooks();
        const store = app.get(PgPlatformStore);
        await store.ensurePlatformSchema();
        const scoped = app.get(SCOPED_DB);
        for (const consumer of await store.listConsumers({ status: 'ready' })) {
            try { await store.ensureKnowledgeSchema(consumer.id); }
            catch (error) { console.error(`KNOWLEDGE_SCHEMA_REFRESH_FAILED:${consumer.id}:${(error as Error)?.message || error}`); }
            try { await ensureMemorySchema(scoped, consumer.id); }
            catch (error) { console.error(`MEMORY_SCHEMA_REFRESH_FAILED:${consumer.id}:${(error as Error)?.message || error}`); }
        }
        return app;
    } finally {
        for (const key of envKeys) {
            if (saved[key] === undefined) delete process.env[key];
            else process.env[key] = saved[key];
        }
    }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
    const app = await createPlatformControlPlane();
    const port = Number(process.env.ESO_PORT || 8787);
    const host = process.env.ESO_HOST || '127.0.0.1';
    await app.listen({ port, host });
    const address = app.getHttpServer().address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    console.log(`LISTEN:${actualPort}`);
    const shutdown = async () => {
        await app.close();
        process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
}
