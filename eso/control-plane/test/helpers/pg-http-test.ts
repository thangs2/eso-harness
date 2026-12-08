import { createTestRunner, testConsumerId } from './pg-test-db.js';
import { PgPlatformStore } from '../../src/platform/registry/store.js';
import { PgScopedDb } from '../../src/common/db/isolation.js';
import { RegistryService } from '../../src/platform/registry/index.js';
import { createPlatformControlPlane } from '../../src/main.js';
import { ensureMemorySchema } from '../../src/modules/store/postgres.store.js';

export function hasTestDb(): boolean { return Boolean(process.env.ESO_TEST_DB_URL); }

export async function openPgHttpApp(options: { auth?: { user: string; password: string; token: string } } = {}) {
    const auth = options.auth ?? { user: 'operator', password: 'secret', token: 'token' };
    const runner = createTestRunner();
    const store = new PgPlatformStore(runner);
    const scoped = new PgScopedDb(runner);
    const created: string[] = [];
    await store.ensurePlatformSchema();
    let app: any;
    try {
        app = await createPlatformControlPlane({ auth });
        await app.listen({ port: 0, host: '127.0.0.1' });
    } catch (error) {
        await runner.close().catch(() => undefined);
        throw error;
    }
    const port = (app.getHttpServer().address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const basicAuth = `Basic ${Buffer.from(`${auth.user}:${auth.password}`).toString('base64')}`;

    const cleanupConsumer = async (id: string): Promise<void> => {
        await store.dropSchema(id).catch(() => undefined);
        await runner.unsafe('DELETE FROM platform.consumer_event WHERE consumer_id = $1', [id]).catch(() => undefined);
        await runner.unsafe('DELETE FROM platform.consumer WHERE id = $1', [id]).catch(() => undefined);
    };

    const closeApp = async (): Promise<void> => {
        await app.close().catch(() => undefined);
        await runner.close().catch(() => undefined);
    };

    return {
        app, baseUrl, pool: runner, runner, store, scoped, basicAuth, closeApp,
        async ensureConsumer(input: { id?: string; prefix?: string; name?: string; root: string; sdlcRoot?: string | null }) {
            const id = input.id ?? testConsumerId(input.prefix ?? 'http');
            await cleanupConsumer(id);
            const record = await new RegistryService(store).createConsumer({ id, name: input.name ?? id, root: input.root, sdlcRoot: input.sdlcRoot ?? null, actor: { kind: 'operator', label: 'http-test@eso' } });
            await store.ensureKnowledgeSchema(id);
            await ensureMemorySchema(scoped, id);
            created.push(id);
            return record;
        },
        cleanupConsumer,
        call(path: string, init: RequestInit = {}) {
            return fetch(`${baseUrl}${path}`, { ...init, headers: { authorization: basicAuth, 'content-type': 'application/json', ...(init.headers || {}) } });
        },
        async close() {
            for (const id of created.splice(0)) await cleanupConsumer(id).catch(() => undefined);
            await closeApp();
        },
    };
}
