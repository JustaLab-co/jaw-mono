/**
 * What a screen reads from a recovery error, on either side of the provider:
 * the description of an error as thrown and of the same error after it
 * crossed as JSON-RPC must be the same.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import {
    AccountNotOnNetworkError,
    RecoveryNotFinishedError,
    RecoveryPasskeyNotLinkedError,
} from '../account/Account.js';
import { serializeError } from '../errors/serializeError.js';
import {
    RecoveryBackendError,
    isFinalRecoveryError,
    recoveryBackendError,
    type RecoveryBackendCode,
    type RecoveryRoute,
} from '../errors/recoveryBackendError.js';
import { RecoveryConfigMismatchError, RecoveryListIncompleteError, RecoverySyncIncompleteError } from './recovery.js';
import { describeRecoveryError, type RecoveryErrorKind } from './recoveryErrors.js';

fc.configureGlobal({ seed: 0x7ec, numRuns: 200 });

const ACCOUNT = '0x1f4201aED7443a59a3f849E6A07dbF438FFB6C62' as const;
const PUBLIC_KEY = `0x${'44'.repeat(64)}` as Hex;
const REQUEST_ID = `0x${'ab'.repeat(32)}` as Hex;

/** The error the provider hands a dApp: what `JAWProvider.request` rejects with, as JSON. */
function crossed(error: unknown): unknown {
    return JSON.parse(JSON.stringify(serializeError(error)));
}

/** Every code with a description of its own: all of them but internal_error and unknown. */
const DESCRIBED = [
    'invalid_request',
    'bad_request',
    'not_found',
    'payload_too_large',
    'unsupported_media_type',
    'request_rejected',
    'database_unavailable',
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
    'api_key_invalid',
    'api_key_not_found',
    'origin_not_allowed',
    'keyless_origin_refused',
    'api_key_service_unavailable',
    'keyless_origin_unavailable',
    'access_refused',
    'account_not_found',
    'passkey_already_registered',
    'invalid_public_key',
    'network',
    'timeout',
    'gateway',
] as const;

const KINDS: RecoveryErrorKind[] = [
    'request-expired',
    'request-closed',
    'request-not-found',
    'not-a-guardian',
    'invalid-approval',
    'already-approved-held',
    'daily-limit',
    'busy',
    'no-connection',
    'network-down',
    'network-off',
    'network-unsupported',
    'not-set-up',
    'guardians-insufficient',
    'already-owner',
    'already-exists',
    'cancel-already-queued',
    'nothing-to-cancel',
    'change-not-found',
    'change-rejected',
    'too-large',
    'rejected-by-wallet-service',
    'app-not-allowed',
    'service-unavailable',
    'account-not-found',
    'passkey-in-use',
    'recovery-not-finished',
    'account-not-on-network',
    'list-incomplete',
    'passkey-not-linked',
    'unknown',
];

