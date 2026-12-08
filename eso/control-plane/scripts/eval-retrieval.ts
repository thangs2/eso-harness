import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Pool } from 'pg';

import { PgPlatformStore } from '../src/platform/registry/store.js';
import { PgSqlRunner } from '../src/common/infrastructure/persistence/pg-sql-runner.js';
import { KnowledgeRetrievalService } from '../src/modules/knowledge/knowledge-retrieval.service.js';
import { KnowledgeEvalService } from '../src/modules/knowledge/knowledge-eval.service.js';
import { LocalEmbeddingService } from '../src/modules/knowledge/local-embedding.service.js';

const connectionString = process.env.ESO_DB_URL || process.env.ESO_TEST_DB_URL;
if (!connectionString) {
    console.error('ESO_DB_URL or ESO_TEST_DB_URL is required');
    process.exit(2);
}

const args = new Map<string, string>();
for (let index = 2; index < process.argv.length; index += 2) {
    args.set(process.argv[index].replace(/^--/, ''), process.argv[index + 1]);
}
const consumer = args.get('consumer') || 'testeso';
const fixturePath = resolve(args.get('fixture') || 'test/fixtures/retrieval.eval.json');
const k = Number(args.get('k') || 5);
const pool = new Pool({ connectionString });
const runner = new PgSqlRunner(pool);
const store = new PgPlatformStore(runner);
const embeddings = new LocalEmbeddingService(store);
const retrieval = new KnowledgeRetrievalService(store, embeddings);
const evalService = new KnowledgeEvalService(retrieval);
const cases = JSON.parse(readFileSync(fixturePath, 'utf8'));
const result = await evalService.evaluate(consumer, cases, k);
console.log(JSON.stringify(result, null, 2));
await runner.close();
