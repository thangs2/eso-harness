import { Module } from '@nestjs/common';

import { PgPlatformStore } from '../../../platform/registry/store.js';
import { MailboxService } from '../mailbox.service.js';
import { AppThreadService } from '../../threads/app-thread.service.js';
import { PlatformMailboxController } from './platform-mailbox.controller.js';

@Module({
    controllers: [PlatformMailboxController],
    providers: [
        { provide: MailboxService, useFactory: (store: PgPlatformStore) => new MailboxService(store), inject: [PgPlatformStore] },
        { provide: AppThreadService, useFactory: (store: PgPlatformStore) => new AppThreadService(store), inject: [PgPlatformStore] },
    ],
})
export class PlatformMailboxModule {}
