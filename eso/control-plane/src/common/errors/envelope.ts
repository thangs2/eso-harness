import { PlatformError, ERROR_MESSAGE, ERROR_STATUS } from '../../platform/registry/errors.js';

/**
 * L2.2 — one error envelope for every endpoint.
 *
 * Contract: sdlc/05.requirements/01.specification/04.srs/04.external-interfaces.md §1 and
 * sdlc/05.requirements/01.specification/02.brd/06.use-cases.md §1.
 * The success body never carries `code`; a failure body is exactly `{code,message,detail?}`.
 */
export const BRD_ERROR_CODES: ReadonlySet<string> = new Set([
    'ROOT_NOT_FOUND',
    'CONSUMER_EXISTS',
    'STALE_VERSION',
    'CONSUMER_NOT_FOUND',
    'DATABASE_UNAVAILABLE',
    'NOT_FOUND',
    'OBSERVATION_INVALID',
    // D-131 passive mailbox: both codes are thrown from real service paths, so AC-16-3 (every
    // ERROR_STATUS code must be a BRD/06 code) requires them here too.
    'MAILBOX_INVALID',
    'MAILBOX_NOT_FOUND',
    // D-131 AppThread: same rule, same reason as the mailbox pair above (AC-16-3).
    'THREAD_INVALID',
    'THREAD_NOT_FOUND',
    // P1 contract: registered in ERROR_STATUS and BRD/06, so the envelope set must know it too.
    'SCHEMA_UNSUPPORTED',
    // P8 pipeline v2: JEV report without confidence ⇒ 422, added to BRD/06 with the contract.
    'JEV_CONFIDENCE_REQUIRED',
    // W-JEV-9b: the three JEV profile rules now answer with their own codes on both client and
    // server (previously the client said PROFILE_JEV_* and the server said PROFILE_INVALID).
    'PROFILE_JEV_NEEDS_CONSENT',
    'PROFILE_JEV_THRESHOLD',
    'PROFILE_JEV_SECRET_REF',
    'EDGES_MOVED_TO_FLOW',
    'FLOW_INVALID',
    'FLOW_NO_DRAFT',
    'WORKER_PLACEMENT_INVALID',
    'WORKER_NOT_FOUND',
    'HOST_TOKEN_NOT_FOUND',
    'HOST_RUNTIME_NOT_FOUND',
    'HOST_RUNTIME_INVALID',
    'WORKER_WRITE_FAILED',
    'WORKER_INVALID',
    'PROFILE_DRIFT',
    'PURGE_CONFIRM_MISMATCH',
    'INVALID_CONSUMER_ID',
    'AUTH_REQUIRED',
    'AUTH_INVALID',
    'AUTH_NOT_CONFIGURED',
    'VALIDATION_FAILED',
    'METHOD_NOT_ALLOWED',
    'INVALID_STATE',
    'MATERIALIZE_FAILED',
    'MATERIAL_FAILED',
    'PROVISION_FAILED',
    'SETUP_INFO_MISSING',
    'SCHEMA_MISMATCH',
    'PROFILE_INVALID',
    'INVALID_TASK',
    'NEEDS_APPROVAL',
    'FORBIDDEN_ACTOR',
    'UNKNOWN_ACTOR',
    'UNKNOWN_CAPABILITY',
    'SCOPE_VIOLATION',
    'NEAR_DUPLICATE',
    'DOC_CONTRACT_VIOLATION',
    'INVALID_EVENT',
    'UNKNOWN_SCHEMA',
    'PAYLOAD_TOO_LARGE',
    'UNSUPPORTED_HOST',
    'MISSING_MANIFEST',
    'VERSION_MISMATCH',
    'CORE_IMPORTS_HOST_SDK',
    'PROBE_BLOCKED',
    'CANONICAL_MISSING',
    'HOST_UNSUPPORTED',
    'PROJECTION_CONFLICT',
    'SYNC_FAILED',
]);

export interface ErrorBody {
    code: string;
    message: string;
    detail?: string;
}

export interface ErrorResponse {
    status: number;
    body: ErrorBody;
}

/**
 * The only place an exception becomes an HTTP body. Unknown exceptions are 500 and carry a
 * non-BRD code on purpose: the caller can log it, while clients still get a stable envelope.
 */
export function toErrorResponse(error: unknown): ErrorResponse {
    if (error instanceof PlatformError) {
        const body: ErrorBody = {
            code: error.code,
            message: error.message,
        };
        if (error.detail) body.detail = error.detail;
        return { status: error.status, body };
    }

    // Fastify sets `statusCode` on its own errors (bodyLimit, content-type parser); platform
    // errors already use `status`. Honouring both keeps 413/415 from collapsing into 500.
    const status = Number((error as any)?.status ?? (error as any)?.statusCode) || 500;
    const code = typeof (error as any)?.code === 'string' ? (error as any).code : 'INTERNAL_ERROR';
    const message =
        code === 'INTERNAL_ERROR'
            ? 'An unexpected internal error occurred'
            : String((error as any)?.message || ERROR_MESSAGE[code] || 'Request failed');
    return { status, body: { code, message } };
}

export function isErrorBody(value: unknown): value is ErrorBody {
    if (!value || typeof value !== 'object') return false;
    const body = value as Record<string, unknown>;
    return typeof body.code === 'string' && typeof body.message === 'string';
}

export function isSuccessBody(value: unknown): boolean {
    return !isErrorBody(value);
}

export function registeredCodes(): string[] {
    return [...BRD_ERROR_CODES].sort();
}

export function statusForCode(code: string): number | null {
    return ERROR_STATUS[code] ?? null;
}