describe('a backend error, as a screen reads it', () => {
    it.each<[string, RecoveryRoute, RecoveryBackendCode, string | null, Record<string, unknown>]>([
        ['an expired request', 'APPROVE_CEREMONY', 'ceremony_expired', null, { kind: 'request-expired' }],
        [
            'a request that takes no more approvals',
            'APPROVE_CEREMONY',
            'ceremony_not_collecting',
            null,
            { kind: 'request-closed' },
        ],
        [
            'a request the backend does not hold',
            'GET_CEREMONY',
            'ceremony_not_found',
            null,
            { kind: 'request-not-found' },
        ],
        ['an approver who is not a guardian', 'APPROVE_CEREMONY', 'not_a_guardian', null, { kind: 'not-a-guardian' }],
        [
            'an approval recorded and held by a daily limit',
            'APPROVE_CEREMONY',
            'quota_exceeded',
            'account',
            { kind: 'already-approved-held', bucket: 'account', stored: true, retry: { kind: 'later' } },
        ],
        [
            'a request a daily limit refused',
            'CREATE_CEREMONY',
            'quota_exceeded',
            'ceremonies',
            { kind: 'daily-limit', bucket: 'ceremonies', stored: false },
        ],
        [
            'a busy quota',
            'CREATE_CEREMONY',
            'quota_busy',
            null,
            { kind: 'busy', retry: { kind: 'soon', afterMs: 1_000 } },
        ],
        ['no connection', 'GET_CEREMONY', 'network', null, { kind: 'no-connection' }],
        [
            'networks that did not answer',
            'GET_RECOVERY_CONFIG',
            'chain_unreachable',
            '84532,10',
            { kind: 'network-down', chainIds: [84_532, 10] },
        ],
        [
            'the chain proxy not answering',
            'LIST_CEREMONIES',
            'chain_unreachable',
            'proxy',
            { kind: 'network-down', chainIds: [] },
        ],
        [
            'a network switched off',
            'APPROVE_CEREMONY',
            'chain_disabled',
            '8453',
            { kind: 'network-off', chainId: 8453 },
        ],
        [
            'a network recovery does not run on',
            'SUBMIT_ADMIN_BATCH',
            'chain_not_supported',
            '10',
            { kind: 'network-unsupported', chainId: 10 },
        ],
        ['an account without recovery', 'CREATE_CEREMONY', 'account_not_enrolled', null, { kind: 'not-set-up' }],
        [
            'a cancel already on its way',
            'SUBMIT_ADMIN_BATCH',
            'cancel_already_queued',
            `0x${'0b'.repeat(32)}`,
            { kind: 'cancel-already-queued', batchId: `0x${'0b'.repeat(32)}` },
        ],
        [
            'a network with nothing to cancel',
            'SUBMIT_ADMIN_BATCH',
            'request_not_pending',
            '8453 never_queued',
            { kind: 'nothing-to-cancel', chainId: 8453, reason: 'never_queued' },
        ],
        [
            'a change a network refused',
            'SUBMIT_ADMIN_BATCH',
            'admin_batch_rejected',
            '10 JustaRecoveryManager_InvalidOwnerProof',
            { kind: 'change-rejected', chainId: 10, reason: 'JustaRecoveryManager_InvalidOwnerProof' },
        ],
        ['a body too large', 'APPROVE_CEREMONY', 'payload_too_large', null, { kind: 'too-large' }],
        [
            'a malformed request',
            'LIST_CEREMONIES',
            'invalid_request',
            'before must be a nextCursor',
            { kind: 'rejected-by-wallet-service' },
        ],
        ['a key the backend does not know', 'GET_CEREMONY', 'api_key_not_found', null, { kind: 'app-not-allowed' }],
        ['a relayer with no key', 'CREATE_CEREMONY', 'relayer_not_configured', null, { kind: 'service-unavailable' }],
        [
            'a passkey registered elsewhere',
            'ADD_ACCOUNT_PASSKEY',
            'passkey_already_registered',
            null,
            { kind: 'passkey-in-use' },
        ],
        [
            'an error the backend could not handle',
            'CREATE_CEREMONY',
            'internal_error',
            null,
            { kind: 'unknown', stored: null },
        ],
    ])('describes %s', (_, route, code, detail, expected) => {
        const error = recoveryBackendError(route, code, 400, detail);

        expect(describeRecoveryError(error)).toMatchObject(expected);
    });

    it('describes every code with its retry and stored, the same after the error crossed the provider', () => {
        fc.assert(
            fc.property(
                fc.constantFrom<RecoveryRoute>(
                    'GET_RECOVERY_CONFIG',
                    'SUBMIT_ADMIN_BATCH',
                    'GET_ADMIN_BATCH',
                    'CREATE_CEREMONY',
                    'APPROVE_CEREMONY',
                    'GET_CEREMONY',
                    'LIST_CEREMONIES',
                    'ADD_ACCOUNT_PASSKEY'
                ),
                fc.constantFrom<RecoveryBackendCode>(...DESCRIBED, 'internal_error', 'unknown'),
                fc.option(fc.string(), { nil: null }),
                (route, code, detail) => {
                    const error = recoveryBackendError(route, code, 500, detail);
                    const described = describeRecoveryError(error);

                    expect(described.retry).toEqual(error.retry);
                    expect(described.stored).toBe(error.stored);
                    expect(describeRecoveryError(crossed(error))).toEqual(described);
                }
            ),
            { numRuns: 50 }
        );
    });

    it('gives every code but internal_error and unknown a kind other than unknown', () => {
        const codes = DESCRIBED;
        for (const code of codes) {
            expect(describeRecoveryError(recoveryBackendError('APPROVE_CEREMONY', code, 400, null)).kind).not.toBe(
                'unknown'
            );
        }
    });
});

