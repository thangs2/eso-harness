import {
    ArgumentsHost,
    BadRequestException,
    Catch,
    type ExceptionFilter,
    HttpException,
    NotFoundException,
} from '@nestjs/common';
import { PlatformError } from '../../platform/registry/errors.js';
import { toErrorResponse } from '../errors/envelope.js';
import { corsHeaders } from '../errors/cors.js';

/**
 * L2.2 for the Nest/Fastify platform app. It deliberately imports no fastify type:
 * the adapter host owns the reply and this filter only needs status/send.
 */
@Catch()
export class PlatformExceptionFilter implements ExceptionFilter {
    catch(exception: unknown, host: ArgumentsHost): void {
        const request = host.switchToHttp().getRequest<any>();
        const reply = host.switchToHttp().getResponse<any>();
        const cors = corsHeaders(request?.headers?.origin);
        const send = (status: number, body: unknown) => {
            for (const [key, value] of Object.entries(cors)) reply.header(key, value);
            reply.code(status).header('content-type', 'application/json; charset=utf-8').send(body);
        };

        if (exception instanceof PlatformError) {
            const response = toErrorResponse(exception);
            send(response.status, response.body);
            return;
        }

        if (exception instanceof HttpException) {
            const status = exception.getStatus();
            const response = exception.getResponse();
            if (response && typeof response === 'object') {
                const body = response as Record<string, unknown>;
                if (typeof body.code === 'string') {
                    send(status, response);
                    return;
                }
            }
            if (exception instanceof NotFoundException) {
                send(404, { code: 'CONSUMER_NOT_FOUND', message: 'Consumer not found' });
                return;
            }
            if (exception instanceof BadRequestException) {
                const detail = typeof response === 'string'
                    ? response
                    : Array.isArray((response as any)?.message)
                        ? (response as any).message.join('; ')
                        : String((response as any)?.message ?? '');
                send(400, { code: 'VALIDATION_FAILED', message: 'Request validation failed', ...(detail ? { detail } : {}) });
                return;
            }
            const message = typeof response === 'string' ? response : String((response as any)?.message ?? 'Request failed');
            send(status, { code: 'REQUEST_FAILED', message });
            return;
        }

        const response = toErrorResponse(exception);
        send(response.status, response.body);
    }
}
