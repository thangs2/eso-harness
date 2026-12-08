import { Injectable, type NestMiddleware } from '@nestjs/common';

import { corsHeaders } from '../errors/cors.js';

/** L2.2 CORS + the raw-URL traversal guard from server.ts, applied before routing. */
@Injectable()
export class CorsAndTraversalMiddleware implements NestMiddleware {
    use(request: any, response: any, next: () => void): void {
        const rawUrl = String(request.raw?.url ?? request.url ?? '');
        if (rawUrl.startsWith('/api/v1/c/') && /(%2e|%2f|\.\.)/i.test(rawUrl)) {
            const body = { code: 'INVALID_CONSUMER_ID', message: 'Invalid consumer id' };
            if (typeof response.code === 'function' && typeof response.send === 'function') response.code(400).send(body);
            else {
                response.statusCode = 400;
                response.setHeader('content-type', 'application/json; charset=utf-8');
                response.end(JSON.stringify(body));
            }
            return;
        }

        const headers = corsHeaders(request.headers?.origin);
        for (const [key, value] of Object.entries(headers)) {
            if (typeof response.header === 'function') response.header(key, value);
            else response.setHeader(key, value);
        }

        if (request.method === 'OPTIONS') {
            if (typeof response.code === 'function' && typeof response.send === 'function') response.code(204).send();
            else {
                response.statusCode = 204;
                response.end();
            }
            return;
        }
        next();
    }
}