/**
 * What each code the backend answers means to a screen. A `Record` over every
 * code, so a code added to the backend's set must be given its meaning here.
 */
const MEANING: Record<RecoveryBackendCode, RecoveryErrorKind> = {
    invalid_request: 'rejected-by-wallet-service',
    bad_request: 'rejected-by-wallet-service',
    not_found: 'rejected-by-wallet-service',
    payload_too_large: 'too-large',
    unsupported_media_type: 'rejected-by-wallet-service',
    request_rejected: 'rejected-by-wallet-service',
    database_unavailable: 'busy',
    internal_error: 'unknown',
    relayer_not_configured: 'service-unavailable',
    api_key_required: 'app-not-allowed',
    quota_busy: 'busy',
    quota_exceeded: 'daily-limit',
    chain_unreachable: 'network-down',
    chain_disabled: 'network-off',
    chain_not_supported: 'network-unsupported',
    ceremony_exists: 'already-exists',
    salt_used: 'already-exists',
    subject_already_owner: 'already-owner',
    account_not_enrolled: 'not-set-up',
    unrecoverable_config: 'guardians-insufficient',
    invalid_subject: 'rejected-by-wallet-service',
    ceremony_not_found: 'request-not-found',
    not_a_guardian: 'not-a-guardian',
    ceremony_expired: 'request-expired',
    ceremony_not_collecting: 'request-closed',
    invalid_proof: 'invalid-approval',
    invalid_admin_op: 'rejected-by-wallet-service',
    cancel_not_solo: 'rejected-by-wallet-service',
    invalid_owner_bytes: 'rejected-by-wallet-service',
    expiry_out_of_range: 'device-clock-wrong',
    admin_batch_rejected: 'change-rejected',
    batch_exists: 'already-exists',
    cancel_already_queued: 'cancel-already-queued',
    request_not_pending: 'nothing-to-cancel',
    request_not_found: 'request-not-found',
    batch_not_found: 'change-not-found',
    api_key_invalid: 'app-not-allowed',
    api_key_not_found: 'app-not-allowed',
    origin_not_allowed: 'app-not-allowed',
    keyless_origin_refused: 'app-not-allowed',
    access_refused: 'app-not-allowed',
    api_key_service_unavailable: 'service-unavailable',
    keyless_origin_unavailable: 'service-unavailable',
    account_not_found: 'account-not-found',
    passkey_already_registered: 'passkey-in-use',
    invalid_public_key: 'rejected-by-wallet-service',
    network: 'no-connection',
    timeout: 'no-connection',
    gateway: 'no-connection',
    unknown: 'unknown',
};

