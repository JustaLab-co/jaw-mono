import type { Address, Hex } from 'viem';
import {
    isRecoveryBackendCode,
    isRecoveryBackendError,
    isRecoveryRetry,
    type RecoveryBackendCode,
    type RecoveryRetry,
} from '../errors/recoveryBackendError.js';

/**
 * What went wrong in a recovery, in words a screen turns into a sentence:
 * - `request-expired`: the request ran out before it collected its approvals.
 * - `request-closed`: the request already has its approvals and takes no more.
 * - `request-not-found`: no such request, or none of this account's.
 * - `not-a-guardian`: the approver is not one of the account's guardians.
 * - `invalid-approval`: the approval's signature did not check out.
 * - `already-approved-held`: the approval is recorded, and a daily limit holds
 *   the request; sending any approval again queues it once the limit allows.
 * - `daily-limit`: a daily limit refused the request; nothing was kept.
 * - `busy`: the service is busy; trying again soon may pass.
 * - `no-connection`: the service could not be reached.
 * - `network-down`: a blockchain network the request needs did not answer.
 * - `network-off`: recovery is switched off on a network.
 * - `network-unsupported`: recovery does not run on a network.
 * - `not-set-up`: recovery is not set up for the account.
 * - `guardians-insufficient`: the account needs more approvals than it has guardians.
 * - `already-owner`: the new key already owns the account.
 * - `already-exists`: the same request or change was already sent.
 * - `cancel-already-queued`: a cancel of this request is already on its way.
 * - `nothing-to-cancel`: a network holds nothing to cancel.
 * - `change-not-found`: no such recovery change.
 * - `change-rejected`: a network refused the change when it was tried there.
 * - `too-large`: the request is larger than the service takes.
 * - `rejected-by-wallet-service`: the service refused the request as it was sent.
 * - `app-not-allowed`: the app's key or origin is not allowed to do this.
 * - `service-unavailable`: recovery is not available right now on the service's side.
 * - `account-not-found`: the wallet service holds no account at that address.
 * - `passkey-in-use`: the passkey is already registered to another account.
 * - `recovery-not-finished`: the new passkey is not an owner yet on that network.
 * - `account-not-on-network`: the account is not deployed on that network.
 * - `list-incomplete`: not every recovery request of the account could be read.
 * - `passkey-not-linked`: the request is open, but the new passkey is not linked to the account.
 * - `device-clock-wrong`: the service refused a signed change for an expiry out of its window. The
 *   change's expiry is set from this device's clock a few minutes ahead, so the clock is probably wrong.
 * - `config-mismatch`: the guardians the service answered for a network are not the ones that
 *   network holds; nothing was planned or signed from that answer.
 * - `unknown`: anything else.
 */
export type RecoveryErrorKind =
    | 'request-expired'
    | 'request-closed'
    | 'request-not-found'
    | 'not-a-guardian'
    | 'invalid-approval'
    | 'already-approved-held'
    | 'daily-limit'
    | 'busy'
    | 'no-connection'
    | 'network-down'
    | 'network-off'
    | 'network-unsupported'
    | 'not-set-up'
    | 'guardians-insufficient'
    | 'already-owner'
    | 'already-exists'
    | 'cancel-already-queued'
    | 'nothing-to-cancel'
    | 'change-not-found'
    | 'change-rejected'
    | 'too-large'
    | 'rejected-by-wallet-service'
    | 'app-not-allowed'
    | 'service-unavailable'
    | 'account-not-found'
    | 'passkey-in-use'
    | 'recovery-not-finished'
    | 'account-not-on-network'
    | 'list-incomplete'
    | 'passkey-not-linked'
    | 'device-clock-wrong'
    | 'config-mismatch'
    | 'unknown';

/** The daily limit a request ran into. */
export type RecoveryQuotaBucket = 'account' | 'source' | 'workspace' | 'ceremonies';

