/**
 * How every recovery backend call fails: the backend's own answers, a proxy's,
 * and none at all, each read into a RecoveryBackendError, and which of them are
 * sent again. Only the HTTP client is faked: restCall and its envelope handling
 * run as they ship, so each answer here reaches the client the way the network
 * hands it over.
 */
import { AxiosError, AxiosHeaders } from 'axios';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Hex } from 'viem';
import {
    RecoveryBackendError,
    isRecoveryBackendCode,
    isRecoveryBackendError,
    isRecoveryRetry,
    recoveryBackendError,
    toRecoveryBackendError,
    type RecoveryBackendCode,
    type RecoveryRoute,
    RECOVERY_RETRY_BUDGET_MS,
} from '../errors/recoveryBackendError.js';
import { addPasskeyToAccountInBackend } from '../passkey-manager/utils.js';
import {
    approveCeremony,
    computeAdminBatchId,
    computeRequestId,
    createCeremony,
    getAdminBatch,
    getCeremony,
    getRecoveryConfig,
    listCeremonies,
    submitAdminBatch,
    type SubmitAdminBatchRequest,
} from './recovery.js';
import { RECOVERY_MAX_ATTEMPTS, RECOVERY_RETRY_CAP_MS, decideRecoveryRetry } from './recoveryBackend.js';

const request = vi.fn();

vi.mock('../api/axiosController.js', async () => {
    const actual = await vi.importActual<typeof import('../api/axiosController.js')>('../api/axiosController.js');
    return { ...actual, backendInstance: () => ({ request }) };
});

fc.configureGlobal({ seed: 0x7ec, numRuns: 200 });

const KEY = 'k'.repeat(32);
const ACCOUNT = '0x1f4201aED7443a59a3f849E6A07dbF438FFB6C62' as const;
const SUBJECT = `0x${'44'.repeat(64)}` as Hex;
const SALT = `0x${'22'.repeat(32)}` as Hex;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
const RECOVERY_ID = `0x${'ab'.repeat(32)}` as Hex;
const PROOF = `0x${'cd'.repeat(65)}` as Hex;
const EXPIRY = 2_000_000_000;
const BATCH: SubmitAdminBatchRequest = {
    account: ACCOUNT,
    ops: [{ opType: 3, data: `0x${'00'.repeat(32)}` }],
    salt: SALT,
    expiry: EXPIRY,
    ownerBytes: `0x${'00'.repeat(12)}${'11'.repeat(20)}`,
    proof: PROOF,
    chainIds: [84_532, 10],
};
const BATCH_ID = computeAdminBatchId(ACCOUNT, SALT);
const PASSKEY = { credentialId: 'cred-2', publicKey: SUBJECT, displayName: 'alice' };

/** The method and path of each route, as restCall sends them. */
const PATHS: Record<RecoveryRoute, string> = {
    GET_RECOVERY_CONFIG: `GET /recovery/v2/configs/${ACCOUNT}`,
    SUBMIT_ADMIN_BATCH: 'POST /recovery/v2/admin-batches',
    GET_ADMIN_BATCH: `GET /recovery/v2/admin-batches/${BATCH_ID}`,
    CREATE_CEREMONY: 'POST /recovery/v2/ceremonies',
    APPROVE_CEREMONY: `POST /recovery/v2/ceremonies/${REQUEST_ID}/approvals`,
    GET_CEREMONY: `GET /recovery/v2/ceremonies/${REQUEST_ID}`,
    LIST_CEREMONIES: 'GET /recovery/v2/ceremonies',
    ADD_ACCOUNT_PASSKEY: `POST /wallet/v2/accounts/${ACCOUNT}/passkeys`,
};

/** One call of each route, as a screen or Account makes it. */
const CALL: Record<RecoveryRoute, () => Promise<unknown>> = {
    GET_RECOVERY_CONFIG: () => getRecoveryConfig(ACCOUNT, KEY),
    SUBMIT_ADMIN_BATCH: () => submitAdminBatch(BATCH, KEY),
    GET_ADMIN_BATCH: () => getAdminBatch(BATCH_ID, KEY),
    CREATE_CEREMONY: () => createCeremony({ account: ACCOUNT, subject: SUBJECT, salt: SALT }, KEY),
    APPROVE_CEREMONY: () => approveCeremony(REQUEST_ID, { recoveryId: RECOVERY_ID, proof: PROOF }, KEY),
    GET_CEREMONY: () => getCeremony(REQUEST_ID, KEY),
    LIST_CEREMONIES: () => listCeremonies(ACCOUNT, {}, KEY),
    ADD_ACCOUNT_PASSKEY: () => addPasskeyToAccountInBackend(ACCOUNT, PASSKEY, KEY),
};

type Answer = () => Promise<unknown>;

/** What axios does with an answer: a 2xx resolves, anything else rejects with the answer on the error. */
function http(status: number, data: unknown, headers: Record<string, string> = {}): Answer {
    return () => {
        const config = { headers: new AxiosHeaders() };
        if (status >= 200 && status < 300) return Promise.resolve({ status, statusText: '', headers, config, data });
        return Promise.reject(
            new AxiosError(
                `Request failed with status code ${status}`,
                status >= 500 ? AxiosError.ERR_BAD_RESPONSE : AxiosError.ERR_BAD_REQUEST,
                config,
                {},
                { status, statusText: '', headers, config, data }
            )
        );
    };
}

/** The recovery filter's envelope, as `RecoveryExceptionFilter.catch` writes it. */
function refused(status: number, error: string): Answer {
    return http(status, { statusCode: status, result: { data: null, error } });
}

function served(data: unknown, status = 200): Answer {
    return http(status, { statusCode: status, result: { data, error: null } });
}

/** No answer at all: what axios rejects with when the connection fails or times out. */
function silence(code: string = AxiosError.ERR_NETWORK): Answer {
    return () =>
        Promise.reject(
            new AxiosError(code === AxiosError.ECONNABORTED ? 'timeout exceeded' : 'Network Error', code, {
                headers: new AxiosHeaders(),
            })
        );
}

/** Per route, the answers it gives in turn; the last one repeats. Unlisted routes answer 404 not_found. */
let backend: Partial<Record<RecoveryRoute, Answer[]>>;
let sent: Array<{ route: string; data: unknown }>;

function serve(route: RecoveryRoute, ...answers: Answer[]) {
    backend[route] = answers;
}

function calls(route: RecoveryRoute) {
    return sent.filter((call) => call.route === PATHS[route]);
}

