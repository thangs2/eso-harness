import type { Routes } from '@angular/router';
import { authGuard } from './core/auth/auth.guard.js';

export const APP_ROUTES: Routes = [
    {
        path: '',
        redirectTo: 'consumers',
        pathMatch: 'full',
    },
    {
        path: 'login',
        loadChildren: () => import('./features/login/login.routes.js').then((m) => m.LOGIN_ROUTES),
    },
    {
        path: 'plugins',
        loadChildren: () => import('./features/plugins/plugins.routes.js').then((m) => m.PLUGINS_ROUTES),
    },
    {
        path: 'hosts',
        loadChildren: () => import('./features/hosts/hosts.routes.js').then((m) => m.HOSTS_ROUTES),
    },
    {
        path: 'consumers',
        loadChildren: () => import('./features/consumers/consumers.routes.js').then((m) => m.CONSUMERS_ROUTES),
    },
    {
        path: 'observatory',
        loadChildren: () => import('./features/observatory/observatory.routes.js').then((m) => m.OBSERVATORY_ROUTES),
    },
    {
        path: 'observatory-v2',
        redirectTo: 'observatory',
        pathMatch: 'full',
    },
    {
        path: 'observatory-v2/requests/:requestId',
        redirectTo: 'observatory/requests/:requestId',
    },
    {
        // legacy bookmarks: /office was the Three.js office page, now the Observatory owns the 2.5D view.
        path: 'office',
        redirectTo: 'observatory',
        pathMatch: 'full',
    },
    {
        path: 'event-graph',
        loadChildren: () => import('./features/observatory/event-graph.routes.js').then((m) => m.EVENT_GRAPH_ROUTES),
    },
    {
        path: 'requests',
        redirectTo: 'observatory',
        pathMatch: 'full',
    },
    {
        // legacy URL kept as a redirect: the detail belongs to Observatory.
        path: 'requests/:requestId',
        redirectTo: 'observatory/requests/:requestId',
    },
    {
        path: 'observatory/events',
        redirectTo: 'observatory',
        pathMatch: 'full',
    },
    {
        path: 'observatory/requests',
        redirectTo: 'observatory',
        pathMatch: 'full',
    },
    {
        path: 'work-overview',
        redirectTo: 'observatory',
        pathMatch: 'full',
    },
    {
        path: 'onboarding',
        loadChildren: () => import('./features/onboarding/onboarding.routes.js').then((m) => m.ONBOARDING_ROUTES),
    },
    {
        path: 'setup',
        loadChildren: () => import('./features/setup/setup.routes.js').then((m) => m.SETUP_ROUTES),
    },
    {
        path: '**',
        redirectTo: 'consumers',
    },
];
