import { standardErrorCodes } from './constants.js';

/**
 * The backend calls the recovery client makes: the six recovery routes, the
 * configs read, and the passkey link a recovery start makes on the wallet API.
 */
export type RecoveryRoute =
    | 'GET_RECOVERY_CONFIG'
    | 'SUBMIT_ADMIN_BATCH'
    | 'GET_ADMIN_BATCH'
    | 'CREATE_CEREMONY'
    | 'APPROVE_CEREMONY'
    | 'GET_CEREMONY'
    | 'LIST_CEREMONIES'
    | 'ADD_ACCOUNT_PASSKEY';

/** The routes that only read: asking again changes nothing on the backend. */
const READ_ROUTES: ReadonlySet<RecoveryRoute> = new Set([
    'GET_RECOVERY_CONFIG',
    'GET_ADMIN_BATCH',
    'GET_CEREMONY',
    'LIST_CEREMONIES',
]);

/** Every recovery route, the reads and the writes. */
const RECOVERY_ROUTES: ReadonlySet<string> = new Set<RecoveryRoute>([
    'GET_RECOVERY_CONFIG',
    'SUBMIT_ADMIN_BATCH',
    'GET_ADMIN_BATCH',
    'CREATE_CEREMONY',
    'APPROVE_CEREMONY',
    'GET_CEREMONY',
    'LIST_CEREMONIES',
    'ADD_ACCOUNT_PASSKEY',
]);

/** Whether a route only reads. */
export function isRecoveryReadRoute(route: RecoveryRoute): boolean {
    return READ_ROUTES.has(route);
}

/** How long a recovery read waits for an answer before it fails as `timeout`, in ms. */
export const RECOVERY_READ_TIMEOUT_MS = 15_000;

/** How long a recovery write waits for an answer before it fails as `timeout`, in ms. */
export const RECOVERY_WRITE_TIMEOUT_MS = 30_000;

/**
 * How long a call on a route waits for an answer before it fails as `timeout`,
 * in ms: the read timeout for a recovery read, the write timeout for any other
 * recovery route, and undefined (no limit) for a route that is not a recovery
 * route. A hung connection then ends the call instead of leaving it open.
 */
export function recoveryTimeoutMs(route: string): number | undefined {
    if (!RECOVERY_ROUTES.has(route)) return undefined;
    return isRecoveryReadRoute(route as RecoveryRoute) ? RECOVERY_READ_TIMEOUT_MS : RECOVERY_WRITE_TIMEOUT_MS;
}

/**
 * Every way a recovery call fails, as `RecoveryBackendError.code`:
 * - the recovery backend's own codes, which it answers in its
 *   `{ statusCode, result: { data: null, error } }` envelope as the code, or
 *   the code, `: ` and a detail (`ceremony_expired`, `quota_exceeded: account`);
 * - the code of a refusal that answers free text, named after the exception
 *   that raised it: the api-key guard's (`api_key_invalid`, `api_key_not_found`,
 *   `origin_not_allowed`, `keyless_origin_refused`, `access_refused`,
 *   `api_key_service_unavailable`, `keyless_origin_unavailable`) and the wallet
 *   API's on the passkey link (`account_not_found`,
 *   `passkey_already_registered`, `invalid_public_key`);
 * - `invalid_request` for a validation refusal that answers a list of
 *   messages instead (a 400, as the wallet API answers a malformed passkey
 *   link), with the messages joined by `; ` as the detail;
 * - `network` (no answer), `timeout` (no answer in time) and `gateway` (a
 *   proxy in front of the backend answered 429, 502, 503 or 504 without the
 *   backend's envelope);
 * - `unknown`: any other answer, a code this SDK does not know, or a body that
 *   is not what the route answers. A 5xx without the backend's envelope on a
 *   read passes soon, like the gateway's; on a write it may have been kept.
 */
