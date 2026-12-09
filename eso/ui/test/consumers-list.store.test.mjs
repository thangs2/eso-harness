import assert from 'node:assert/strict';
import test from 'node:test';
import { Injector, runInInjectionContext } from '@angular/core';
import { ConsumersListStore } from '../apps/control-plane/src/app/features/consumers/state/consumers-list.store.ts';
import { ConsumerProfileService } from '../apps/control-plane/src/app/core/consumers/consumer-profile.service.ts';
import { ConsumerLifecycleService } from '../apps/control-plane/src/app/core/consumers/consumer-lifecycle.service.ts';

function makeStore() {
    const profiles = { list: async () => ({ items: [{ id: 'a', status: 'ready' }, { id: 'b', status: 'retired' }] }) };
    const lifecycle = { listDeleted: async () => ({ items: [{ id: 'c', status: 'deleted' }] }) };
    const injector = Injector.create({ providers: [
        { provide: ConsumerProfileService, useValue: profiles },
        { provide: ConsumerLifecycleService, useValue: lifecycle },
    ] });
    return runInInjectionContext(injector, () => new ConsumersListStore());
}

test('ConsumersListStore loads the registry and filters without another request', async () => {
    const store = makeStore();
    await store.load();
    assert.equal(store.items().length, 2);
    assert.deepEqual(store.visible().map((x) => x.id), ['a', 'b']);
    await store.selectFilter('ready');
    assert.deepEqual(store.visible().map((x) => x.id), ['a']);
});

test('ConsumersListStore loads deleted separately and keeps it out of the default filter', async () => {
    const store = makeStore();
    await store.load();
    await store.selectFilter('deleted');
    assert.deepEqual(store.visible().map((x) => x.id), ['c']);
    assert.equal(store.items().length, 2, 'deleted rows must not leak into the active list');
});