/**
 * A recovery error as a screen reads it: the `kind`, whether and when trying
 * again can help, whether anything was kept, and the fields its sentence
 * needs.
 */
export type RecoveryErrorDescription = {
    /** Whether and when the same request can pass */
    retry: RecoveryRetry;
    /** true: the work was kept despite the error; false: nothing was; null: it cannot be told */
    stored: boolean | null;
} & (
    | {
          kind: Exclude<
              RecoveryErrorKind,
              | 'network-down'
              | 'network-off'
              | 'network-unsupported'
              | 'daily-limit'
              | 'already-approved-held'
              | 'cancel-already-queued'
              | 'nothing-to-cancel'
              | 'change-rejected'
              | 'recovery-not-finished'
              | 'account-not-on-network'
              | 'list-incomplete'
              | 'passkey-not-linked'
              | 'config-mismatch'
          >;
      }
    /** The networks that did not answer, when the service named them */
    | { kind: 'network-down'; chainIds: number[] }
    | { kind: 'network-off' | 'network-unsupported'; chainId: number | null }
    | { kind: 'daily-limit' | 'already-approved-held'; bucket: RecoveryQuotaBucket | null }
    /** The batch already on its way, when the service named it */
    | { kind: 'cancel-already-queued'; batchId: Hex | null }
    /** The first network that holds nothing to cancel, and why, as the service named them */
    | { kind: 'nothing-to-cancel'; chainId: number | null; reason: string | null }
    /** The network that refused the change and the contract error it gave, as the service named them */
    | { kind: 'change-rejected'; chainId: number | null; reason: string | null }
    | { kind: 'recovery-not-finished' | 'account-not-on-network'; account: Address; chainId: number }
    | { kind: 'list-incomplete'; account: Address }
    | { kind: 'passkey-not-linked'; requestId: Hex; account: Address; credentialId: string }
    /** The account, the network whose config does not check out, and which check failed */
    | { kind: 'config-mismatch'; account: Address; chainId: number; mismatch: 'recovery-id' | 'chain' }
);

