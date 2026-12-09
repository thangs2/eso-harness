import assert from 'node:assert/strict';
import test from 'node:test';
import {
    canPurge,
    filterConsumers,
    lifecycleActions,
    purgeConfirmed,
} from '../apps/control-plane/src/app/features/consumers/consumer-lifecycle.ts';

const items = [
    { id: 'a', status: 'ready' },
    { id: 'b', status: 'retired' },
    { id: 'c', status: 'deleted' },
    { id: 'd', status: 'purged' },
];

test('lifecycle actions follow F-04 state machine', () => {
    assert.deepEqual(lifecycleActions('ready'), ['retire', 'remove']);
    assert.deepEqual(lifecycleActions('retired'), ['reactivate', 'remove']);
    assert.deepEqual(lifecycleActions('deleted'), ['restore']);
    assert.deepEqual(lifecycleActions('purged'), []);
    assert.equal(canPurge('retired'), true);
    assert.equal(canPurge('deleted'), true);
    assert.equal(canPurge('ready'), false);
});

test('purge requires the exact id', () => {
    assert.equal(purgeConfirmed('abc', 'abc'), true);
    assert.equal(purgeConfirmed('abc', 'ab'), false);
    assert.equal(purgeConfirmed('abc', ''), false);
});

test('status filter keeps deleted visible only when selected', () => {
    assert.equal(filterConsumers(items, 'all').length, 4);
    assert.deepEqual(filterConsumers(items, 'ready').map((x) => x.id), ['a']);
    assert.deepEqual(filterConsumers(items, 'retired').map((x) => x.id), ['b']);
    assert.deepEqual(filterConsumers(items, 'deleted').map((x) => x.id), ['c']);
});
