import assert from 'node:assert/strict';
import test from 'node:test';
import { Injector, runInInjectionContext } from '@angular/core';
import { LearningProposalsStore } from '../apps/control-plane/src/app/features/consumers/state/learning-proposals.store.ts';
import { LearningProposalsService } from '../apps/control-plane/src/app/features/consumers/data/learning-proposals.service.ts';

const PROPOSALS = [
    { proposal_id: 'p1', status: 'proposed' },
    { proposal_id: 'p2', status: 'approved' },
    { proposal_id: 'p3', status: 'applied' },
    { proposal_id: 'p4', status: 'rejected' },
];
function makeStore(gateway) {
    const injector = Injector.create({ providers: [{ provide: LearningProposalsService, useValue: gateway }] });
    return runInInjectionContext(injector, () => new LearningProposalsStore());
}

test('LearningProposalsStore loads proposals, counts statuses and filters', async () => {
    const store = makeStore({ list: async () => ({ consumerId: 'fineso', proposals: PROPOSALS }) });
    await store.load('fineso');
    assert.equal(store.proposals().length, 4);
    assert.equal(store.counts().proposed, 1);
    assert.equal(store.counts().reverted, 0);
    store.statusFilter.set('approved');
    assert.deepEqual(store.visible().map((p) => p.proposal_id), ['p2']);
});

test('LearningProposalsStore keeps the old consumer out of a stale response', async () => {
    const pending = [];
    const store = makeStore({ list: (id) => new Promise((resolve) => pending.push({ id, resolve })) });
    const first = store.load('fineso');
    const second = store.load('atrievefin');
    pending[1].resolve({ consumerId: 'atrievefin', proposals: [{ proposal_id: 'new', status: 'proposed' }] });
    await second;
    pending[0].resolve({ consumerId: 'fineso', proposals: [{ proposal_id: 'old', status: 'applied' }] });
    await first;
    assert.deepEqual(store.proposals().map((p) => p.proposal_id), ['new']);
});

test('LearningProposalsStore sets busy id and exposes action errors', async () => {
    const store = makeStore({
        list: async () => ({ consumerId: 'fineso', proposals: PROPOSALS }),
        act: async () => { throw { code: 'INVALID_STATE', detail: 'proposal is applied, not approved' }; },
    });
    await store.load('fineso');
    const ok = await store.act('fineso', PROPOSALS[1], 'apply');
    assert.equal(ok, false);
    assert.match(store.error(), /INVALID_STATE — proposal is applied/);
    assert.equal(store.busyProposalId(), null);
});