const NO: RecoveryRetry = { kind: 'no' };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function chainIdOf(text: string | null): number | null {
    const id = text === null ? NaN : Number(text.trim().split(' ')[0]);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function bucketOf(detail: string | null): RecoveryQuotaBucket | null {
    return detail === 'account' || detail === 'source' || detail === 'workspace' || detail === 'ceremonies'
        ? detail
        : null;
}

/** The description of a backend code: the exhaustive switch the build checks. */
function describeCode(
    code: RecoveryBackendCode,
    detail: string | null,
    retry: RecoveryRetry,
    stored: boolean | null
): RecoveryErrorDescription {
    const base = { retry, stored };
    switch (code) {
        case 'ceremony_expired':
            return { ...base, kind: 'request-expired' };
        case 'ceremony_not_collecting':
            return { ...base, kind: 'request-closed' };
        case 'ceremony_not_found':
        case 'request_not_found':
            return { ...base, kind: 'request-not-found' };
        case 'not_a_guardian':
            return { ...base, kind: 'not-a-guardian' };
        case 'invalid_proof':
            return { ...base, kind: 'invalid-approval' };
        case 'quota_exceeded':
            return {
                ...base,
                kind: stored === true ? 'already-approved-held' : 'daily-limit',
                bucket: bucketOf(detail),
            };
        case 'quota_busy':
        case 'database_unavailable':
            return { ...base, kind: 'busy' };
        case 'network':
        case 'timeout':
        case 'gateway':
            return { ...base, kind: 'no-connection' };
        case 'chain_unreachable':
            return {
                ...base,
                kind: 'network-down',
                chainIds:
                    detail !== null && /^\d+(,\d+)*$/.test(detail.trim())
                        ? detail.trim().split(',').map(Number).filter(Number.isSafeInteger)
                        : [],
            };
        case 'chain_disabled':
            return { ...base, kind: 'network-off', chainId: chainIdOf(detail) };
        case 'chain_not_supported':
            return { ...base, kind: 'network-unsupported', chainId: chainIdOf(detail) };
        case 'account_not_enrolled':
            return { ...base, kind: 'not-set-up' };
        case 'unrecoverable_config':
            return { ...base, kind: 'guardians-insufficient' };
        case 'subject_already_owner':
            return { ...base, kind: 'already-owner' };
        case 'ceremony_exists':
        case 'batch_exists':
        case 'salt_used':
            return { ...base, kind: 'already-exists' };
        case 'cancel_already_queued':
            return {
                ...base,
                kind: 'cancel-already-queued',
                batchId: detail !== null && /^0x[0-9a-fA-F]{64}$/.test(detail.trim()) ? (detail.trim() as Hex) : null,
            };
        case 'request_not_pending':
            return {
                ...base,
                kind: 'nothing-to-cancel',
                chainId: chainIdOf(detail),
                reason: detail?.trim().split(' ')[1] ?? null,
            };
        case 'batch_not_found':
            return { ...base, kind: 'change-not-found' };
        case 'admin_batch_rejected':
            return {
                ...base,
                kind: 'change-rejected',
                chainId: chainIdOf(detail),
                reason: detail?.trim().split(' ')[1] ?? null,
            };
        case 'payload_too_large':
            return { ...base, kind: 'too-large' };
        case 'invalid_request':
        case 'bad_request':
        case 'not_found':
        case 'unsupported_media_type':
        case 'request_rejected':
        case 'invalid_subject':
        case 'invalid_admin_op':
        case 'cancel_not_solo':
        case 'invalid_owner_bytes':
        case 'invalid_public_key':
            return { ...base, kind: 'rejected-by-wallet-service' };
        case 'expiry_out_of_range':
            return { ...base, kind: 'device-clock-wrong' };
        case 'api_key_required':
        case 'api_key_invalid':
        case 'api_key_not_found':
        case 'origin_not_allowed':
        case 'keyless_origin_refused':
        case 'access_refused':
            return { ...base, kind: 'app-not-allowed' };
        case 'relayer_not_configured':
        case 'api_key_service_unavailable':
        case 'keyless_origin_unavailable':
            return { ...base, kind: 'service-unavailable' };
        case 'account_not_found':
            return { ...base, kind: 'account-not-found' };
        case 'passkey_already_registered':
            return { ...base, kind: 'passkey-in-use' };
        case 'internal_error':
        case 'unknown':
            return { ...base, kind: 'unknown' };
        default: {
            const undescribed: never = code;
            return undescribed;
        }
    }
}

/** The fields of a `RecoveryBackendError`, or of its `data` once it crossed the provider. */
function describeBackendFields(fields: Record<string, unknown>): RecoveryErrorDescription | undefined {
    if (!isRecoveryBackendCode(fields.code)) return undefined;
    const detail = typeof fields.detail === 'string' ? fields.detail : null;
    const stored = typeof fields.stored === 'boolean' ? fields.stored : null;
    return describeCode(fields.code, detail, isRecoveryRetry(fields.retry) ? fields.retry : NO, stored);
}

const isAddress = (value: unknown): value is Address => typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);
const isHex = (value: unknown): value is Hex => typeof value === 'string' && /^0x[0-9a-fA-F]*$/.test(value);

