import type { ConsumerSummary } from '../../../../../../libs/api-client/types.js';

export type LifecycleAction = 'retire' | 'reactivate' | 'remove' | 'restore';
export type PurgeAction = 'purge';

export function lifecycleActions(status: string): LifecycleAction[] {
    if (status === 'ready') return ['retire', 'remove'];
    if (status === 'retired') return ['reactivate', 'remove'];
    if (status === 'deleted') return ['restore'];
    return [];
}

export function canPurge(status: string): boolean {
    return status === 'retired' || status === 'deleted';
}

export function purgeConfirmed(id: string, confirmId: string): boolean {
    return Boolean(id) && confirmId === id;
}

export function filterConsumers(items: ConsumerSummary[], filter: 'all' | 'ready' | 'retired' | 'deleted'): ConsumerSummary[] {
    return filter === 'all' ? items : items.filter((item) => item.status === filter);
}