beforeEach(() => {
    backend = {};
    sent = [];
    request.mockReset();
    request.mockImplementation((config: { method: string; url: string; data?: unknown }) => {
        const key = `${config.method} ${config.url}`;
        sent.push({ route: key, data: config.data });
        const route = (Object.keys(PATHS) as RecoveryRoute[]).find((name) => PATHS[name] === key);
        const answers = route ? backend[route] : undefined;
        if (!answers || answers.length === 0) return refused(404, 'not_found')();
        const next = answers.length > 1 ? answers.shift() : answers[0];
        return (next ?? answers[0])();
    });
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

/** The call's outcome once every retry it waits for has run. */
async function settle<T>(promise: Promise<T>): Promise<{ value: T } | { error: unknown }> {
    const outcome = promise.then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
    );
    await vi.runAllTimersAsync();
    return await outcome;
}

async function failure(route: RecoveryRoute): Promise<RecoveryBackendError> {
    const outcome = await settle(CALL[route]());
    if (!('error' in outcome)) throw new Error(`${route} resolved`);
    expect(outcome.error).toBeInstanceOf(RecoveryBackendError);
    return outcome.error as RecoveryBackendError;
}

type Row = [
    /** where the backend raises it */
    source: string,
    route: RecoveryRoute,
    status: number,
    body: string,
    expected: {
        code: RecoveryBackendCode;
        detail: string | null;
        retry: 'no' | 'later' | 'soon' | 'after-fix';
        stored: boolean | null;
    },
];

// Every error string is copied from the backend's own specs and exceptions
// (jan-back-mono, branch feat/recovery-module, under apps/recovery unless
// named otherwise); the file and line are on each row.
const FILTER = 'test/api/filters/recovery-exception.filter.spec.ts';
const AUTHZ = 'test/api/v2/recovery-v2.authz.spec.ts';
const BATCH_HEX = `0x${'0b'.repeat(32)}`;
const ROWS: Row[] = [
    [
        `${FILTER}:73`,
        'SUBMIT_ADMIN_BATCH',
        400,
        'invalid_request: salt must match; ops.0.opType must not be greater than 3',
        {
            code: 'invalid_request',
            detail: 'salt must match; ops.0.opType must not be greater than 3',
            retry: 'after-fix',
            stored: false,
        },
    ],
    [
        `${FILTER}:79`,
        'SUBMIT_ADMIN_BATCH',
        400,
        'invalid_admin_op',
        { code: 'invalid_admin_op', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:85`,
        'SUBMIT_ADMIN_BATCH',
        400,
        'chain_not_supported: 10',
        { code: 'chain_not_supported', detail: '10', retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:91`,
        'SUBMIT_ADMIN_BATCH',
        409,
        'request_not_pending: 8453 never_queued',
        { code: 'request_not_pending', detail: '8453 never_queued', retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:97`,
        'SUBMIT_ADMIN_BATCH',
        409,
        `cancel_already_queued: ${BATCH_HEX}`,
        { code: 'cancel_already_queued', detail: BATCH_HEX, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:103`,
        'SUBMIT_ADMIN_BATCH',
        409,
        'chain_disabled: 8453',
        { code: 'chain_disabled', detail: '8453', retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:103`,
        'APPROVE_CEREMONY',
        409,
        'chain_disabled: 8453',
        { code: 'chain_disabled', detail: '8453', retry: 'later', stored: false },
    ],
    [
        `${FILTER}:109`,
        'SUBMIT_ADMIN_BATCH',
        400,
        'cancel_not_solo',
        { code: 'cancel_not_solo', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:115`,
        'SUBMIT_ADMIN_BATCH',
        400,
        'invalid_owner_bytes: zero address',
        { code: 'invalid_owner_bytes', detail: 'zero address', retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:121`,
        'SUBMIT_ADMIN_BATCH',
        400,
        'expiry_out_of_range',
        { code: 'expiry_out_of_range', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:130`,
        'SUBMIT_ADMIN_BATCH',
        400,
        'admin_batch_rejected: 10 JustaRecoveryManager_InvalidOwnerProof',
        {
            code: 'admin_batch_rejected',
            detail: '10 JustaRecoveryManager_InvalidOwnerProof',
            retry: 'after-fix',
            stored: false,
        },
    ],
    [
        `${FILTER}:136`,
        'SUBMIT_ADMIN_BATCH',
        409,
        'batch_exists',
        { code: 'batch_exists', detail: null, retry: 'no', stored: null },
    ],
    [
        `${FILTER}:142`,
        'GET_ADMIN_BATCH',
        404,
        'batch_not_found',
        { code: 'batch_not_found', detail: null, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:148`,
        'SUBMIT_ADMIN_BATCH',
        404,
        'request_not_found',
        { code: 'request_not_found', detail: null, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:154`,
        'CREATE_CEREMONY',
        400,
        'invalid_subject: dirty upper bytes',
        { code: 'invalid_subject', detail: 'dirty upper bytes', retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:160`,
        'CREATE_CEREMONY',
        404,
        'account_not_enrolled',
        { code: 'account_not_enrolled', detail: null, retry: 'no', stored: false },
    ],
    // Raised for an approval only once it is stored, while queueing (ceremony.write.service.ts:505)
    [
        `${FILTER}:160`,
        'APPROVE_CEREMONY',
        404,
        'account_not_enrolled',
        { code: 'account_not_enrolled', detail: null, retry: 'no', stored: true },
    ],
    [
        `${FILTER}:166`,
        'CREATE_CEREMONY',
        409,
        'ceremony_exists',
        { code: 'ceremony_exists', detail: null, retry: 'no', stored: true },
    ],
    [
        `${FILTER}:168`,
        'CREATE_CEREMONY',
        409,
        'salt_used',
        { code: 'salt_used', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:173`,
        'CREATE_CEREMONY',
        409,
        'subject_already_owner',
        { code: 'subject_already_owner', detail: null, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:179`,
        'CREATE_CEREMONY',
        422,
        'unrecoverable_config: threshold 3 above 2 guardians',
        { code: 'unrecoverable_config', detail: 'threshold 3 above 2 guardians', retry: 'no', stored: false },
    ],
    [
        `${FILTER}:185`,
        'GET_CEREMONY',
        404,
        'ceremony_not_found',
        { code: 'ceremony_not_found', detail: null, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:185`,
        'APPROVE_CEREMONY',
        404,
        'ceremony_not_found',
        { code: 'ceremony_not_found', detail: null, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:191`,
        'APPROVE_CEREMONY',
        410,
        'ceremony_expired',
        { code: 'ceremony_expired', detail: null, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:197`,
        'APPROVE_CEREMONY',
        409,
        'ceremony_not_collecting',
        { code: 'ceremony_not_collecting', detail: null, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:203`,
        'APPROVE_CEREMONY',
        404,
        'not_a_guardian',
        { code: 'not_a_guardian', detail: null, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:209`,
        'APPROVE_CEREMONY',
        400,
        'invalid_proof',
        { code: 'invalid_proof', detail: null, retry: 'no', stored: false },
    ],
    // The approval is kept and the request held (ceremony.write.service.ts:237, 262-275)
    [
        `${FILTER}:215`,
        'APPROVE_CEREMONY',
        429,
        'quota_exceeded: workspace',
        { code: 'quota_exceeded', detail: 'workspace', retry: 'later', stored: true },
    ],
    [
        'test/api/v2/ceremonies/write/ceremony.v2.write.http.spec.ts:171',
        'CREATE_CEREMONY',
        429,
        'quota_exceeded: ceremonies',
        { code: 'quota_exceeded', detail: 'ceremonies', retry: 'later', stored: false },
    ],
    [
        'test/api/interceptors/write-request-log/write-request-log.interceptor.spec.ts:110',
        'SUBMIT_ADMIN_BATCH',
        429,
        'quota_exceeded: account',
        { code: 'quota_exceeded', detail: 'account', retry: 'later', stored: false },
    ],
    [
        `${FILTER}:221`,
        'CREATE_CEREMONY',
        503,
        'quota_busy',
        { code: 'quota_busy', detail: null, retry: 'soon', stored: false },
    ],
    [
        `${FILTER}:221`,
        'APPROVE_CEREMONY',
        503,
        'quota_busy',
        { code: 'quota_busy', detail: null, retry: 'soon', stored: true },
    ],
    [
        `${FILTER}:221`,
        'SUBMIT_ADMIN_BATCH',
        503,
        'quota_busy',
        { code: 'quota_busy', detail: null, retry: 'soon', stored: false },
    ],
    [
        `${FILTER}:227`,
        'GET_RECOVERY_CONFIG',
        502,
        'chain_unreachable: 10',
        { code: 'chain_unreachable', detail: '10', retry: 'soon', stored: false },
    ],
    // Raised both before the store (reading the guardians, the proof) and after it (queueing)
    [
        `${FILTER}:227`,
        'APPROVE_CEREMONY',
        502,
        'chain_unreachable: 10',
        { code: 'chain_unreachable', detail: '10', retry: 'soon', stored: null },
    ],
    [
        `${FILTER}:233`,
        'LIST_CEREMONIES',
        502,
        'chain_unreachable: proxy',
        { code: 'chain_unreachable', detail: 'proxy', retry: 'soon', stored: false },
    ],
    [
        `${FILTER}:242`,
        'GET_CEREMONY',
        502,
        'chain_unreachable',
        { code: 'chain_unreachable', detail: null, retry: 'soon', stored: false },
    ],
    [
        `${FILTER}:248`,
        'CREATE_CEREMONY',
        503,
        'relayer_not_configured',
        { code: 'relayer_not_configured', detail: null, retry: 'later', stored: false },
    ],
    [
        `${FILTER}:254`,
        'SUBMIT_ADMIN_BATCH',
        403,
        'api_key_required',
        { code: 'api_key_required', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:254`,
        'APPROVE_CEREMONY',
        403,
        'api_key_required',
        { code: 'api_key_required', detail: null, retry: 'after-fix', stored: null },
    ],
    [
        `${FILTER}:263`,
        'GET_ADMIN_BATCH',
        503,
        'database_unavailable',
        { code: 'database_unavailable', detail: null, retry: 'soon', stored: false },
    ],
    [
        `${FILTER}:263`,
        'SUBMIT_ADMIN_BATCH',
        503,
        'database_unavailable',
        { code: 'database_unavailable', detail: null, retry: 'soon', stored: null },
    ],
    [
        `${FILTER}:292`,
        'GET_CEREMONY',
        404,
        'not_found',
        { code: 'not_found', detail: null, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:298`,
        'APPROVE_CEREMONY',
        400,
        'bad_request',
        { code: 'bad_request', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:304`,
        'APPROVE_CEREMONY',
        413,
        'payload_too_large',
        { code: 'payload_too_large', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:310`,
        'CREATE_CEREMONY',
        415,
        'unsupported_media_type',
        { code: 'unsupported_media_type', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${FILTER}:316`,
        'CREATE_CEREMONY',
        405,
        'request_rejected',
        { code: 'request_rejected', detail: null, retry: 'no', stored: false },
    ],
    [
        `${FILTER}:331`,
        'CREATE_CEREMONY',
        500,
        'internal_error',
        { code: 'internal_error', detail: null, retry: 'no', stored: null },
    ],
    [
        `${FILTER}:331`,
        'LIST_CEREMONIES',
        500,
        'internal_error',
        { code: 'internal_error', detail: null, retry: 'soon', stored: false },
    ],
    [
        'test/api/v2/ceremonies/mapper/ceremony.v2.controller.mapper.spec.ts:289',
        'LIST_CEREMONIES',
        400,
        'invalid_request: before must be a nextCursor from a previous page',
        {
            code: 'invalid_request',
            detail: 'before must be a nextCursor from a previous page',
            retry: 'after-fix',
            stored: false,
        },
    ],
    [
        `${AUTHZ}:71`,
        'CREATE_CEREMONY',
        403,
        'KeylessOriginUnauthorizedException: no api-key was sent and the request carries no origin, so nothing identifies the caller',
        { code: 'keyless_origin_refused', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${AUTHZ}:78`,
        'GET_RECOVERY_CONFIG',
        403,
        'ApiKeyInvalidException: Invalid Api Key',
        { code: 'api_key_invalid', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${AUTHZ}:85`,
        'APPROVE_CEREMONY',
        403,
        'ApiKeyNotFoundException: Api Key Not Found',
        { code: 'api_key_not_found', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        `${AUTHZ}:92`,
        'GET_CEREMONY',
        503,
        'ApiKeyServiceUnavailableException: the api-key service did not answer, so the key could not be checked right now',
        { code: 'api_key_service_unavailable', detail: null, retry: 'soon', stored: false },
    ],
    [
        'libs/guards/src/errors/allowed-domain/unallowed/Domain.unallowed.exception.ts:8',
        'SUBMIT_ADMIN_BATCH',
        403,
        'DomainUnallowedException: Domain Not on Allow List',
        { code: 'origin_not_allowed', detail: null, retry: 'after-fix', stored: false },
    ],
    [
        'libs/guards/src/errors/keyless-origin/unavailable/KeylessOrigin.unavailable.exception.ts:13',
        'LIST_CEREMONIES',
        503,
        'KeylessOriginUnavailableException: the keyless origin list could not be read, so no api-key-less request can be resolved right now',
        { code: 'keyless_origin_unavailable', detail: null, retry: 'soon', stored: false },
    ],
    [
        'libs/guards/src/multiple-authorization/expections/MultipleAuthorization.Unauthorized.exception.ts:16',
        'APPROVE_CEREMONY',
        403,
        "Unauthorized: You don't have access to this resource. Guard ApiKeyGuard has wrong parameters.",
        { code: 'access_refused', detail: null, retry: 'no', stored: false },
    ],
    // The wallet API, branch feat/account-recipe-v2: apps/wallet/src/core/domain/exceptions/
    [
        'account/AccountNotFound.exception.ts:7',
        'ADD_ACCOUNT_PASSKEY',
        404,
        `AccountNotFoundException: no account record for ${ACCOUNT}`,
        { code: 'account_not_found', detail: null, retry: 'no', stored: false },
    ],
    [
        'passkey/PasskeyAlreadyRegistered.exception.ts:7',
        'ADD_ACCOUNT_PASSKEY',
        409,
        `PasskeyAlreadyRegisteredException: credential cred-2 is already registered, and not to account ${ACCOUNT}`,
        { code: 'passkey_already_registered', detail: null, retry: 'no', stored: false },
    ],
    [
        'account/InvalidPublicKey.exception.ts:7',
        'ADD_ACCOUNT_PASSKEY',
        422,
        'InvalidPublicKeyException: 0xabc is not a 64-byte uncompressed P-256 public key',
        { code: 'invalid_public_key', detail: null, retry: 'no', stored: false },
    ],
    [
        'a code this SDK does not know',
        'GET_CEREMONY',
        418,
        'kettle_boiling: green tea',
        { code: 'unknown', detail: null, retry: 'no', stored: false },
    ],
];

describe('a refusal the backend answers', () => {
    it.each(ROWS)(
        'from %s, on %s with HTTP %i and %j, is read into its code, status, detail, retry and stored',
        async (_source, route, status, body, expected) => {
            serve(route, refused(status, body));

            const error = await failure(route);

            expect(error).toMatchObject({
                code: expected.code,
                status,
                detail: expected.detail,
                route,
                stored: expected.stored,
            });
            expect(error.retry.kind).toBe(expected.retry);
            expect(error.message).not.toMatch(/Exception/);
        }
    );

    it('has a row for every code the backend answers in its envelope, and every route', () => {
        const codes = new Set(ROWS.map(([, , , , expected]) => expected.code));
        for (const code of [
            'invalid_request',
            'bad_request',
            'not_found',
            'payload_too_large',
            'unsupported_media_type',
            'request_rejected',
            'database_unavailable',
            'internal_error',
            'relayer_not_configured',
            'api_key_required',
            'quota_busy',
            'quota_exceeded',
            'chain_unreachable',
            'chain_disabled',
            'chain_not_supported',
            'ceremony_exists',
            'salt_used',
            'subject_already_owner',
            'account_not_enrolled',
            'unrecoverable_config',
            'invalid_subject',
            'ceremony_not_found',
            'not_a_guardian',
            'ceremony_expired',
            'ceremony_not_collecting',
            'invalid_proof',
            'invalid_admin_op',
            'cancel_not_solo',
            'invalid_owner_bytes',
            'expiry_out_of_range',
            'admin_batch_rejected',
            'batch_exists',
            'cancel_already_queued',
            'request_not_pending',
            'request_not_found',
            'batch_not_found',
        ]) {
            expect(codes).toContain(code);
        }
        expect(new Set(ROWS.map(([, route]) => route))).toEqual(new Set(Object.keys(PATHS)));
    });
});

describe('a validation refusal the wallet service answers as a list of messages', () => {
    // The wallet service's answer to a passkey link whose public key is not 64 bytes of hex.
    const MALFORMED_KEY = {
        statusCode: 400,
        result: { data: null, error: ['publicKey must match /^0x[0-9a-fA-F]{128}$/ regular expression'] },
    };

    it('reads a 400 whose error is a list of messages as an invalid request, with the messages as its detail', async () => {
        serve('ADD_ACCOUNT_PASSKEY', http(400, MALFORMED_KEY));

        const error = await failure('ADD_ACCOUNT_PASSKEY');

        expect(error).toMatchObject({
            code: 'invalid_request',
            status: 400,
            detail: 'publicKey must match /^0x[0-9a-fA-F]{128}$/ regular expression',
            route: 'ADD_ACCOUNT_PASSKEY',
            retry: { kind: 'after-fix' },
            stored: false,
        });
        expect(calls('ADD_ACCOUNT_PASSKEY')).toHaveLength(1);
    });

    it('joins every message of the list into the detail, in the order the service sent them', async () => {
        serve(
            'ADD_ACCOUNT_PASSKEY',
            http(400, {
                statusCode: 400,
                result: { data: null, error: ['credentialId must be a string', 'publicKey should not be empty'] },
            })
        );

        expect(await failure('ADD_ACCOUNT_PASSKEY')).toMatchObject({
            code: 'invalid_request',
            detail: 'credentialId must be a string; publicKey should not be empty',
        });
    });

    it('reads a list of messages on any status other than 400 as an answer this SDK does not know', async () => {
        serve('ADD_ACCOUNT_PASSKEY', http(422, { ...MALFORMED_KEY, statusCode: 422 }));

        expect(await failure('ADD_ACCOUNT_PASSKEY')).toMatchObject({ code: 'unknown', status: 422, detail: null });
    });
});

describe('an answer that is not the backend envelope, or no answer', () => {
    it('reads a proxy page in HTML on a 502 as the gateway, without printing the page', async () => {
        serve('GET_CEREMONY', http(502, '<html><body><h1>502 Bad Gateway</h1>cloudflare</body></html>'));

        const error = await failure('GET_CEREMONY');

        expect(error).toMatchObject({ code: 'gateway', status: 502, detail: null, stored: false });
        expect(error.retry.kind).toBe('soon');
        expect(error.message).not.toMatch(/html|cloudflare|Bad Gateway/i);
        expect(calls('GET_CEREMONY')).toHaveLength(RECOVERY_MAX_ATTEMPTS);
    });

    it.each([503, 504])('reads a %i without the envelope as the gateway', async (status) => {
        serve('LIST_CEREMONIES', http(status, { message: 'upstream request timeout' }));

        expect(await failure('LIST_CEREMONIES')).toMatchObject({ code: 'gateway', status });
    });

    it.each([0, 0.999_999])(
        "waits out a proxy's 429 for the seconds its Retry-After names before it asks again, never sooner (jitter %d)",
        async (jitter) => {
            vi.spyOn(Math, 'random').mockReturnValue(jitter);
            serve(
                'GET_CEREMONY',
                http(429, 'Too Many Requests', { 'retry-after': '7' }),
                served({ requestId: REQUEST_ID })
            );

            const read = getCeremony(REQUEST_ID, KEY);
            await vi.advanceTimersByTimeAsync(6_999);
            expect(calls('GET_CEREMONY')).toHaveLength(1);

            expect(await settle(read)).toEqual({ value: { requestId: REQUEST_ID } });
            expect(calls('GET_CEREMONY')).toHaveLength(2);
            vi.mocked(Math.random).mockRestore();
        }
    );

    it("asks again exactly when a proxy's 429 Retry-After has passed, when jitter adds nothing", async () => {
        vi.spyOn(Math, 'random').mockReturnValue(0);
        serve(
            'GET_CEREMONY',
            http(429, 'Too Many Requests', { 'retry-after': '7' }),
            served({ requestId: REQUEST_ID })
        );

        const read = getCeremony(REQUEST_ID, KEY);
        await vi.advanceTimersByTimeAsync(6_999);
        expect(calls('GET_CEREMONY')).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);

        expect(calls('GET_CEREMONY')).toHaveLength(2);
        expect(await read).toEqual({ requestId: REQUEST_ID });
        vi.mocked(Math.random).mockRestore();
    });

    it.each([429, 502, 503, 504])(
        'ends at once, marked to try later, when a %i without the envelope asks for a wait past the retry budget',
        async (status) => {
            serve('GET_CEREMONY', http(status, '', { 'retry-after': String(RECOVERY_RETRY_BUDGET_MS / 1_000 + 1) }));

            const error = await failure('GET_CEREMONY');

            expect(error).toMatchObject({ code: 'gateway', status, retry: { kind: 'later' } });
            expect(calls('GET_CEREMONY')).toHaveLength(1);
        }
    );

    it("leaves a proxy's 429 that asks for more than a minute for later", async () => {
        serve('GET_CEREMONY', http(429, '', { 'retry-after': '3600' }));

        const error = await failure('GET_CEREMONY');

        expect(error).toMatchObject({ code: 'gateway', retry: { kind: 'later' } });
        expect(calls('GET_CEREMONY')).toHaveLength(1);
    });

    it('leaves for later a wait of 16 seconds, one past the 15 seconds a call waits in all', async () => {
        expect(RECOVERY_RETRY_BUDGET_MS).toBe(15_000);
        serve('GET_CEREMONY', http(503, '', { 'retry-after': '16' }));

        const error = await failure('GET_CEREMONY');

        expect(error).toMatchObject({ code: 'gateway', status: 503, retry: { kind: 'later' } });
        expect(calls('GET_CEREMONY')).toHaveLength(1);
    });

    it.each([429, 500, 502])(
        'sends no retry whose wait would take one call past 15 seconds of waiting in all, after a %i',
        async (status) => {
            vi.spyOn(Math, 'random').mockReturnValue(0);
            // 8 seconds, then 8 more would be 16 in all.
            serve('GET_CEREMONY', http(status, '', { 'retry-after': '8' }));
            const started = Date.now();

            const error = await failure('GET_CEREMONY');

            expect(calls('GET_CEREMONY')).toHaveLength(2);
            expect(Date.now() - started).toBeLessThanOrEqual(15_000);
            expect(error).toMatchObject({ status, retry: { kind: 'soon', afterMs: 8_000 } });
            vi.mocked(Math.random).mockRestore();
        }
    );

    it('waits at most 15 seconds in all across the retries of one call, whatever the jitter', async () => {
        for (const jitter of [0, 0.5, 0.999_999]) {
            vi.spyOn(Math, 'random').mockReturnValue(jitter);
            sent.length = 0;
            serve('LIST_CEREMONIES', http(429, ''));
            const started = Date.now();

            await failure('LIST_CEREMONIES');

            expect(Date.now() - started).toBeLessThanOrEqual(RECOVERY_RETRY_BUDGET_MS);
            vi.mocked(Math.random).mockRestore();
        }
    });

    it('reads a 500 page that is not the envelope on a read as unknown, and asks again since a read changes nothing', async () => {
        serve('GET_CEREMONY', http(500, '<html>Internal Server Error</html>'));

        const error = await failure('GET_CEREMONY');

        expect(error).toMatchObject({ code: 'unknown', status: 500, retry: { kind: 'soon' } });
        expect(error.message).not.toMatch(/html/i);
        expect(calls('GET_CEREMONY')).toHaveLength(RECOVERY_MAX_ATTEMPTS);
    });

    it('reads a 500 page that is not the envelope on a write as unknown, and does not send it again', async () => {
        serve('SUBMIT_ADMIN_BATCH', http(500, '<html>Internal Server Error</html>'));

        const error = await failure('SUBMIT_ADMIN_BATCH');

        expect(error).toMatchObject({ code: 'unknown', status: 500, retry: { kind: 'no' }, stored: null });
        expect(calls('SUBMIT_ADMIN_BATCH')).toHaveLength(1);
    });

    it('asks a read the backend answered internal_error again, and the write the same answer once', async () => {
        serve('GET_RECOVERY_CONFIG', refused(500, 'internal_error'));
        serve('CREATE_CEREMONY', refused(500, 'internal_error'));

        expect(await failure('GET_RECOVERY_CONFIG')).toMatchObject({ code: 'internal_error', retry: { kind: 'soon' } });
        expect(calls('GET_RECOVERY_CONFIG')).toHaveLength(RECOVERY_MAX_ATTEMPTS);
        expect(await failure('CREATE_CEREMONY')).toMatchObject({ code: 'internal_error', retry: { kind: 'no' } });
        expect(calls('CREATE_CEREMONY')).toHaveLength(1);
    });

    it('fails a ceremony read whose body is not a ceremony', async () => {
        serve('GET_CEREMONY', served('a ceremony'));

        expect(await failure('GET_CEREMONY')).toMatchObject({ code: 'unknown', route: 'GET_CEREMONY' });
    });

    it('reads a 2xx whose body is a page, not the envelope, as unknown', async () => {
        serve('GET_ADMIN_BATCH', http(200, '<html>captive portal</html>'));

        expect(await failure('GET_ADMIN_BATCH')).toMatchObject({ code: 'unknown', retry: { kind: 'no' } });
    });

    it('reads a refused connection as the network, and a read asks again before failing', async () => {
        serve('GET_RECOVERY_CONFIG', silence());

        const error = await failure('GET_RECOVERY_CONFIG');

        expect(error).toMatchObject({ code: 'network', status: null, stored: false, retry: { kind: 'soon' } });
        expect(calls('GET_RECOVERY_CONFIG')).toHaveLength(RECOVERY_MAX_ATTEMPTS);
    });

    it('reads a timeout as a timeout, and a write it leaves unanswered as not known to be stored', async () => {
        serve('APPROVE_CEREMONY', silence(AxiosError.ECONNABORTED));

        expect(await failure('APPROVE_CEREMONY')).toMatchObject({ code: 'timeout', status: null, stored: null });
    });

    it('fails a configs read whose body holds no chains, rather than reading it as no networks', async () => {
        serve('GET_RECOVERY_CONFIG', served({ configs: [] }));

        const error = await failure('GET_RECOVERY_CONFIG');

        expect(error).toMatchObject({ code: 'unknown', route: 'GET_RECOVERY_CONFIG', retry: { kind: 'no' } });
        expect(error.message).toBe(
            'The recovery backend answered GET_RECOVERY_CONFIG with a body that is not what it answers'
        );
    });

    it('fails a configs read whose reachable chain carries no methods', async () => {
        serve(
            'GET_RECOVERY_CONFIG',
            served({ chains: [{ chainId: 10, status: 'OK', deployed: true, enrolled: true, threshold: 1 }] })
        );

        expect(await failure('GET_RECOVERY_CONFIG')).toMatchObject({ code: 'unknown' });
    });

    it('fails a list page whose body holds no ceremonies, rather than reading it as none', async () => {
        serve('LIST_CEREMONIES', served({ nextCursor: null }));

        expect(await failure('LIST_CEREMONIES')).toMatchObject({ code: 'unknown', route: 'LIST_CEREMONIES' });
    });
});

describe('an HTTP client error read as it is handed over', () => {
    /** What axios rejects with when an answer arrived. */
    function answered(status: number, data: unknown, headers: unknown = {}): AxiosError {
        const config = { headers: new AxiosHeaders() };
        return new AxiosError(`Request failed with status code ${status}`, AxiosError.ERR_BAD_RESPONSE, config, {}, {
            status,
            statusText: '',
            headers,
            config,
            data,
        } as never);
    }

    const envelope = (error: string) => ({ statusCode: 400, result: { data: null, error } });

    it.each<[label: string, route: RecoveryRoute, status: number, text: string, expected: Record<string, unknown>]>([
        [
            "the backend's code and detail",
            'APPROVE_CEREMONY',
            429,
            'quota_exceeded: account',
            { code: 'quota_exceeded', detail: 'account', status: 429, stored: true, retry: { kind: 'later' } },
        ],
        [
            "an exception's free text, by the exception",
            'ADD_ACCOUNT_PASSKEY',
            404,
            'AccountNotFoundException: no account at that address',
            { code: 'account_not_found', detail: null, status: 404 },
        ],
        [
            'an exception named after other words as unknown',
            'ADD_ACCOUNT_PASSKEY',
            404,
            'Error AccountNotFoundException: no account',
            { code: 'unknown', status: 404 },
        ],
        [
            'an exception this SDK does not know as unknown',
            'ADD_ACCOUNT_PASSKEY',
            409,
            'SomethingElseException: boom',
            { code: 'unknown', status: 409 },
        ],
        [
            'a code followed by other words as unknown',
            'CREATE_CEREMONY',
            503,
            'quota_busy please wait',
            { code: 'unknown' },
        ],
        ['a code after other words as unknown', 'CREATE_CEREMONY', 503, 'Upstream quota_busy', { code: 'unknown' }],
        [
            'a code no envelope carries, as unknown',
            'GET_CEREMONY',
            400,
            'timeout',
            { code: 'unknown', retry: { kind: 'no' } },
        ],
        [
            'text it does not know on a 401 as access refused',
            'GET_CEREMONY',
            401,
            'Unauthorized',
            { code: 'access_refused' },
        ],
        [
            'text it does not know on a 403 as access refused',
            'GET_CEREMONY',
            403,
            'Forbidden',
            { code: 'access_refused' },
        ],
        ['text it does not know on a 500 as unknown', 'GET_CEREMONY', 500, 'Unauthorized', { code: 'unknown' }],
    ])('reads an envelope carrying %s', (_label, route, status, text, expected) => {
        expect(toRecoveryBackendError(answered(status, envelope(text)), route)).toMatchObject(expected);
    });

    it.each<[label: string, headers: unknown, afterMs: number]>([
        ['an AxiosHeaders value', new AxiosHeaders({ 'Retry-After': '9' }), 9_000],
        ['a number', { 'retry-after': 12 }, 12_000],
        ['seconds with spaces around them', { 'retry-after': ' 14 ' }, 14_000],
        ['exactly the retry budget', { 'retry-after': '15' }, 15_000],
        ['a fraction, which is not seconds, as the default wait', { 'retry-after': '1.5' }, 5_000],
        ['a date, as the default wait', { 'retry-after': 'Wed, 21 Oct 2015 07:28:00 GMT' }, 5_000],
        ['nothing, as the default wait', {}, 5_000],
    ])("waits out a proxy's 429 whose Retry-After is %s", (_label, headers, afterMs) => {
        const error = toRecoveryBackendError(answered(429, 'Too Many Requests', headers), 'GET_CEREMONY');

        expect(error).toMatchObject({ code: 'gateway', status: 429, retry: { kind: 'soon', afterMs } });
    });

    it("waits the default after a proxy's 429 that carries no headers", () => {
        const error = toRecoveryBackendError(answered(429, 'Too Many Requests', null), 'GET_CEREMONY');

        expect(error).toMatchObject({ code: 'gateway', retry: { kind: 'soon', afterMs: 5_000 } });
    });

    it('reads a 503 whose envelope carries no error text as the gateway, which passes soon', () => {
        const error = toRecoveryBackendError(
            answered(503, { statusCode: 503, result: { data: null, error: null } }),
            'GET_CEREMONY'
        );

        expect(error).toMatchObject({ code: 'gateway', status: 503, retry: { kind: 'soon', afterMs: 2_000 } });
    });

    it("leaves a proxy's 429 asking for over a minute for later, and cannot tell whether an approval was kept", () => {
        const error = toRecoveryBackendError(answered(429, '', { 'retry-after': '61' }), 'APPROVE_CEREMONY');

        expect(error).toMatchObject({ code: 'gateway', status: 429, retry: { kind: 'later' }, stored: null });
    });

    it.each<[label: string, headers: unknown, afterMs: number]>([
        ['a wait under a minute', { 'retry-after': '10' }, 10_000],

        ['no wait, as the gateway default', {}, 2_000],
    ])('waits on a 503 that names %s', (_label, headers, afterMs) => {
        const error = toRecoveryBackendError(answered(503, 'Service Unavailable', headers), 'GET_CEREMONY');

        expect(error).toMatchObject({ code: 'gateway', status: 503, retry: { kind: 'soon', afterMs } });
    });

    it.each([502, 503, 504])('leaves a %i that asks for over a minute for later, as a 429', (status) => {
        const error = toRecoveryBackendError(
            answered(status, 'Service Unavailable', { 'retry-after': '120' }),
            'GET_CEREMONY'
        );

        expect(error).toMatchObject({ code: 'gateway', status, retry: { kind: 'later' } });
    });

    it('reads an answer to an approval it does not know as unknown, not knowing whether it was kept', () => {
        expect(toRecoveryBackendError(answered(500, '<html>oops</html>'), 'APPROVE_CEREMONY')).toMatchObject({
            code: 'unknown',
            status: 500,
            stored: null,
            retry: { kind: 'no' },
        });
    });

    it.each<[label: string, code: string, expected: Record<string, unknown>]>([
        [
            'a connection that timed out',
            AxiosError.ETIMEDOUT,
            { code: 'timeout', retry: { kind: 'soon', afterMs: 2_000 } },
        ],
        ['a request the caller cancelled', AxiosError.ERR_CANCELED, { code: 'unknown', retry: { kind: 'no' } }],
        ['a refused connection', AxiosError.ERR_NETWORK, { code: 'network', retry: { kind: 'soon', afterMs: 1_000 } }],
    ])('reads %s with no answer', (_label, code, expected) => {
        const raw = new AxiosError('no answer', code, { headers: new AxiosHeaders() });

        expect(toRecoveryBackendError(raw, 'GET_CEREMONY')).toMatchObject({ ...expected, status: null });
    });

    it('reads an answer without a numeric status as no answer', () => {
        const raw = new AxiosError('odd', AxiosError.ERR_NETWORK, { headers: new AxiosHeaders() }, {}, {
            status: undefined,
            data: envelope('quota_busy'),
        } as never);

        expect(toRecoveryBackendError(raw, 'GET_CEREMONY')).toMatchObject({ code: 'network', status: null });
    });

    it.each<[label: string, raw: unknown]>([
        [
            'an object shaped like an HTTP answer that no client threw',
            { response: { status: 409, data: envelope('salt_used') } },
        ],
        ['an object with a status and a code as its message', { status: 404, message: 'ceremony_not_found' }],
        ['an Error whose status is a string', Object.assign(new Error('ceremony_not_found'), { status: '404' })],
        [
            'an Error whose status is not a whole number',
            Object.assign(new Error('ceremony_not_found'), { status: 404.5 }),
        ],
    ])('reads %s as unknown with no status', (_label, raw) => {
        expect(toRecoveryBackendError(raw, 'GET_CEREMONY')).toMatchObject({ code: 'unknown', status: null });
    });
});

describe('a RecoveryBackendError', () => {
    it.each<
        [route: RecoveryRoute, code: RecoveryBackendCode, status: number | null, detail: string | null, message: string]
    >([
        [
            'APPROVE_CEREMONY',
            'quota_exceeded',
            429,
            'account',
            'The recovery backend refused APPROVE_CEREMONY: quota_exceeded: account (HTTP 429)',
        ],
        ['SUBMIT_ADMIN_BATCH', 'salt_used', null, null, 'The recovery backend refused SUBMIT_ADMIN_BATCH: salt_used'],
        ['GET_CEREMONY', 'network', null, null, 'The recovery backend could not be reached for GET_CEREMONY'],
        ['GET_CEREMONY', 'timeout', null, null, 'The recovery backend did not answer GET_CEREMONY in time'],
        [
            'GET_CEREMONY',
            'gateway',
            502,
            null,
            'A proxy in front of the recovery backend refused GET_CEREMONY (HTTP 502)',
        ],
        [
            'GET_CEREMONY',
            'unknown',
            null,
            null,
            'The recovery backend answered GET_CEREMONY with an error this SDK does not know',
        ],
    ])('on %s for %s says what was refused, and how', (route, code, status, detail, message) => {
        const error = recoveryBackendError(route, code, status, detail);

        expect(error.message).toBe(message);
        expect(error.name).toBe('RecoveryBackendError');
    });

    describe('isRecoveryBackendError', () => {
        it('knows one from this copy of core', () => {
            expect(isRecoveryBackendError(recoveryBackendError('GET_CEREMONY', 'network', null, null))).toBe(true);
        });

        it('knows one from another copy of core by its name, code and retry', () => {
            expect(
                isRecoveryBackendError({
                    name: 'RecoveryBackendError',
                    code: 'quota_busy',
                    retry: { kind: 'soon', afterMs: 1 },
                })
            ).toBe(true);
        });

        it.each<[label: string, value: unknown]>([
            ['another name', { name: 'Error', code: 'quota_busy', retry: { kind: 'no' } }],
            [
                'a code the backend does not answer',
                { name: 'RecoveryBackendError', code: 'busy', retry: { kind: 'no' } },
            ],
            ['a retry it cannot read', { name: 'RecoveryBackendError', code: 'quota_busy', retry: { kind: 'soon' } }],
            ['null', null],
            ['a list', [{ name: 'RecoveryBackendError', code: 'quota_busy', retry: { kind: 'no' } }]],
        ])('refuses a value with %s', (_label, value) => {
            expect(isRecoveryBackendError(value)).toBe(false);
        });
    });

    it.each<[value: unknown, retry: boolean]>([
        [{ kind: 'no' }, true],
        [{ kind: 'later' }, true],
        [{ kind: 'after-fix' }, true],
        [{ kind: 'soon', afterMs: 0 }, true],
        [{ kind: 'soon', afterMs: 1_000 }, true],
        [{ kind: 'soon', afterMs: -1 }, false],
        [{ kind: 'soon', afterMs: Infinity }, false],
        [{ kind: 'soon', afterMs: '1000' }, false],
        [{ kind: 'soon' }, false],
        [{ kind: 'sometime' }, false],
        [null, false],
        [[{ kind: 'no' }], false],
    ])('isRecoveryRetry(%j) is %s', (value, retry) => {
        expect(isRecoveryRetry(value)).toBe(retry);
    });

    it.each<[value: unknown, code: boolean]>([
        ['quota_busy', true],
        ['unknown', true],
        ['busy', false],
        ['toString', false],
        ['constructor', false],
        [42, false],
    ])('isRecoveryBackendCode(%j) is %s', (value, code) => {
        expect(isRecoveryBackendCode(value)).toBe(code);
    });
});

describe('which failures are sent again', () => {
    it('reads the config on the third attempt after a chain twice did not answer', async () => {
        serve(
            'GET_RECOVERY_CONFIG',
            refused(502, 'chain_unreachable: 10'),
            refused(502, 'chain_unreachable: 10'),
            served({ chains: [] })
        );

        const outcome = await settle(getRecoveryConfig(ACCOUNT, KEY));

        expect(outcome).toEqual({ value: { chains: [] } });
        expect(calls('GET_RECOVERY_CONFIG')).toHaveLength(3);
    });

    it.each([
        ['not found', 404, 'ceremony_not_found'],
        ['refused as malformed', 400, 'invalid_request: requestId must be a 32-byte hex string'],
        ['held by a daily limit', 429, 'quota_exceeded: account'],
    ])('reads a ceremony once when it is %s', async (_, status, body) => {
        serve('GET_CEREMONY', refused(status, body), served({ requestId: REQUEST_ID, chains: [] }));

        await failure('GET_CEREMONY');

        expect(calls('GET_CEREMONY')).toHaveLength(1);
    });

    it('sends the same approval again after the database was busy, and returns what the repeat answers', async () => {
        const approval = { collected: 2, threshold: 2, queued: true };
        serve('APPROVE_CEREMONY', refused(503, 'database_unavailable'), served(approval));

        const outcome = await settle(approveCeremony(REQUEST_ID, { recoveryId: RECOVERY_ID, proof: PROOF }, KEY));

        expect(outcome).toEqual({ value: approval });
        const [first, second] = calls('APPROVE_CEREMONY');
        expect(second.data).toEqual(first.data);
        expect(first.data).toEqual({ recoveryId: RECOVERY_ID, proof: PROOF });
    });

    it('does not send an approval again that a daily limit holds, and says it was recorded', async () => {
        serve('APPROVE_CEREMONY', refused(429, 'quota_exceeded: account'));

        const error = await failure('APPROVE_CEREMONY');

        expect(error).toMatchObject({ code: 'quota_exceeded', stored: true, retry: { kind: 'later' } });
        expect(calls('APPROVE_CEREMONY')).toHaveLength(1);
    });

    it('keeps an approval that a busy quota held once as recorded, when the repeat is turned away', async () => {
        serve('APPROVE_CEREMONY', refused(503, 'quota_busy'), refused(409, 'ceremony_not_collecting'));

        const error = await failure('APPROVE_CEREMONY');

        expect(error).toMatchObject({ code: 'ceremony_not_collecting', stored: true });
    });

    it('says an approval refused after an unanswered attempt may have been recorded', async () => {
        serve('APPROVE_CEREMONY', silence(), refused(409, 'ceremony_not_collecting'));

        expect(await failure('APPROVE_CEREMONY')).toMatchObject({ code: 'ceremony_not_collecting', stored: null });
    });

    it('sends a ceremony again while the quota is busy, then returns the ceremony created', async () => {
        const created = {
            requestId: REQUEST_ID,
            account: ACCOUNT,
            subject: SUBJECT,
            salt: SALT,
            expiry: '2030-01-01T00:00:00.000Z',
        };
        serve('CREATE_CEREMONY', refused(503, 'quota_busy'), served(created, 201));

        const outcome = await settle(createCeremony({ account: ACCOUNT, subject: SUBJECT, salt: SALT }, KEY));

        expect(outcome).toEqual({ value: created });
        expect(calls('CREATE_CEREMONY')).toHaveLength(2);
    });

    it('does not send a ceremony again after a plain server error', async () => {
        serve('CREATE_CEREMONY', http(502, '<html>Bad Gateway</html>'));

        const error = await failure('CREATE_CEREMONY');

        expect(error).toMatchObject({ code: 'gateway', stored: null });
        expect(calls('CREATE_CEREMONY')).toHaveLength(1);
    });

    describe('a ceremony whose first answer was lost', () => {
        const held = {
            requestId: REQUEST_ID,
            account: ACCOUNT,
            subject: SUBJECT,
            salt: SALT,
            expiry: '2030-01-01T00:00:00.000Z',
            createdAt: '2029-12-02T00:00:00.000Z',
            configChainId: 10,
            threshold: 1,
            collected: 0,
            guardians: [],
            chains: [],
        };

        it('is sent again with the same tuple, and the one the backend already holds is read back and returned', async () => {
            serve('CREATE_CEREMONY', silence(), refused(409, 'ceremony_exists'));
            serve('GET_CEREMONY', served(held));

            const outcome = await settle(createCeremony({ account: ACCOUNT, subject: SUBJECT, salt: SALT }, KEY));

            expect(outcome).toEqual({
                value: { requestId: REQUEST_ID, account: ACCOUNT, subject: SUBJECT, salt: SALT, expiry: held.expiry },
            });
            const [first, second] = calls('CREATE_CEREMONY');
            expect(second.data).toEqual(first.data);
        });

        it('is sent again with the same tuple after a timeout, and returns the ceremony the repeat created', async () => {
            const created = {
                requestId: REQUEST_ID,
                account: ACCOUNT,
                subject: SUBJECT,
                salt: SALT,
                expiry: held.expiry,
            };
            serve('CREATE_CEREMONY', silence(AxiosError.ECONNABORTED), served(created, 201));

            const outcome = await settle(createCeremony({ account: ACCOUNT, subject: SUBJECT, salt: SALT }, KEY));

            expect(outcome).toEqual({ value: created });
            const [first, second] = calls('CREATE_CEREMONY');
            expect(second.data).toEqual(first.data);
        });

        it('surfaces ceremony_exists when the ceremony read back is not the one sent', async () => {
            const otherSalt = `0x${'33'.repeat(32)}` as Hex;
            serve('CREATE_CEREMONY', refused(409, 'ceremony_exists'));
            serve(
                'GET_CEREMONY',
                served({ ...held, salt: otherSalt, requestId: computeRequestId(ACCOUNT, SUBJECT, otherSalt) })
            );

            expect(await failure('CREATE_CEREMONY')).toMatchObject({ code: 'ceremony_exists', stored: true });
        });

        it('surfaces ceremony_exists when the ceremony read back names a request id its tuple does not hash to', async () => {
            serve('CREATE_CEREMONY', refused(409, 'ceremony_exists'));
            serve('GET_CEREMONY', served({ ...held, requestId: `0x${'ee'.repeat(32)}` }));

            expect(await failure('CREATE_CEREMONY')).toMatchObject({ code: 'ceremony_exists', stored: true });
        });

        it('does not read a ceremony back after a refusal other than ceremony_exists', async () => {
            serve('CREATE_CEREMONY', refused(409, 'salt_used'));
            serve('GET_CEREMONY', served(held));

            expect(await failure('CREATE_CEREMONY')).toMatchObject({ code: 'salt_used' });
            expect(calls('GET_CEREMONY')).toHaveLength(0);
        });

        it('surfaces ceremony_exists when the ceremony cannot be read back', async () => {
            serve('CREATE_CEREMONY', refused(409, 'ceremony_exists'));
            serve('GET_CEREMONY', refused(404, 'ceremony_not_found'));

            expect(await failure('CREATE_CEREMONY')).toMatchObject({ code: 'ceremony_exists' });
        });
    });

    describe('an admin batch', () => {
        const batch = {
            id: BATCH_ID,
            expiry: new Date(EXPIRY * 1000).toISOString(),
            chains: [
                { chainId: 10, status: 'PENDING', txHash: null },
                { chainId: 84_532, status: 'PENDING', txHash: null },
            ],
        };

        it('is not sent again when its answer never arrived', async () => {
            serve('SUBMIT_ADMIN_BATCH', silence(AxiosError.ECONNABORTED), served(batch, 202));

            const error = await failure('SUBMIT_ADMIN_BATCH');

            expect(error).toMatchObject({ code: 'timeout', stored: null });
            expect(calls('SUBMIT_ADMIN_BATCH')).toHaveLength(1);
        });

        it('is not sent again after a database failure, which may follow a store', async () => {
            serve('SUBMIT_ADMIN_BATCH', refused(503, 'database_unavailable'), served(batch, 202));

            await failure('SUBMIT_ADMIN_BATCH');

            expect(calls('SUBMIT_ADMIN_BATCH')).toHaveLength(1);
        });

        it('is sent again while the quota is busy, which the backend raises before it stores anything', async () => {
            serve('SUBMIT_ADMIN_BATCH', refused(503, 'quota_busy'), served(batch, 202));

            const outcome = await settle(submitAdminBatch(BATCH, KEY));

            expect(outcome).toEqual({ value: batch });
            expect(calls('SUBMIT_ADMIN_BATCH')).toHaveLength(2);
        });

        it('submitted again under the same salt, returns the batch the backend holds when its expiry and networks match', async () => {
            serve('SUBMIT_ADMIN_BATCH', refused(409, 'batch_exists'));
            serve('GET_ADMIN_BATCH', served(batch));

            const outcome = await settle(submitAdminBatch(BATCH, KEY));

            expect(outcome).toEqual({ value: batch });
            expect(calls('GET_ADMIN_BATCH')).toHaveLength(1);
        });

        it('does not read a batch back after a refusal other than batch_exists', async () => {
            serve('SUBMIT_ADMIN_BATCH', refused(409, 'salt_used'));
            serve('GET_ADMIN_BATCH', served(batch));

            expect(await failure('SUBMIT_ADMIN_BATCH')).toMatchObject({ code: 'salt_used' });
            expect(calls('GET_ADMIN_BATCH')).toHaveLength(0);
        });

        it.each([
            ['another expiry', { ...batch, expiry: new Date((EXPIRY + 60) * 1000).toISOString() }],
            ['other networks', { ...batch, chains: [{ chainId: 10, status: 'PENDING', txHash: null }] }],
            ['another id', { ...batch, id: `0x${'ee'.repeat(32)}` }],
            ['no id', { ...batch, id: undefined }],
            [
                'one more network than it was sent to',
                { ...batch, chains: [...batch.chains, { chainId: 1, status: 'PENDING', txHash: null }] },
            ],
            [
                'as many networks, one of them another',
                {
                    ...batch,
                    chains: [
                        { chainId: 10, status: 'PENDING', txHash: null },
                        { chainId: 1, status: 'PENDING', txHash: null },
                    ],
                },
            ],
            ['no list of networks', { ...batch, chains: null }],
        ])('submitted again, surfaces batch_exists when the batch held has %s', async (_, held) => {
            serve('SUBMIT_ADMIN_BATCH', refused(409, 'batch_exists'));
            serve('GET_ADMIN_BATCH', served(held));

            expect(await failure('SUBMIT_ADMIN_BATCH')).toMatchObject({ code: 'batch_exists', stored: null });
        });
    });

    it('sends a passkey link again when the connection failed: linking twice changes nothing', async () => {
        serve('ADD_ACCOUNT_PASSKEY', silence(), served('Passkey added to account successfully', 201));

        const outcome = await settle(addPasskeyToAccountInBackend(ACCOUNT, PASSKEY, KEY));

        expect(outcome).toEqual({ value: undefined });
        expect(calls('ADD_ACCOUNT_PASSKEY')).toHaveLength(2);
    });
});

describe('decideRecoveryRetry', () => {
    const soon = (afterMs: number) => ({ kind: 'soon' as const, afterMs });

    it('waits the error’s own wait, doubled per attempt, with jitter only adding to it', () => {
        const error = { code: 'chain_unreachable' as const, route: 'GET_CEREMONY' as const, retry: soon(2_000) };

        expect(decideRecoveryRetry(error, 1, () => 0)).toEqual({ retry: true, afterMs: 2_000 });
        expect(decideRecoveryRetry(error, 1, () => 0.999_999)).toEqual({ retry: true, afterMs: 3_000 });
        expect(decideRecoveryRetry(error, 2, () => 0)).toEqual({ retry: true, afterMs: 4_000 });
    });

    it('doubles up to the cap, and adds at most half the cap as jitter', () => {
        const error = { code: 'network' as const, route: 'LIST_CEREMONIES' as const, retry: soon(5_000) };

        expect(decideRecoveryRetry(error, 2, () => 0)).toEqual({ retry: true, afterMs: RECOVERY_RETRY_CAP_MS });
        expect(decideRecoveryRetry(error, 2, () => 1)).toEqual({
            retry: true,
            afterMs: RECOVERY_RETRY_CAP_MS * 1.5,
        });
    });

    it('waits out a wait the server asked for that is past the cap, as asked', () => {
        const error = { code: 'gateway' as const, route: 'LIST_CEREMONIES' as const, retry: soon(12_000) };

        expect(decideRecoveryRetry(error, 2, () => 0)).toEqual({ retry: true, afterMs: 12_000 });
    });

    it('does not retry a wait past the retry budget', () => {
        const error = {
            code: 'gateway' as const,
            route: 'LIST_CEREMONIES' as const,
            retry: soon(RECOVERY_RETRY_BUDGET_MS + 1),
        };

        expect(decideRecoveryRetry(error, 1, () => 0)).toEqual({ retry: false });
    });

    it('never waits less than the error’s own wait, whatever the attempt and the jitter', () => {
        fc.assert(
            fc.property(
                fc.integer({ min: 0, max: RECOVERY_RETRY_BUDGET_MS }),
                fc.integer({ min: 1, max: RECOVERY_MAX_ATTEMPTS - 1 }),
                fc.double({ min: 0, max: 1, noNaN: true }),
                (afterMs, attempt, jitter) => {
                    const decision = decideRecoveryRetry(
                        { code: 'gateway', route: 'GET_CEREMONY', retry: soon(afterMs) },
                        attempt,
                        () => jitter
                    );

                    expect(decision.retry && decision.afterMs >= afterMs).toBe(true);
                }
            )
        );
    });

    it('stops after the last attempt', () => {
        const error = { code: 'network' as const, route: 'GET_CEREMONY' as const, retry: soon(1_000) };

        expect(decideRecoveryRetry(error, RECOVERY_MAX_ATTEMPTS, () => 0)).toEqual({ retry: false });
    });

    it.each(['no', 'later', 'after-fix'] as const)('never retries an error that passes %s', (kind) => {
        const error = { code: 'ceremony_not_found' as const, route: 'GET_CEREMONY' as const, retry: { kind } };

        expect(decideRecoveryRetry(error, 1, () => 0)).toEqual({ retry: false });
    });
});

describe('properties', () => {
    const status = fc.integer({ min: 100, max: 599 });
    const envelopeOf = (error: fc.Arbitrary<unknown>) =>
        fc.record({ statusCode: fc.integer(), result: fc.record({ data: fc.constant(null), error }) });
    const errorText = fc.oneof(
        fc.string(),
        fc.constantFrom('quota_busy', 'chain_unreachable', 'ceremony_expired', 'batch_exists', 'database_unavailable'),
        fc
            .tuple(fc.constantFrom('quota_exceeded', 'chain_disabled', 'invalid_request'), fc.string())
            .map(([code, detail]) => `${code}: ${detail}`)
    );
    const body = fc.oneof(fc.anything(), envelopeOf(errorText), envelopeOf(fc.anything()), fc.string());

    it('any answer to a read either resolves or rejects with a RecoveryBackendError', async () => {
        await fc.assert(
            fc.asyncProperty(status, body, async (code, data) => {
                serve('GET_ADMIN_BATCH', http(code, data));

                const outcome = await settle(getAdminBatch(BATCH_ID, KEY));

                if ('error' in outcome) expect(outcome.error).toBeInstanceOf(RecoveryBackendError);
            }),
            { numRuns: 100 }
        );
    });

    it('anything thrown at the reader becomes a RecoveryBackendError', () => {
        fc.assert(
            fc.property(fc.anything(), fc.constantFrom(...(Object.keys(PATHS) as RecoveryRoute[])), (raw, route) => {
                expect(toRecoveryBackendError(raw, route)).toBeInstanceOf(RecoveryBackendError);
            })
        );
    });

    it('a create or a batch submit answered with a 5xx other than quota_busy is never sent again', () => {
        const plain = fc.oneof(fc.anything(), envelopeOf(errorText.filter((text) => !text.startsWith('quota_busy'))));
        fc.assert(
            fc.property(
                fc.integer({ min: 500, max: 599 }),
                plain,
                fc.constantFrom<RecoveryRoute>('CREATE_CEREMONY', 'SUBMIT_ADMIN_BATCH'),
                fc.integer({ min: 1, max: RECOVERY_MAX_ATTEMPTS }),
                fc.double({ min: 0, max: 1, noNaN: true }),
                (code, data, route, attempt, jitter) => {
                    const config = { headers: new AxiosHeaders() };
                    const raw = new AxiosError(
                        'failed',
                        AxiosError.ERR_BAD_RESPONSE,
                        config,
                        {},
                        {
                            status: code,
                            statusText: '',
                            headers: {},
                            config,
                            data,
                        }
                    );

                    expect(decideRecoveryRetry(toRecoveryBackendError(raw, route), attempt, () => jitter)).toEqual({
                        retry: false,
                    });
                }
            )
        );
    });
});