/** One of core's own recovery errors, by its name and fields, as thrown or as it crossed the provider. */
function describeNamed(fields: Record<string, unknown>): RecoveryErrorDescription | undefined {
    switch (fields.name) {
        case 'RecoveryNotFinishedError':
        case 'AccountNotOnNetworkError': {
            const { account, chainId } = fields;
            if (!isAddress(account) || typeof chainId !== 'number') return undefined;
            return fields.name === 'AccountNotOnNetworkError'
                ? { kind: 'account-not-on-network', account, chainId, retry: { kind: 'after-fix' }, stored: false }
                : { kind: 'recovery-not-finished', account, chainId, retry: { kind: 'later' }, stored: false };
        }
        case 'RecoveryListIncompleteError':
            return isAddress(fields.account)
                ? { kind: 'list-incomplete', account: fields.account, retry: NO, stored: false }
                : undefined;
        case 'RecoveryConfigMismatchError': {
            const { account, chainId, mismatch } = fields;
            if (!isAddress(account) || typeof chainId !== 'number') return undefined;
            if (mismatch !== 'recovery-id' && mismatch !== 'chain') return undefined;
            return { kind: 'config-mismatch', account, chainId, mismatch, retry: NO, stored: false };
        }
        case 'RecoverySyncIncompleteError': {
            // What stopped the repair, thrown or as its `data` carries it; the batches before it are in `sent`.
            const { cause, sent } = fields;
            const stopped = isRecord(cause)
                ? ((isRecoveryRetry(cause.retry) ? describeBackendFields(cause) : undefined) ?? describeOne(cause))
                : undefined;
            if (!Array.isArray(sent) || sent.length === 0) return stopped;
            // A batch relayed before the stop is kept, whatever stopped the ones after it.
            return stopped ? { ...stopped, stored: true } : { kind: 'unknown', retry: NO, stored: true };
        }
        case 'RecoveryPasskeyNotLinkedError': {
            const { requestId, account, credentialId } = fields;
            if (!isHex(requestId) || !isAddress(account) || typeof credentialId !== 'string') return undefined;
            const link = isRecord(fields.cause) ? describeBackendFields(fields.cause) : undefined;
            // The request is open whatever became of the link.
            return {
                kind: 'passkey-not-linked',
                requestId,
                account,
                credentialId,
                retry: link?.retry ?? NO,
                stored: true,
            };
        }
        default:
            return undefined;
    }
}

function describeOne(error: unknown): RecoveryErrorDescription | undefined {
    if (!isRecord(error)) return undefined;
    const fields = error;
    if (isRecoveryBackendError(error)) return describeBackendFields(fields);

    const named = describeNamed(fields);
    if (named) return named;

    // A JSON-RPC error that crossed the provider: what to read is in `data`,
    // or in `data.originalError` for an error that carried no numeric code.
    const data = isRecord(fields.data) ? fields.data : undefined;
    if (data) {
        const backend = isRecoveryRetry(data.retry) ? describeBackendFields(data) : undefined;
        if (backend) return backend;
        const crossed =
            describeNamed(data) ?? (isRecord(data.originalError) ? describeNamed(data.originalError) : undefined);
        if (crossed) return crossed;
    }
    return undefined;
}

/**
 * What a recovery error means, for a screen to turn into a sentence: a `kind`
 * from a closed set, whether and when trying again can help, whether the
 * work was kept, and the fields the sentence needs (the network, the daily
 * limit, the batch on its way).
 *
 * Takes a `RecoveryBackendError`; core's own `RecoveryNotFinishedError`,
 * `AccountNotOnNetworkError`, `RecoveryListIncompleteError`,
 * `RecoveryPasskeyNotLinkedError` and `RecoveryConfigMismatchError`; a
 * `RecoverySyncIncompleteError`, described by what stopped it and kept
 * (`stored` true) when it relayed a batch first; and any of
 * them as a JSON-RPC error after
 * it crossed the provider (read from its `data`), or wrapped as the `cause`
 * of another error, so the keys popup and the app describe the same failure
 * the same way. Anything else is `unknown`. Pure, and never throws.
 */
export function describeRecoveryError(error: unknown): RecoveryErrorDescription {
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth++) {
        const described = describeOne(current);
        if (described) return described;
        current = isRecord(current) ? current.cause : undefined;
    }
    return { kind: 'unknown', retry: NO, stored: null };
}