export type RecoveryBackendCode =
    // The exception filter's own: validation, Nest's refusals, the database, bugs
    | 'invalid_request'
    | 'bad_request'
    | 'not_found'
    | 'payload_too_large'
    | 'unsupported_media_type'
    | 'request_rejected'
    | 'database_unavailable'
    | 'internal_error'
    // Write guards
    | 'relayer_not_configured'
    | 'api_key_required'
    // Quotas
    | 'quota_busy'
    | 'quota_exceeded'
    // Chains
    | 'chain_unreachable'
    | 'chain_disabled'
    | 'chain_not_supported'
    // Ceremonies
    | 'ceremony_exists'
    | 'salt_used'
    | 'subject_already_owner'
    | 'account_not_enrolled'
    | 'unrecoverable_config'
    | 'invalid_subject'
    | 'ceremony_not_found'
    | 'not_a_guardian'
    | 'ceremony_expired'
    | 'ceremony_not_collecting'
    | 'invalid_proof'
    // Admin batches
    | 'invalid_admin_op'
    | 'cancel_not_solo'
    | 'invalid_owner_bytes'
    | 'expiry_out_of_range'
    | 'admin_batch_rejected'
    | 'batch_exists'
    | 'cancel_already_queued'
    | 'request_not_pending'
    | 'request_not_found'
    | 'batch_not_found'
    // Free-text refusals, by the exception that raised them
    | 'api_key_invalid'
    | 'api_key_not_found'
    | 'origin_not_allowed'
    | 'keyless_origin_refused'
    | 'access_refused'
    | 'api_key_service_unavailable'
    | 'keyless_origin_unavailable'
    | 'account_not_found'
    | 'passkey_already_registered'
    | 'invalid_public_key'
    // No answer from the backend
    | 'network'
    | 'timeout'
    | 'gateway'
    | 'unknown';

/**
 * Where each code comes from. A `Record` over the union, so a code added to
 * one and not the other fails the build.
 */
const CODE_SOURCE: Record<RecoveryBackendCode, 'envelope' | 'exception' | 'transport'> = {
    invalid_request: 'envelope',
    bad_request: 'envelope',
    not_found: 'envelope',
    payload_too_large: 'envelope',
    unsupported_media_type: 'envelope',
    request_rejected: 'envelope',
    database_unavailable: 'envelope',
    internal_error: 'envelope',
    relayer_not_configured: 'envelope',
    api_key_required: 'envelope',
    quota_busy: 'envelope',
    quota_exceeded: 'envelope',
    chain_unreachable: 'envelope',
    chain_disabled: 'envelope',
    chain_not_supported: 'envelope',
    ceremony_exists: 'envelope',
    salt_used: 'envelope',
    subject_already_owner: 'envelope',
    account_not_enrolled: 'envelope',
    unrecoverable_config: 'envelope',
    invalid_subject: 'envelope',
    ceremony_not_found: 'envelope',
    not_a_guardian: 'envelope',
    ceremony_expired: 'envelope',
    ceremony_not_collecting: 'envelope',
    invalid_proof: 'envelope',
    invalid_admin_op: 'envelope',
    cancel_not_solo: 'envelope',
    invalid_owner_bytes: 'envelope',
    expiry_out_of_range: 'envelope',
    admin_batch_rejected: 'envelope',
    batch_exists: 'envelope',
    cancel_already_queued: 'envelope',
    request_not_pending: 'envelope',
    request_not_found: 'envelope',
    batch_not_found: 'envelope',
    api_key_invalid: 'exception',
    api_key_not_found: 'exception',
    origin_not_allowed: 'exception',
    keyless_origin_refused: 'exception',
    access_refused: 'exception',
    api_key_service_unavailable: 'exception',
    keyless_origin_unavailable: 'exception',
    account_not_found: 'exception',
    passkey_already_registered: 'exception',
    invalid_public_key: 'exception',
    network: 'transport',
    timeout: 'transport',
    gateway: 'transport',
    unknown: 'transport',
};

/**
 * The refusals that answer free text instead of a code: the api-key guard's,
 * and the wallet API's on the passkey link. Each text starts with the name of
 * the exception that raised it, which names the code here.
 */
