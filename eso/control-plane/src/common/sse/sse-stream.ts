import { corsHeaders } from '../errors/cors.js';

/**
 * The only place that touches Fastify's hijacked raw response for SSE. Controllers
 * pass the reply/request as opaque values, so no domain/service imports fastify.
 */
export class SseStream {
    private closed = false;

    constructor(private readonly reply: any, private readonly request: any) {}

    open(origin?: string): void {
        this.reply.hijack();
        this.reply.raw.writeHead(200, {
            ...corsHeaders(origin),
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        const close = () => this.close();
        this.request.raw?.on?.('close', close);
        this.request.raw?.on?.('error', close);
    }

    write(event: string, data: unknown): void {
        if (this.closed) return;
        this.reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        try { this.reply.raw.end(); } catch { /* already closed */ }
    }

    get isClosed(): boolean {
        return this.closed;
    }
}