describe('what each backend code means', () => {
    it.each(Object.entries(MEANING) as Array<[RecoveryBackendCode, RecoveryErrorKind]>)(
        'describes %s as %s, before and after the error crossed the provider',
        (code, kind) => {
            const error = recoveryBackendError('SUBMIT_ADMIN_BATCH', code, 400, null);

            expect(describeRecoveryError(error).kind).toBe(kind);
            expect(describeRecoveryError(crossed(error)).kind).toBe(kind);
        }
    );

    describe('the networks a chain_unreachable names', () => {
        it.each<[detail: string, chainIds: number[]]>([
            ['10', [10]],
            ['84532,10', [84_532, 10]],
            ['1,10,8453', [1, 10, 8453]],
            [' 84532,10 ', [84_532, 10]],
            ['a,84532', []],
            ['84532,10x', []],
            ['84532 10', []],
            ['84532,', []],
            ['proxy', []],
            ['99999999999999999999', []],
        ])('reads %j as %j', (detail, chainIds) => {
            const error = recoveryBackendError('GET_RECOVERY_CONFIG', 'chain_unreachable', 503, detail);

            expect(describeRecoveryError(error)).toMatchObject({ kind: 'network-down', chainIds });
        });
    });

    describe('the network a chain_disabled or chain_not_supported names', () => {
        it.each<[detail: string | null, chainId: number | null]>([
            ['8453', 8453],
            [' 8453 ', 8453],
            ['8453 switched off', 8453],
            ['0', null],
            ['-10', null],
            ['84.5', null],
            ['base', null],
            [null, null],
        ])('reads %j as %j', (detail, chainId) => {
            for (const code of ['chain_disabled', 'chain_not_supported'] as const) {
                const error = recoveryBackendError('APPROVE_CEREMONY', code, 409, detail);

                expect(describeRecoveryError(error)).toMatchObject({ chainId });
            }
        });
    });

    it.each<[detail: string | null, bucket: string | null]>([
        ['account', 'account'],
        ['source', 'source'],
        ['workspace', 'workspace'],
        ['ceremonies', 'ceremonies'],
        ['minute', null],
        [null, null],
    ])('names the daily limit %j as the bucket %j', (detail, bucket) => {
        const refused = recoveryBackendError('CREATE_CEREMONY', 'quota_exceeded', 429, detail);
        const held = recoveryBackendError('APPROVE_CEREMONY', 'quota_exceeded', 429, detail);

        expect(describeRecoveryError(refused)).toMatchObject({ kind: 'daily-limit', bucket, stored: false });
        expect(describeRecoveryError(held)).toMatchObject({ kind: 'already-approved-held', bucket, stored: true });
    });

    it.each<[detail: string | null, batchId: string | null]>([
        [`0x${'0b'.repeat(32)}`, `0x${'0b'.repeat(32)}`],
        [` 0x${'0B'.repeat(32)} `, `0x${'0B'.repeat(32)}`],
        [`0x${'0b'.repeat(31)}`, null],
        [`0x${'0b'.repeat(32)}ff`, null],
        [`batch 0x${'0b'.repeat(32)}`, null],
        [null, null],
    ])('reads the cancel already on its way from %j as %j', (detail, batchId) => {
        const error = recoveryBackendError('SUBMIT_ADMIN_BATCH', 'cancel_already_queued', 409, detail);

        expect(describeRecoveryError(error)).toMatchObject({ kind: 'cancel-already-queued', batchId });
    });

    it.each<[detail: string | null, chainId: number | null, reason: string | null]>([
        ['8453 never_queued', 8453, 'never_queued'],
        [' 10 cancelled ', 10, 'cancelled'],
        ['8453', 8453, null],
        [null, null, null],
    ])('reads the network with nothing to cancel and why from %j', (detail, chainId, reason) => {
        const error = recoveryBackendError('SUBMIT_ADMIN_BATCH', 'request_not_pending', 409, detail);

        expect(describeRecoveryError(error)).toMatchObject({ kind: 'nothing-to-cancel', chainId, reason });
    });

    it.each<[detail: string | null, chainId: number | null, reason: string | null]>([
        ['10 JustaRecoveryManager_InvalidOwnerProof', 10, 'JustaRecoveryManager_InvalidOwnerProof'],
        [' 10 JustaRecoveryManager_InvalidOwnerProof ', 10, 'JustaRecoveryManager_InvalidOwnerProof'],
        [null, null, null],
    ])('reads the network that refused a change and its error from %j', (detail, chainId, reason) => {
        const error = recoveryBackendError('SUBMIT_ADMIN_BATCH', 'admin_batch_rejected', 422, detail);

        expect(describeRecoveryError(error)).toMatchObject({ kind: 'change-rejected', chainId, reason });
    });
});