const EXCEPTION_CODES: Readonly<Record<string, RecoveryBackendCode>> = {
    ApiKeyInvalidException: 'api_key_invalid',
    ApiKeyNotFoundException: 'api_key_not_found',
    DomainUnallowedException: 'origin_not_allowed',
    KeylessOriginUnauthorizedException: 'keyless_origin_refused',
    ApiKeyServiceUnavailableException: 'api_key_service_unavailable',
    KeylessOriginUnavailableException: 'keyless_origin_unavailable',
    MultipleAuthorizationUnauthorizedException: 'access_refused',
    MultipleAuthorizationManyGuardsUsedException: 'access_refused',
    ApiKeyUnauthorizedException: 'access_refused',
    AccountNotFoundException: 'account_not_found',
    PasskeyAlreadyRegisteredException: 'passkey_already_registered',
    InvalidPublicKeyException: 'invalid_public_key',
};

/** Whether a string is one of the codes `RecoveryBackendError.code` takes. */
export function isRecoveryBackendCode(value: unknown): value is RecoveryBackendCode {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CODE_SOURCE, value);
}

/**
 * Whether trying again can help, and when:
 * - `no`: the same request gets the same answer.
 * - `later`: a limit or a switch the caller cannot change resets with time,
 *   such as a daily quota; hours, not seconds.
 * - `soon`: a passing condition; the same request may pass after `afterMs`.
 * - `after-fix`: the request itself must change first (another key, a new
 *   signature, fewer networks).
 */
export type RecoveryRetry =
    | { kind: 'no' }
    | { kind: 'later' }
    | { kind: 'soon'; afterMs: number }
    | { kind: 'after-fix' };

/** The fields a `RecoveryBackendError` is built from. */
export interface RecoveryBackendErrorInit {
    code: RecoveryBackendCode;
    status: number | null;
    detail: string | null;
    route: RecoveryRoute;
    retry: RecoveryRetry;
    stored: boolean | null;
    cause?: unknown;
    /** The message; one built from the code, route and status when omitted */
    message?: string;
}

/**
 * A recovery backend call that failed, read into what a screen needs without
 * parsing strings: what happened (`code`, `detail`), whether and when trying
 * again can help (`retry`), and whether the backend kept the caller's work
 * despite the error (`stored`).
 *
 * Every recovery backend call rejects with this error and nothing else: a
 * refusal in the backend's envelope, a proxy's own answer, no answer at all,
 * or a body that is not what the route answers. The error the HTTP client
 * threw is kept as `cause` and never printed: it can hold the request's
 * headers and the raw body.
 *
 * Across the JSON-RPC boundary it keeps a numeric code (see
 * `recoveryBackendRpcCode`) and carries `{ code, status, detail, retry, stored }`
 * as its `data`.
 */
export class RecoveryBackendError extends Error {
    /** What happened, from a closed set; `unknown` when the answer named nothing this SDK knows */
    readonly code: RecoveryBackendCode;
    /** The HTTP status; null when no answer arrived or its status is not known */
    readonly status: number | null;
    /** The text after the code (`quota_exceeded: account` carries `account`); null when there is none */
    readonly detail: string | null;
    /** The call that failed */
    readonly route: RecoveryRoute;
    /** Whether and when the same request can pass */
    readonly retry: RecoveryRetry;
    /**
     * true: the backend kept the caller's work despite the error (an approval
     * recorded and held by a daily quota, say). false: it kept nothing, or the
     * call only reads. null: it cannot be told, as when no answer arrived to a
     * write or the backend raises this code both before and after it stores.
     */
    readonly stored: boolean | null;

    constructor(init: RecoveryBackendErrorInit) {
        super(
            init.message ?? recoveryBackendMessage(init),
            init.cause === undefined ? undefined : { cause: init.cause }
        );
        this.name = 'RecoveryBackendError';
        this.code = init.code;
        this.status = init.status;
        this.detail = init.detail;
        this.route = init.route;
        this.retry = init.retry;
        this.stored = init.stored;
    }

    /** What the error carries across the JSON-RPC boundary as its `data`. */
    toRpcData(): RecoveryBackendErrorData {
        return { code: this.code, status: this.status, detail: this.detail, retry: this.retry, stored: this.stored };
    }
}

