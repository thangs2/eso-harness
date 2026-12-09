import assert from 'node:assert/strict';
import test from 'node:test';
import { Injector, runInInjectionContext } from '@angular/core';
import { ArchitectureImpactStore } from '../apps/control-plane/src/app/features/consumers/state/architecture-impact.store.ts';
import { GraphImpactService } from '../apps/control-plane/src/app/features/consumers/data/graph-impact.service.ts';

const query = { target: 'src/foo.ts', kind: 'module', direction: 'downstream', depth: 2 };
const result = (status) => ({ status, consumerId: 'fineso', project: 'fineso', target: 'src/foo.ts', direction: 'downstream', depth: 2, coverage: 0.95, nodes: [], edges: [], capped: false, totalFound: 0 });

function makeStore(gateway) {
    const injector = Injector.create({ providers: [{ provide: GraphImpactService, useValue: gateway }] });
    return runInInjectionContext(injector, () => new ArchitectureImpactStore());
}

test('ArchitectureImpactStore passes ready / unknown / not-found through unchanged', async () => {
    for (const status of ['ready', 'unknown', 'not-found']) {
        const store = makeStore({ query: async () => result(status) });
        await store.run('fineso', query);
        assert.equal(store.result().status, status);
        assert.equal(store.loading(), false);
    }
});

test('ArchitectureImpactStore exposes API errors and allows retry', async () => {
    let fail = true;
    const store = makeStore({ query: async () => { if (fail) throw { code: 'GRAPH_NOT_BUILT', detail: 'Graph missing' }; return result('ready'); } });
    await store.run('fineso', query);
    assert.match(store.error(), /GRAPH_NOT_BUILT — Graph missing/);
    fail = false;
    await store.run('fineso', query);
    assert.equal(store.error(), '');
    assert.equal(store.result().status, 'ready');
});

test('ArchitectureImpactStore ignores a stale response from an earlier consumer', async () => {
    const pending = [];
    const store = makeStore({ query: (id) => new Promise((resolve) => pending.push({ id, resolve })) });
    const first = store.run('fineso', query);
    const second = store.run('atrievefin', query);
    pending[1].resolve(result('unknown'));
    await second;
    assert.equal(store.result().status, 'unknown');
    pending[0].resolve(result('ready'));
    await first;
    assert.equal(store.result().status, 'unknown', 'the older response must not overwrite the newer one');
});