describe('a recovery error read from what crossed the provider', () => {
    const LATER = { kind: 'later' } as const;

    it('reads the backend fields from data, with a detail or stored of the wrong type as absent', () => {
        expect(
            describeRecoveryError({
                code: -32005,
                message: 'refused',
                data: { code: 'quota_exceeded', retry: LATER, detail: 7, stored: 'yes' },
            })
        ).toEqual({ kind: 'daily-limit', bucket: null, retry: LATER, stored: null });
    });

    it('reads a detail that is not text as no detail', () => {
        expect(
            describeRecoveryError({
                code: -32005,
                data: { code: 'chain_disabled', retry: LATER, detail: 8453, stored: false },
            })
        ).toEqual({ kind: 'network-off', chainId: null, retry: LATER, stored: false });
    });

    it('does not read data whose code is not one the backend answers', () => {
        expect(
            describeRecoveryError({ code: -32005, data: { code: 'quota_exceeded_soon', retry: LATER, stored: true } })
        ).toEqual({ kind: 'unknown', retry: { kind: 'no' }, stored: null });
    });

    it('answers unknown, without throwing, for an error whose data or cause is null', () => {
        expect(describeRecoveryError({ code: -32603, message: 'x', data: null })).toEqual({
            kind: 'unknown',
            retry: { kind: 'no' },
            stored: null,
        });
        expect(describeRecoveryError({ message: 'x', cause: null })).toMatchObject({ kind: 'unknown' });
    });

    it("reads core's own error from the originalError an error with no numeric code crossed as", () => {
        expect(
            describeRecoveryError({
                code: -32603,
                message: 'x',
                data: { originalError: { name: 'RecoveryListIncompleteError', account: ACCOUNT } },
            })
        ).toEqual({ kind: 'list-incomplete', account: ACCOUNT, retry: { kind: 'no' }, stored: false });
    });

    it('reads an error wrapped three times, as libraries wrap a provider error', () => {
        const error = recoveryBackendError('APPROVE_CEREMONY', 'ceremony_expired', 410, null);
        const wrapped = new Error('outer', {
            cause: new Error('middle', { cause: new Error('inner', { cause: error }) }),
        });

        expect(describeRecoveryError(wrapped)).toEqual(describeRecoveryError(error));
    });

    it('answers unknown, and returns, for an error whose cause chain loops', () => {
        const a: Record<string, unknown> = { message: 'a' };
        const b: Record<string, unknown> = { message: 'b', cause: a };
        a.cause = b;

        expect(describeRecoveryError(a)).toMatchObject({ kind: 'unknown' });
    });

    it.each<[name: string, fields: Record<string, unknown>]>([
        ['RecoveryNotFinishedError', { account: '0x1234', chainId: 10 }],
        ['RecoveryNotFinishedError', { account: `x${ACCOUNT}`, chainId: 10 }],
        ['RecoveryNotFinishedError', { account: `${ACCOUNT}ff`, chainId: 10 }],
        ['RecoveryNotFinishedError', { account: ACCOUNT, chainId: '10' }],
        ['RecoveryNotFinishedError', { account: [ACCOUNT], chainId: 10 }],
        ['AccountNotOnNetworkError', { account: ACCOUNT }],
        ['RecoveryListIncompleteError', {}],
        ['RecoveryPasskeyNotLinkedError', { requestId: `x${REQUEST_ID}`, account: ACCOUNT, credentialId: 'cred-2' }],
        ['RecoveryPasskeyNotLinkedError', { requestId: `${REQUEST_ID}zz`, account: ACCOUNT, credentialId: 'cred-2' }],
        ['RecoveryPasskeyNotLinkedError', { requestId: [REQUEST_ID], account: ACCOUNT, credentialId: 'cred-2' }],
        ['RecoveryPasskeyNotLinkedError', { requestId: REQUEST_ID, account: 'alice', credentialId: 'cred-2' }],
        ['RecoveryPasskeyNotLinkedError', { requestId: REQUEST_ID, account: ACCOUNT, credentialId: 7 }],
        ['SomeOtherError', { account: ACCOUNT, chainId: 10 }],
    ])('answers unknown for a %s whose fields are %j', (name, fields) => {
        expect(describeRecoveryError({ name, ...fields })).toEqual({
            kind: 'unknown',
            retry: { kind: 'no' },
            stored: null,
        });
    });

    it("describes core's own errors as keeping nothing, except a request open without its passkey linked", () => {
        expect(describeRecoveryError(new RecoveryNotFinishedError(ACCOUNT, 10, PUBLIC_KEY)).stored).toBe(false);
        expect(describeRecoveryError(new AccountNotOnNetworkError(ACCOUNT, 10, PUBLIC_KEY)).stored).toBe(false);
        expect(describeRecoveryError(new RecoveryListIncompleteError(ACCOUNT)).stored).toBe(false);
        expect(
            describeRecoveryError({
                name: 'RecoveryPasskeyNotLinkedError',
                requestId: REQUEST_ID,
                account: ACCOUNT,
                credentialId: 'cred-2',
                cause: null,
            })
        ).toEqual({
            kind: 'passkey-not-linked',
            requestId: REQUEST_ID,
            account: ACCOUNT,
            credentialId: 'cred-2',
            retry: { kind: 'no' },
            stored: true,
        });
    });
});

