#!/usr/bin/env node
/**
 * Phase 0A-0.1 Check 2: real onnxruntime-node inference on Bun.
 * The service constructor needs a PlatformStore, but embed() never reads it.
 */
import { LocalEmbeddingService } from '../eso/control-plane/src/modules/knowledge/local-embedding.service.ts';

const service = new LocalEmbeddingService(null);
const rows = await service.embed(['verify embedding']);
const dimensions = Array.isArray(rows[0]) ? rows[0].length : 0;
if (rows.length !== 1 || dimensions !== 1024) {
    throw new Error(`unexpected embedding shape: rows=${rows.length} dims=${dimensions}`);
}
console.log(JSON.stringify({
    check: 2,
    dims: [rows.length, dimensions],
    len: rows[0].length,
    first: rows[0][0],
    segfault: false,
}));