/** The `data` of a `RecoveryBackendError` that crossed the JSON-RPC boundary. */
export interface RecoveryBackendErrorData {
    code: RecoveryBackendCode;
    status: number | null;
    detail: string | null;
    retry: RecoveryRetry;
    stored: boolean | null;
}

function recoveryBackendMessage({ code, status, detail, route }: RecoveryBackendErrorInit): string {
    const answer = status === null ? '' : ` (HTTP ${status})`;
    switch (code) {
        case 'network':
            return `The recovery backend could not be reached for ${route}`;
        case 'timeout':
            return `The recovery backend did not answer ${route} in time`;
        case 'gateway':
            return `A proxy in front of the recovery backend refused ${route}${answer}`;
        case 'unknown':
            return `The recovery backend answered ${route} with an error this SDK does not know${answer}`;
        default:
            return `The recovery backend refused ${route}: ${code}${detail === null ? '' : `: ${detail}`}${answer}`;
    }
}

// ============================================================================
// Reading what the HTTP client threw
// ============================================================================

/** How long to wait before the first retry of a code that passes soon, in ms. */
const SOON_MS = {
    quota_busy: 1_000,
    database_unavailable: 1_000,
    chain_unreachable: 2_000,
    api_key_service_unavailable: 2_000,
    keyless_origin_unavailable: 2_000,
    network: 1_000,
    timeout: 2_000,
    gateway: 2_000,
    internal_error: 2_000,
    unknown: 2_000,
} as const;

/**
 * The retry budget: the most one recovery call waits in all across its
 * retries, in ms, and so the longest wait a server may ask for
 * (`Retry-After`) that it waits out. A longer one ends the call at once,
 * marked to try later; a retry whose wait would take the call past the
 * budget is not sent.
 */
export const RECOVERY_RETRY_BUDGET_MS = 15_000;

/** The first wait after a proxy's 429 that names none, in ms. */
const RATE_LIMIT_MS = 5_000;