describe('across the provider', () => {
    it.each([
        ['passes later', 'APPROVE_CEREMONY', 'quota_exceeded', -32005],
        ['passes soon', 'GET_CEREMONY', 'chain_unreachable', -32002],
        ['names a request the backend does not hold', 'GET_CEREMONY', 'ceremony_not_found', -32001],
        ['needs the request changed', 'SUBMIT_ADMIN_BATCH', 'expiry_out_of_range', -32000],
        ['will not pass', 'APPROVE_CEREMONY', 'ceremony_expired', -32603],
    ] as const)(
        'carries a numeric code for an error that %s, and what a screen needs as data',
        (_, route, code, rpc) => {
            const error = recoveryBackendError(route, code, 409, 'detail');

            expect(crossed(error)).toMatchObject({
                code: rpc,
                message: error.message,
                data: { code, status: 409, detail: 'detail', retry: error.retry, stored: error.stored },
            });
        }
    );

    it('never carries the HTTP client error it was read from, which holds the headers and the raw body', () => {
        const cause = {
            config: { headers: { 'x-api-key': 'secret' } },
            response: { data: '<html>secret page</html>' },
        };
        const error = new RecoveryBackendError({
            code: 'gateway',
            status: 502,
            detail: null,
            route: 'GET_CEREMONY',
            retry: { kind: 'soon', afterMs: 2_000 },
            stored: false,
            cause,
        });

        expect(JSON.stringify(crossed(error))).not.toMatch(/secret/);
        expect(error.cause).toBe(cause);
    });

    it.each([
        [
            'a recovery that has not executed',
            new RecoveryNotFinishedError(ACCOUNT, 10, PUBLIC_KEY),
            { kind: 'recovery-not-finished', account: ACCOUNT, chainId: 10, retry: { kind: 'later' } },
        ],
        [
            'an account not deployed on the network',
            new AccountNotOnNetworkError(ACCOUNT, 8453, PUBLIC_KEY),
            { kind: 'account-not-on-network', account: ACCOUNT, chainId: 8453, retry: { kind: 'after-fix' } },
        ],
        [
            'a request list that could not be read in full',
            new RecoveryListIncompleteError(ACCOUNT),
            { kind: 'list-incomplete', account: ACCOUNT },
        ],
        [
            'a request open with a passkey not linked',
            new RecoveryPasskeyNotLinkedError(
                { requestId: REQUEST_ID, account: ACCOUNT, credentialId: 'cred-2', publicKey: PUBLIC_KEY },
                recoveryBackendError('ADD_ACCOUNT_PASSKEY', 'network', null, null)
            ),
            {
                kind: 'passkey-not-linked',
                requestId: REQUEST_ID,
                account: ACCOUNT,
                credentialId: 'cred-2',
                stored: true,
                retry: { kind: 'soon', afterMs: 1_000 },
            },
        ],
        [
            'a guardian id the backend answered that does not hash from its fields',
            new RecoveryConfigMismatchError(ACCOUNT, 10, 'recovery-id'),
            { kind: 'config-mismatch', account: ACCOUNT, chainId: 10, mismatch: 'recovery-id', stored: false },
        ],
        [
            'a manager on chain holding other guardians than the backend answered',
            new RecoveryConfigMismatchError(ACCOUNT, 8453, 'chain'),
            { kind: 'config-mismatch', account: ACCOUNT, chainId: 8453, mismatch: 'chain', stored: false },
        ],
        [
            'a repair stopped after its first group by the backend, by what stopped it, as kept',
            new RecoverySyncIncompleteError(
                [{ batchId: REQUEST_ID, chainIds: [10], chains: [{ chainId: 10, status: 'PENDING', txHash: null }] }],
                recoveryBackendError('SUBMIT_ADMIN_BATCH', 'expiry_out_of_range', 400, null)
            ),
            // The first group's batch was relayed, though the refusal that stopped the second kept nothing.
            { kind: 'device-clock-wrong', retry: { kind: 'after-fix' }, stored: true },
        ],
    ])("describes core's own error for %s the same before and after it crossed", (_, error, expected) => {
        const described = describeRecoveryError(error);

        expect(described).toMatchObject(expected);
        expect(describeRecoveryError(crossed(error))).toEqual(described);
    });

    it('reads an error wrapped as the cause of another, as a library wraps a provider error', () => {
        const error = recoveryBackendError('APPROVE_CEREMONY', 'ceremony_expired', 410, null);
        const wrapped = new Error('An internal error was received.', { cause: crossed(error) });

        expect(describeRecoveryError(wrapped)).toEqual(describeRecoveryError(error));
    });
});

