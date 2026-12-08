import type { ConsumerEvent } from '../../registry/types.js';
export interface EventReadStore {
    getConsumer(id: string): Promise<any>;
    listEvents(consumerId: string, limit?: number): Promise<ConsumerEvent[]>;
}