type HttpAnswer = { status: number; data: unknown; headers: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The answer an axios error carries, when one arrived. */
function answerOf(raw: unknown): HttpAnswer | undefined {
    if (!isRecord(raw) || raw.isAxiosError !== true || !isRecord(raw.response)) return undefined;
    const { status, data, headers } = raw.response;
    return typeof status === 'number' ? { status, data, headers } : undefined;
}

/** The `error` of the backend's envelope, when the body is one. */
function envelopeError(body: unknown): string | undefined {
    const result = isRecord(body) ? body.result : undefined;
    return isRecord(result) && typeof result.error === 'string' ? result.error : undefined;
}

/** Whether a value is a non-empty list of strings. */
function isMessageList(value: unknown): value is string[] {
    return Array.isArray(value) && value.length > 0 && value.every((message) => typeof message === 'string');
}

/**
 * The messages of a validation refusal: a 400 whose envelope `error` is a list
 * of messages, one per field that failed, as the wallet service answers a
 * malformed request. Undefined for any other answer.
 */
function validationMessages(status: number, error: unknown): string[] | undefined {
    return status === 400 && isMessageList(error) ? error : undefined;
}

/** A validation refusal as `invalid_request`, its messages joined as the detail. */
function invalidRequest(route: RecoveryRoute, messages: string[], raw: unknown): RecoveryBackendError {
    return recoveryBackendError(route, 'invalid_request', 400, messages.join('; '), raw);
}

/** A `Retry-After` in seconds, as ms; undefined when absent, a date, or not a number. */
function retryAfterMs(headers: unknown): number | undefined {
    if (!isRecord(headers)) return undefined;
    const value =
        typeof headers.get === 'function' ? (headers.get as (name: string) => unknown)('retry-after') : undefined;
    const raw = value ?? headers['retry-after'];
    const seconds =
        typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : NaN;
    return Number.isFinite(seconds) ? seconds * 1_000 : undefined;
}

/**
 * Reads an error string the backend answered: a known code and its detail,
 * an exception's free text named by its exception, or nothing known.
 */
function readAnswer(text: string, status: number): { code: RecoveryBackendCode; detail: string | null } {
    const coded = /^([a-z][a-z0-9_]*)(?:: ([\s\S]*))?$/.exec(text);
    if (coded && isRecoveryBackendCode(coded[1]) && CODE_SOURCE[coded[1]] === 'envelope') {
        return { code: coded[1], detail: coded[2] === undefined ? null : coded[2] };
    }
    const exception = /^([A-Za-z]+Exception):/.exec(text)?.[1];
    if (exception && Object.prototype.hasOwnProperty.call(EXCEPTION_CODES, exception)) {
        return { code: EXCEPTION_CODES[exception], detail: null };
    }
    return { code: status === 401 || status === 403 ? 'access_refused' : 'unknown', detail: null };
}

/**
 * Whether trying again can help, for a code on a route. A switched-off network
 * passes later for an approval; a batch that names it must drop it. The
 * backend's `internal_error` passes soon on a read, which changes nothing, and
 * never on a write, which may have been kept.
 */
export function recoveryRetryFor(route: RecoveryRoute, code: RecoveryBackendCode): RecoveryRetry {
    switch (code) {
        case 'quota_busy':
        case 'database_unavailable':
        case 'chain_unreachable':
        case 'api_key_service_unavailable':
        case 'keyless_origin_unavailable':
        case 'network':
        case 'timeout':
        case 'gateway':
            return { kind: 'soon', afterMs: SOON_MS[code] };
        case 'quota_exceeded':
        case 'relayer_not_configured':
            return { kind: 'later' };
        case 'chain_disabled':
            return route === 'SUBMIT_ADMIN_BATCH' ? { kind: 'after-fix' } : { kind: 'later' };
        case 'invalid_request':
        case 'bad_request':
        case 'payload_too_large':
        case 'unsupported_media_type':
        case 'invalid_subject':
        case 'invalid_admin_op':
        case 'cancel_not_solo':
        case 'invalid_owner_bytes':
        case 'expiry_out_of_range':
        case 'chain_not_supported':
        case 'admin_batch_rejected':
        case 'salt_used':
        case 'request_not_pending':
        case 'api_key_required':
        case 'api_key_invalid':
        case 'api_key_not_found':
        case 'origin_not_allowed':
        case 'keyless_origin_refused':
            return { kind: 'after-fix' };
        case 'internal_error':
            // A read changes nothing, so a caller that reads on its own schedule tries again.
            return isRecoveryReadRoute(route) ? { kind: 'soon', afterMs: SOON_MS.internal_error } : { kind: 'no' };
        case 'not_found':
        case 'request_rejected':
        case 'access_refused':
        case 'ceremony_exists':
        case 'subject_already_owner':
        case 'account_not_enrolled':
        case 'unrecoverable_config':
        case 'ceremony_not_found':
        case 'not_a_guardian':
        case 'ceremony_expired':
        case 'ceremony_not_collecting':
        case 'invalid_proof':
        case 'batch_exists':
        case 'cancel_already_queued':
        case 'request_not_found':
        case 'batch_not_found':
        case 'account_not_found':
        case 'passkey_already_registered':
        case 'invalid_public_key':
        case 'unknown':
            return { kind: 'no' };
        default: {
            const unhandled: never = code;
            return unhandled;
        }
    }
}

/**
 * Whether the backend kept the caller's work, for a code on a route, as its
 * source shows:
 * - A read stores nothing.
 * - With no answer, or an answer the backend gives at any step
 *   (`database_unavailable`, `internal_error`, an unknown one), a write may or
 *   may not have landed: null.
 * - An approval is stored before the step that queues the request, so the
 *   codes only that step raises (`quota_exceeded`, `quota_busy`,
 *   `account_not_enrolled`) answer an approval that is kept. `chain_unreachable`
 *   and `api_key_required` are raised on both sides of the store: null.
 * - `ceremony_exists` answers a ceremony with this very account, subject and
 *   salt, the tuple its id hashes: it is stored.
 * - `batch_exists` answers a batch with this account and salt, whose ops the
 *   backend does not compare: null.
 * - Every other refusal of a write comes before anything is stored.
 */
export function recoveryStoredFor(route: RecoveryRoute, code: RecoveryBackendCode): boolean | null {
    if (isRecoveryReadRoute(route)) return false;
    switch (code) {
        case 'network':
        case 'timeout':
        case 'gateway':
        case 'database_unavailable':
        case 'internal_error':
        case 'unknown':
            return null;
        default:
            break;
    }
    switch (route) {
        case 'APPROVE_CEREMONY':
            if (code === 'quota_exceeded' || code === 'quota_busy' || code === 'account_not_enrolled') return true;
            if (code === 'chain_unreachable' || code === 'api_key_required') return null;
            return false;
        case 'CREATE_CEREMONY':
            return code === 'ceremony_exists';
        case 'SUBMIT_ADMIN_BATCH':
            return code === 'batch_exists' ? null : false;
        default:
            return false;
    }
}

/** A `RecoveryBackendError` for `code` on `route`, its retry and stored read from the tables above. */
export function recoveryBackendError(
    route: RecoveryRoute,
    code: RecoveryBackendCode,
    status: number | null,
    detail: string | null,
    cause?: unknown,
    afterMs?: number
): RecoveryBackendError {
    const retry = recoveryRetryFor(route, code);
    return new RecoveryBackendError({
        code,
        status,
        detail,
        route,
        retry: retry.kind === 'soon' && afterMs !== undefined ? { kind: 'soon', afterMs } : retry,
        stored: recoveryStoredFor(route, code),
        cause,
    });
}

/**
 * An answer without the backend's envelope that passes with time: a proxy's
 * 429, 502, 503 or 504, or any other 5xx on a read. It passes soon, after the
 * wait the answer names or `fallbackMs`; a named wait past
 * `RECOVERY_RETRY_BUDGET_MS` passes later instead, so no retry is sent sooner
 * than the server asked.
 */
function waitedOut(
    route: RecoveryRoute,
    code: 'gateway' | 'unknown',
    status: number,
    after: number | undefined,
    fallbackMs: number,
    raw: unknown
): RecoveryBackendError {
    const later = after !== undefined && after > RECOVERY_RETRY_BUDGET_MS;
    return new RecoveryBackendError({
        code,
        status,
        detail: null,
        route,
        retry: later ? { kind: 'later' } : { kind: 'soon', afterMs: after ?? fallbackMs },
        stored: recoveryStoredFor(route, code),
        cause: raw,
    });
}

/**
 * Reads whatever a recovery backend call threw into a `RecoveryBackendError`.
 * Never throws: a value it cannot read is `unknown`.
 *
 * What `restCall` throws is read as it arrives: an axios error with the answer
 * (the backend's envelope, or a proxy's own body), an axios error without one
 * (no network, a timeout), or the `Error` it builds from an envelope, the
 * backend's code as its message and the HTTP status on it.
 * @internal
 */
export function toRecoveryBackendError(raw: unknown, route: RecoveryRoute): RecoveryBackendError {
    if (raw instanceof RecoveryBackendError) return raw;

    const answer = answerOf(raw);
    if (answer) {
        const text = envelopeError(answer.data);
        if (text !== undefined) {
            const { code, detail } = readAnswer(text, answer.status);
            return recoveryBackendError(route, code, answer.status, detail, raw);
        }
        const result = isRecord(answer.data) ? answer.data.result : undefined;
        const messages = validationMessages(answer.status, isRecord(result) ? result.error : undefined);
        if (messages) return invalidRequest(route, messages, raw);
        const gateway =
            answer.status === 429 || answer.status === 502 || answer.status === 503 || answer.status === 504;
        if (gateway || (answer.status >= 500 && isRecoveryReadRoute(route))) {
            return waitedOut(
                route,
                gateway ? 'gateway' : 'unknown',
                answer.status,
                retryAfterMs(answer.headers),
                answer.status === 429 ? RATE_LIMIT_MS : SOON_MS.gateway,
                raw
            );
        }
        return recoveryBackendError(route, 'unknown', answer.status, null, raw);
    }

    if (isRecord(raw) && raw.isAxiosError === true) {
        if (raw.code === 'ECONNABORTED' || raw.code === 'ETIMEDOUT') {
            return recoveryBackendError(route, 'timeout', null, null, raw);
        }
        if (raw.code === 'ERR_CANCELED') return recoveryBackendError(route, 'unknown', null, null, raw);
        return recoveryBackendError(route, 'network', null, null, raw);
    }

    const status = isRecord(raw) || raw instanceof Error ? (raw as { status?: unknown }).status : undefined;
    if (raw instanceof Error && typeof status === 'number' && Number.isInteger(status)) {
        const messages = validationMessages(status, (raw as { messages?: unknown }).messages);
        if (messages) return invalidRequest(route, messages, raw);
        const { code, detail } = readAnswer(raw.message, status);
        return recoveryBackendError(route, code, status, detail, raw);
    }

    return recoveryBackendError(route, 'unknown', null, null, raw);
}

// ============================================================================
// Across the JSON-RPC boundary
// ============================================================================

const NOT_FOUND_CODES: ReadonlySet<RecoveryBackendCode> = new Set([
    'ceremony_not_found',
    'request_not_found',
    'batch_not_found',
    'not_found',
    'account_not_found',
]);

/**
 * The numeric JSON-RPC code a `RecoveryBackendError` carries across the
 * provider boundary, from the EIP-1474 codes core already uses:
 * - -32005 (limit exceeded) when it passes later, as a daily quota does;
 * - -32002 (resource unavailable) when it passes soon;
 * - -32001 (resource not found) for a request, batch or account the backend
 *   does not hold;
 * - -32000 (invalid input) when the request must change first;
 * - -32603 (internal) for anything else.
 */
export function recoveryBackendRpcCode(error: Pick<RecoveryBackendError, 'code' | 'retry'>): number {
    if (error.retry.kind === 'later') return standardErrorCodes.rpc.limitExceeded;
    if (error.retry.kind === 'soon') return standardErrorCodes.rpc.resourceUnavailable;
    if (NOT_FOUND_CODES.has(error.code)) return standardErrorCodes.rpc.resourceNotFound;
    if (error.retry.kind === 'after-fix') return standardErrorCodes.rpc.invalidInput;
    return standardErrorCodes.rpc.internal;
}

/** Whether a value is a `RecoveryBackendError`, from this copy of core or another. */
export function isRecoveryBackendError(value: unknown): value is RecoveryBackendError {
    if (value instanceof RecoveryBackendError) return true;
    return (
        isRecord(value) &&
        value.name === 'RecoveryBackendError' &&
        isRecoveryBackendCode(value.code) &&
        isRecoveryRetry(value.retry)
    );
}

/**
 * Whether a recovery call that failed gets the same answer however often it
 * is sent, so a caller that reads on its own schedule (a screen polling a
 * request) stops for good: the backend answered, and its rule is that the same
 * request gets the same answer (`no`) or must change first (`after-fix`).
 * Anything else is worth another try later: an error that passes `soon` (after
 * `decideRecoveryRetry`'s wait) or `later`, one that got no answer at all, and
 * one that is no recovery backend error. Reads a `RecoveryBackendError`, or its
 * `data` once it crossed the provider.
 */
export function isFinalRecoveryError(error: unknown): boolean {
    const fields = isRecoveryBackendError(error)
        ? error
        : isRecord(error) && isRecord(error.data) && isRecoveryRetry(error.data.retry)
          ? error.data
          : undefined;
    if (!fields || !isRecoveryRetry(fields.retry)) return false;
    return typeof fields.status === 'number' && (fields.retry.kind === 'no' || fields.retry.kind === 'after-fix');
}

/** Whether a value is a `RecoveryRetry`. */
export function isRecoveryRetry(value: unknown): value is RecoveryRetry {
    if (!isRecord(value)) return false;
    switch (value.kind) {
        case 'no':
        case 'later':
        case 'after-fix':
            return true;
        case 'soon':
            return typeof value.afterMs === 'number' && Number.isFinite(value.afterMs) && value.afterMs >= 0;
        default:
            return false;
    }
}