describe('a signed change refused for its expiry', () => {
    // The device sets a change's expiry from its own clock, minutes ahead; the backend refuses one
    // outside its window, so a wrong clock is the cause on this side.
    it('says the device clock is probably wrong, not that the service rejected the change', () => {
        const error = recoveryBackendError('SUBMIT_ADMIN_BATCH', 'expiry_out_of_range', 400, null);

        expect(describeRecoveryError(error)).toEqual({
            kind: 'device-clock-wrong',
            retry: { kind: 'after-fix' },
            stored: false,
        });
        expect(describeRecoveryError(crossed(error))).toEqual(describeRecoveryError(error));
    });
});

describe('a repair that stopped part way', () => {
    it('carries the batches already relayed, with their ids and networks, across the provider', () => {
        const sent = [
            {
                batchId: REQUEST_ID,
                chainIds: [10, 8453],
                chains: [
                    { chainId: 10, status: 'PENDING' as const, txHash: null },
                    { chainId: 8453, status: 'PENDING' as const, txHash: null },
                ],
            },
        ];
        const error = new RecoverySyncIncompleteError(
            sent,
            recoveryBackendError('SUBMIT_ADMIN_BATCH', 'quota_exceeded', 429, 'account')
        );

        expect(error.sent).toEqual(sent);
        expect(crossed(error)).toMatchObject({
            code: -32005,
            data: { name: 'RecoverySyncIncompleteError', sent, cause: { code: 'quota_exceeded', detail: 'account' } },
        });
    });

    it('keeps the code of a refusal that is not a backend error, such as a signature the user declined', () => {
        const declined = Object.assign(new Error('User rejected the request'), { code: 4001 });

        expect(new RecoverySyncIncompleteError([], declined).code).toBe(4001);
    });

    const FIRST_GROUP = {
        batchId: REQUEST_ID,
        chainIds: [10],
        chains: [{ chainId: 10, status: 'PENDING' as const, txHash: null }],
    };

    it('is described as kept when the user declined the second signature after the first group was relayed', () => {
        const declined = Object.assign(new Error('User rejected the request'), { code: 4001 });
        const error = new RecoverySyncIncompleteError([FIRST_GROUP], declined);

        expect(describeRecoveryError(error)).toEqual({ kind: 'unknown', retry: { kind: 'no' }, stored: true });
        expect(describeRecoveryError(crossed(error))).toEqual(describeRecoveryError(error));
    });

    it('is described as kept from the JSON-RPC error an app gets, whose data names it and lists what was sent', () => {
        const rejection = {
            code: 4001,
            message: 'Repaired 1 group of networks, then stopped: User rejected the request',
            data: { name: 'RecoverySyncIncompleteError', sent: [FIRST_GROUP], cause: null },
        };

        expect(describeRecoveryError(rejection)).toMatchObject({ stored: true });
    });

    it('is described as kept after a relayed group even when what stopped it says nothing was kept', () => {
        const refusal = recoveryBackendError('SUBMIT_ADMIN_BATCH', 'quota_exceeded', 429, 'workspace');
        const error = new RecoverySyncIncompleteError([FIRST_GROUP], refusal);

        expect(refusal.stored).toBe(false);
        expect(describeRecoveryError(error)).toEqual({
            kind: 'daily-limit',
            bucket: 'workspace',
            retry: { kind: 'later' },
            stored: true,
        });
        expect(describeRecoveryError(crossed(error))).toEqual(describeRecoveryError(error));
    });

    it('is described by what stopped it alone when nothing was relayed before the stop', () => {
        const refusal = recoveryBackendError('SUBMIT_ADMIN_BATCH', 'quota_exceeded', 429, 'workspace');
        const error = new RecoverySyncIncompleteError([], refusal);

        expect(describeRecoveryError(error)).toEqual(describeRecoveryError(refusal));
        expect(describeRecoveryError(crossed(error))).toEqual(describeRecoveryError(refusal));
    });
});

describe('isFinalRecoveryError', () => {
    it.each<[label: string, error: unknown, final: boolean]>([
        ['an answer that will not pass', recoveryBackendError('GET_CEREMONY', 'ceremony_not_found', 404, null), true],
        [
            'an answer that needs the request changed',
            recoveryBackendError('GET_CEREMONY', 'invalid_request', 400, null),
            true,
        ],
        ['an answer that passes soon', recoveryBackendError('GET_CEREMONY', 'chain_unreachable', 503, null), false],
        ['an answer that passes later', recoveryBackendError('GET_CEREMONY', 'quota_exceeded', 429, null), false],
        ['an internal error on a read', recoveryBackendError('GET_CEREMONY', 'internal_error', 500, null), false],
        ['no answer at all', recoveryBackendError('GET_CEREMONY', 'unknown', null, null), false],
        ['an error that is no recovery error', new Error('boom'), false],
        ['nothing', undefined, false],
    ])(
        'tells a poller to stop for good only for %s that answers the same however often it is asked',
        (_, error, final) => {
            expect(isFinalRecoveryError(error)).toBe(final);
            expect(isFinalRecoveryError(crossed(error))).toBe(final);
        }
    );
});

describe('describeRecoveryError on anything', () => {
    it('always answers a kind from the closed set, with a retry and a stored', () => {
        fc.assert(
            fc.property(
                fc.oneof(
                    fc.anything(),
                    fc.record({ code: fc.integer(), message: fc.string(), data: fc.anything() }),
                    fc.record({
                        code: fc.integer(),
                        data: fc.record({ code: fc.string(), retry: fc.anything(), stored: fc.anything() }),
                    }),
                    fc.record({
                        name: fc.constantFrom('RecoveryPasskeyNotLinkedError', 'RecoveryNotFinishedError'),
                        account: fc.anything(),
                    })
                ),
                (value) => {
                    const described = describeRecoveryError(value);

                    expect(described).toBeDefined();
                    expect(KINDS).toContain(described.kind);
                    expect(['no', 'later', 'soon', 'after-fix']).toContain(described.retry.kind);
                    expect([true, false, null]).toContain(described.stored);
                }
            )
        );
    });

    it('answers unknown for an error that is not a recovery error', () => {
        expect(describeRecoveryError(new Error('boom'))).toEqual({
            kind: 'unknown',
            retry: { kind: 'no' },
            stored: null,
        });
    });
});
