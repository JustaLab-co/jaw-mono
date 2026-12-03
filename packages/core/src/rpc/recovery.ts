import {
    createPublicClient,
    encodeAbiParameters,
    encodeFunctionData,
    encodePacked,
    getAddress,
    hexToBigInt,
    isHex,
    keccak256,
    pad,
    size,
    slice,
    toHex,
    zeroAddress,
    type Address,
    type Hex,
    type TypedDataDefinition,
} from 'viem';
import * as P256 from 'ox/P256';
import { JAW_RPC_URL, RECOVERY_MANAGER_ADDRESS, SIGNATURE_RECOVERY_PROVIDER_ADDRESS } from '../constants.js';
import { abi as justanAccountAbi } from '../account/toJustanAccount.js';
import { restCall } from '../api/index.js';
import { standardErrorCodes } from '../errors/constants.js';
import { standardErrors } from '../errors/errors.js';
import { RecoveryBackendError } from '../errors/recoveryBackendError.js';
import { jawHttp } from '../utils/jawHttp.js';
import type { RequestArguments } from '../provider/index.js';
import type { RequestCapabilities } from './permissions.js';
import { isHexString, isRecord, optionalHexAddress, requireHexBytes32, requireParamsObject } from './paramUtils.js';
import { RECOVERY_MANAGER_ABI } from './recoveryAbi.js';
import { recoveryCall } from './recoveryBackend.js';

/**
 * How long a signed config batch stays submittable, in seconds. The backend
 * refuses a config batch whose expiry is more than 15 minutes ahead.
 */
export const DEFAULT_RECOVERY_ADMIN_EXPIRY_SECONDS = 600;

/**
 * How long a signed cancel stays submittable, in seconds: a day less ten
 * minutes. The backend refuses a cancel whose expiry is more than a day after
 * its own clock, so the ten minutes absorb a client clock running ahead of it.
 * A cancel races a hostile request, so it may wait for a network to take it.
 */
export const DEFAULT_RECOVERY_CANCEL_EXPIRY_SECONDS = 85_800;

/** The most ops the backend accepts in one admin batch. */
export const MAX_RECOVERY_ADMIN_OPS = 16;

/** The most networks the backend relays one admin batch to. */
export const MAX_RECOVERY_ADMIN_CHAINS = 32;

/**
 * The most ceremony list pages `listAllCeremonies` reads. A page holds at most
 * 50 ceremonies, so this is room for 1,000; past it the read fails rather than
 * follow a server that never stops paging.
 */
export const MAX_CEREMONY_LIST_PAGES = 20;

/**
 * The furthest ahead, in seconds, the expiry of an approval a guardian signs
 * may be: 31 days. The backend gives a ceremony 30 days from its creation, so
 * an expiry beyond this did not come from a ceremony it opened.
 */
export const MAX_RECOVERY_APPROVAL_EXPIRY_SECONDS = 2_678_400;

/**
 * `IRecoveryManager.AdminOpType`, in the Solidity enum order
 */
export const AdminOpType = {
    ADD_RECOVERY: 0,
    REMOVE_RECOVERY: 1,
    SET_THRESHOLD: 2,
    CANCEL_REQUEST: 3,
} as const;
export type AdminOpType = (typeof AdminOpType)[keyof typeof AdminOpType];

/**
 * One admin operation inside a signed `RecoveryAdmin` batch
 */
export type AdminOp = {
    /** The op type (see AdminOpType) */
    opType: AdminOpType;
    /** The op payload, abi-encoded as the manager decodes it */
    data: Hex;
};

/**
 * A recovery method registered for an account, as the manager holds it
 */
export type RecoveryMethod = {
    /** keccak256(abi.encode(account, provider, commitment)) */
    recoveryId: Hex;
    /** The recovery provider contract that verifies this method's proofs */
    provider: Address;
    /** What the provider verifies against: a 32-byte padded address or a 64-byte passkey public key */
    commitment: Hex;
    /** Seconds between a recovery request and its execution */
    delay: number;
    /**
     * Whether `provider` is `SIGNATURE_RECOVERY_PROVIDER_ADDRESS`, the only
     * verifier this SDK adds or approves for. A method with any other provider
     * is shown and can be removed, but a change never adds or keeps one.
     */
    recognized: boolean;
};

/**
 * The account's recovery state on a chain that answered the backend's read
 */
export type ReachableRecoveryChainConfig = {
    chainId: number;
    status: 'OK';
    /** Whether the account has code on this chain */
    deployed: boolean;
    /** Whether the recovery manager is an owner of the account */
    enrolled: boolean;
    /** The approvals a recovery request needs, as the manager reports it: 1 when never set */
    threshold: number;
    /** The methods the manager holds for the account */
    recoveries: RecoveryMethod[];
};

/**
 * A chain that did not answer the backend's read: nothing about the account
 * there is known, not even whether it is deployed
 */
export type UnreachableRecoveryChainConfig = {
    chainId: number;
    status: 'UNREACHABLE';
    deployed: null;
    enrolled: null;
    threshold: null;
    recoveries: null;
};

/**
 * The account's recovery state on one chain, read from the chain by the
 * backend. Narrow on `status` before reading the other fields.
 */
export type RecoveryChainConfig = ReachableRecoveryChainConfig | UnreachableRecoveryChainConfig;

/**
 * Response from the configs read: one entry per recovery-supported chain
 */
export type RecoveryConfigResponse = {
    chains: RecoveryChainConfig[];
};

/**
 * A recovery method to register
 */
export type RecoveryMethodInput = {
    /** A 32-byte padded address or a 64-byte passkey public key (see toOwnerBytes) */
    commitment: Hex;
    /** Seconds between a recovery request and its execution */
    delay: number;
    /**
     * The provider that verifies this method. Only
     * `SIGNATURE_RECOVERY_PROVIDER_ADDRESS` is accepted, and it is the default.
     */
    provider?: Address;
};

/**
 * The desired recovery configuration: the end state, not the edits
 */
export type RecoveryConfig = {
    recoveries: RecoveryMethodInput[];
    /** Approvals a recovery needs, between 1 and the number of methods */
    threshold: number;
};

/**
 * Status of a relayer job on one chain. `NOT_DELIVERED`: a cancel that expired
 * before it was sent, so the request it targets was not stopped there.
 * `DISABLED`: recovery is switched off on that chain; the job waits there
 * until it is on again or the batch expires.
 */
export type AdminBatchStatus =
    | 'PENDING'
    | 'CLAIMED'
    | 'SUBMITTED'
    | 'COMPLETED'
    | 'SKIPPED'
    | 'EXPIRED'
    | 'DEAD'
    | 'NOT_DELIVERED'
    | 'DISABLED';

export type AdminBatchChain = {
    chainId: number;
    status: AdminBatchStatus;
    /** The transaction hash once the job landed, else null */
    txHash: Hex | null;
};

/**
 * A submitted admin batch and the status of its job on every chain it was queued on
 */
export type AdminBatch = {
    /** keccak256(abi.encodePacked(account, salt)) */
    id: Hex;
    /** The signed expiry, ISO 8601 */
    expiry: string;
    chains: AdminBatchChain[];
};

/**
 * Request to submit a signed admin batch
 */
export type SubmitAdminBatchRequest = {
    account: Address;
    /** The signed ops, in signing order */
    ops: AdminOp[];
    /** The signed salt; with the account it identifies the batch */
    salt: Hex;
    /** The signed expiry, unix seconds */
    expiry: number;
    /** The signing owner: 32 bytes (padded address) or 64 bytes (passkey x, y) */
    ownerBytes: Hex;
    /** The owner signature over the batch, as the account verifies it */
    proof: Hex;
    /** The chains the batch is executed on */
    chainIds: number[];
};

/**
 * Status of a ceremony on one chain:
 * - `COLLECTING`: approvals are still short of the threshold; nothing is queued.
 * - `QUEUE_BLOCKED`: the threshold was reached but a daily job quota refused to
 *   queue the request; sending any approval again queues it once the quota allows.
 * - `NOT_INCLUDED`: the chain was enrolled after the request was queued on the
 *   others; this ceremony never reaches it.
 * - `PENDING`: the request job is queued or in flight.
 * - `REQUESTED`: the request landed and waits out its delay.
 * - `EXECUTED`: the new owner is registered there.
 * - `CANCELLED`: the owner's cancel landed there.
 * - `CANCEL_NOT_DELIVERED`: the owner's cancel ended there without landing. The
 *   request is pending there, or still may be, and anyone can execute it once
 *   its delay passes; the owner signs a new cancel.
 * - `EXPIRED`: the proofs or the ceremony expired before the request landed.
 * - `FAILED`: a job died there.
 * - `SKIPPED`: a job found nothing to do there.
 * - `DISABLED`: recovery is switched off on that chain; nothing there moves
 *   until it is on again.
 */
export type CeremonyChainStatus =
    | 'COLLECTING'
    | 'QUEUE_BLOCKED'
    | 'NOT_INCLUDED'
    | 'PENDING'
    | 'REQUESTED'
    | 'EXECUTED'
    | 'CANCELLED'
    | 'CANCEL_NOT_DELIVERED'
    | 'EXPIRED'
    | 'FAILED'
    | 'SKIPPED'
    | 'DISABLED';

export type CeremonyGuardian = RecoveryMethod & {
    /** When this guardian's approval verified, ISO 8601; null when it has not approved */
    approvedAt: string | null;
};

export type CeremonyChain = {
    chainId: number;
    status: CeremonyChainStatus;
    /** When the execution is due, ISO 8601, once the request landed; else null */
    executeAt: string | null;
    requestTxHash: Hex | null;
    executeTxHash: Hex | null;
    /**
     * For `QUEUE_BLOCKED`, the error the approval that reached the threshold was
     * refused with (`quota_exceeded: account`, `quota_exceeded: source` or
     * `quota_exceeded: workspace`); else null
     */
    reason: string | null;
};

/**
 * A recovery ceremony: the signed tuple, the guardians and the state per chain
 */
export type Ceremony = {
    /** keccak256(abi.encode(account, subject, salt)): the request id on every chain */
    requestId: Hex;
    account: Address;
    /** The new owner the guardians approve: 32 bytes (padded address) or 64 bytes (passkey x, y) */
    subject: Hex;
    salt: Hex;
    /** The expiry every guardian signs over, ISO 8601 */
    expiry: string;
    /** When the recovering user opened the request, ISO 8601 */
    createdAt: string;
    /**
     * The chain the guardians and the threshold are read from: the lowest
     * enrolled chain when the ceremony was created
     */
    configChainId: number;
    /** Approvals the request needs, read from `configChainId`; null when that chain did not answer */
    threshold: number | null;
    /** Verified approvals from guardians still registered on `configChainId`; null when that chain did not answer */
    collected: number | null;
    /** The guardians registered on `configChainId`; null when that chain did not answer */
    guardians: CeremonyGuardian[] | null;
    /** The ceremony on every enrolled chain; while the chains do not answer, only those with jobs and `configChainId` */
    chains: CeremonyChain[];
};

/**
 * One entry of the ceremony list: the ceremony without its salt and guardians
 */
export type CeremonyListEntry = Pick<Ceremony, 'requestId' | 'account' | 'subject' | 'expiry' | 'createdAt' | 'chains'>;

/**
 * One page of the ceremony list
 */
export type CeremonyListResponse = {
    /** The account's ceremonies that pass the filters, newest first, at most 50; a filtered page may hold fewer while `nextCursor` is set */
    ceremonies: CeremonyListEntry[];
    /** Pass as `before`, with the same filters, for the next page; null on the last page */
    nextCursor: string | null;
};

/**
 * Filters for the ceremony list. They combine.
 */
export type CeremonyListFilter = {
    /** true keeps the ceremonies executed on at least one chain, false the others */
    executed?: boolean;
    /**
     * true keeps the ceremonies COLLECTING, QUEUE_BLOCKED, PENDING, REQUESTED,
     * DISABLED or CANCEL_NOT_DELIVERED on at least one chain, false the others
     */
    pending?: boolean;
    /** Keeps the ceremonies that would install this new owner: 32 bytes (padded address) or 64 bytes (passkey x, y) */
    subject?: Hex;
};

export type CreateCeremonyRequest = {
    account: Address;
    /** The new owner: 32 bytes (padded address) or 64 bytes (passkey x, y) */
    subject: Hex;
    /** A fresh salt; with the account and subject it identifies the request */
    salt: Hex;
};

/**
 * The ceremony as created: the tuple every guardian signs over
 */
export type CreatedCeremony = Pick<Ceremony, 'requestId' | 'account' | 'subject' | 'salt' | 'expiry'>;

export type ApproveCeremonyRequest = {
    /** The approving guardian, as the recovery manager registered it */
    recoveryId: Hex;
    /** The guardian's proof over the request, as its provider verifies it */
    proof: Hex;
};

export type CeremonyApproval = {
    collected: number;
    threshold: number;
    /** True when this approval queued the request on every chain */
    queued: boolean;
};

/**
 * What Account.startRecovery returns: the request the guardians approve, and
 * the new passkey that becomes an owner once it executes
 */
export type StartedRecovery = CreatedCeremony & {
    credentialId: string;
    /** The new passkey's public key: the request's subject */
    publicKey: Hex;
};

/**
 * A guardian that signs with a wallet or a server key. A viem LocalAccount fits.
 */
export type RecoveryGuardianSigner = {
    address: Address;
    signTypedData: (typedData: TypedDataDefinition<typeof RECOVER_TYPES, 'Recover'>) => Promise<Hex>;
};

/**
 * The parameters of approveRecovery
 */
export type ApproveRecoveryParams = {
    /** The ceremony's request id, from the link the recovering user shared */
    requestId: Hex;
    signer: RecoveryGuardianSigner;
    /** API key for the recovery backend, if the caller has one */
    apiKey?: string;
    /**
     * The ceremony the guardian was shown. When given, it is checked against
     * `requestId` and signed as it is, with no second read; when omitted, the
     * ceremony is read from the backend.
     */
    ceremony?: Ceremony;
};

/**
 * The outcome of Account.setupRecovery and Account.cancelRecovery: one owner
 * signature over a chain-free digest, relayed by JAW. Nothing is sent from the
 * account.
 */
export type RecoverySetupResult = {
    /**
     * Always 'relay': the backend fans the signed batch out to the networks in
     * `chains`; poll `getAdminBatch` with `batchId` until no chain is in flight.
     */
    door: 'relay';
    /** The relayed batch; absent when there was nothing to change, so nothing was signed or sent */
    batchId?: Hex;
    /** One entry per chain the batch was relayed to; empty when nothing was sent */
    chains: AdminBatchChain[];
    /**
     * Set by Account.setupRecovery: the networks the change was not relayed to
     * whose guardians stay as they are, and why; empty when there are none. A
     * `behind` or `out-of-sync` one can be brought into line with
     * `Account.syncRecovery`.
     */
    skipped?: RecoverySkippedNetwork[];
};

/**
 * Why a cancel was not sent to a network of the request:
 * - `not-owner`: this key is not an owner there, so the manager refuses its signature.
 * - `switched-off`: recovery is switched off there, and the backend refuses a
 *   batch that names it; a request there can still execute once its delay passes.
 * - `nothing-to-cancel`: the manager holds no request by this id there and none can still land.
 * - `unreachable`: a read needed to decide did not answer; try again.
 */
export type RecoveryCancelSkipReason = 'not-owner' | 'switched-off' | 'nothing-to-cancel' | 'unreachable';

/** One network of a request, and what Account.cancelRecovery did there. */
export type RecoveryCancelNetwork =
    | { chainId: number; status: 'cancel-requested' }
    | { chainId: number; status: 'skipped'; reason: RecoveryCancelSkipReason };

/**
 * What Account.cancelRecovery returns: the relayed batch, and every network
 * of the request with what was done there.
 */
export type RecoveryCancelResult = RecoverySetupResult & {
    /** Every network of the request, in the order the ceremony lists them */
    networks: RecoveryCancelNetwork[];
};

/**
 * A recovery request as one network's manager holds it (`recoveryRequest`).
 * The manager deletes a request when it executes or is cancelled, so a request
 * that never landed there, executed or was cancelled all read as not pending.
 */
export type RecoveryRequestOnChain = {
    chainId: number;
    /**
     * true: the manager holds the request, and anyone can execute it from
     * `executeAt`, whatever the backend says; false: it holds none by this id;
     * null: the read failed, so nothing is known.
     */
    pending: boolean | null;
    /** When the request becomes executable, ISO 8601; null unless pending */
    executeAt: string | null;
};

/** One request of the account that can still complete, as Account.getRecovery returns it. */
export type PendingRecoveryRequest = CeremonyListEntry & {
    /**
     * Set by Account.getRecovery: the request as each network of `chains`
     * holds it on chain, whatever the backend status there
     */
    onChain?: RecoveryRequestOnChain[];
};

/**
 * What Account.getRecovery returns
 */
export type RecoveryState = {
    /** The recovery config on every recovery-supported chain */
    chains: RecoveryChainConfig[];
    /**
     * The account's requests that can still complete, from every page of the
     * list: collecting approvals, waiting to execute, or with a cancel that did
     * not land, on a chain; newest first
     */
    pending: PendingRecoveryRequest[];
};

/**
 * Request parameters for wallet_setupRecovery
 *
 * The desired end state, as for wallet_grantPermissions: the dApp passes every
 * method and the threshold, the wallet shows the account's current config and
 * the changes, and the user approves or declines. The config is account-level,
 * so there is no chainId: a first setup and an edit are both one owner
 * signature, relayed by JAW to every network that can take the change.
 */
export type WalletSetupRecoveryRequest = {
    method: 'wallet_setupRecovery';
    params: [
        {
            /** Every method the config should hold; a method left out is removed */
            recoveries: RecoveryMethodInput[];
            /** Approvals a recovery needs, between 1 and the number of methods */
            threshold: number;
            /**
             * Optional capabilities. The change is relayed and costs the user
             * nothing; a paymaster service here pays for the activation
             * transaction the wallet offers when no network can take the
             * change yet.
             */
            capabilities?: RequestCapabilities;
        },
    ];
};

/**
 * Request parameters for wallet_cancelRecovery: the veto
 */
export type WalletCancelRecoveryRequest = {
    method: 'wallet_cancelRecovery';
    params: [
        {
            /** The ceremony's request id, the same on every chain */
            requestId: Hex;
            /**
             * Accepted and passed to the wallet's screen, which does not use
             * it: the cancel is one owner signature, relayed by JAW, so there
             * is no transaction to pay for.
             */
            capabilities?: RequestCapabilities;
        },
    ];
};

/**
 * Request parameters for wallet_getRecovery
 */
export type WalletGetRecoveryRequest = {
    method: 'wallet_getRecovery';
    params?: [
        {
            /** The account to read; the connected account when omitted */
            address?: Address;
        },
    ];
};

/**
 * Request parameters for wallet_startRecovery
 *
 * For a user who lost their passkeys: the wallet creates a new passkey and
 * opens the request the guardians approve. Works with no session and no
 * account on the device.
 */
export type WalletStartRecoveryRequest = {
    method: 'wallet_startRecovery';
    params?: [
        {
            /** The account to recover, when the app knows it; the screen asks when omitted */
            account?: Address;
        },
    ];
};

/**
 * Request parameters for wallet_approveRecovery: one guardian's approval
 */
export type WalletApproveRecoveryRequest = {
    method: 'wallet_approveRecovery';
    params: [
        {
            /** The ceremony's request id, from the link the recovering user shared */
            requestId: Hex;
        },
    ];
};

/**
 * Request parameters for wallet_getRecoveryStatus: one request's progress
 */
export type WalletGetRecoveryStatusRequest = {
    method: 'wallet_getRecoveryStatus';
    params: [
        {
            /** The ceremony's request id, the same on every chain */
            requestId: Hex;
        },
    ];
};

/** A wallet_setupRecovery request after validation: the end state is guaranteed present. */
export interface NormalizedSetupRecoveryParams {
    /** The methods, commitments in their canonical form (see toOwnerBytes) */
    recoveries: RecoveryMethodInput[];
    /** Approvals a recovery needs, between 1 and the number of methods */
    threshold: number;
    capabilities?: RequestCapabilities;
}

/** A wallet_cancelRecovery request after validation: the request id is guaranteed present. */
export interface NormalizedCancelRecoveryParams {
    requestId: Hex;
    capabilities?: RequestCapabilities;
}

/** A wallet_startRecovery request after validation: the account, when named, is checksummed. */
export interface NormalizedStartRecoveryParams {
    account?: Address;
}

/** A wallet_approveRecovery or wallet_getRecoveryStatus request after validation: the request id is guaranteed present. */
export interface NormalizedRecoveryRequestParams {
    requestId: Hex;
}

/** A wallet_getRecovery request after validation: the account it names, when it names one. */
export interface NormalizedGetRecoveryParams {
    address?: Address;
}

/** The params of a recovery method as its normalizer returns them, tagged with the method. */
export type NormalizedRecoveryParams =
    | { method: 'wallet_setupRecovery'; params: NormalizedSetupRecoveryParams }
    | { method: 'wallet_cancelRecovery'; params: NormalizedCancelRecoveryParams }
    | { method: 'wallet_startRecovery'; params: NormalizedStartRecoveryParams }
    | { method: 'wallet_approveRecovery'; params: NormalizedRecoveryRequestParams }
    | { method: 'wallet_getRecoveryStatus'; params: NormalizedRecoveryRequestParams }
    | { method: 'wallet_getRecovery'; params: NormalizedGetRecoveryParams };

/**
 * Thrown when the account's recovery requests could not be read in full: the
 * backend was still paging after `MAX_CEREMONY_LIST_PAGES` pages. Nothing is
 * known about the requests past that point, so a screen says it could not
 * check rather than that nothing is pending. Carries -32603 for JSON-RPC
 * callers, and its name and account as `data`, so `describeRecoveryError`
 * reads it on either side of the provider.
 */
export class RecoveryListIncompleteError extends Error {
    /** -32603, the JSON-RPC internal error */
    readonly code = standardErrorCodes.rpc.internal;
    /** The account whose requests were being read */
    readonly account: Address;
    /** What the error carries across the JSON-RPC boundary */
    readonly data: { name: 'RecoveryListIncompleteError'; account: Address };

    constructor(account: Address) {
        super(
            `Could not read every recovery request of ${account}: the backend was still paging after ${MAX_CEREMONY_LIST_PAGES} pages`
        );
        this.name = 'RecoveryListIncompleteError';
        this.account = account;
        this.data = { name: 'RecoveryListIncompleteError', account };
    }
}

/**
 * The canonical MultiOwnable owner bytes: a 20-byte address padded to 32 bytes,
 * or a 64-byte passkey public key as it is. Commitments, subjects and
 * `ownerBytes` all take this form.
 */
export function toOwnerBytes(owner: Address | Hex): Hex {
    const length = isHex(owner) ? size(owner) : 0;
    if (length === 20) return pad(owner, { size: 32 });
    if (length === 64) return owner;
    throw standardErrors.rpc.invalidParams({
        message: `Expected a 20-byte address or a 64-byte public key, got ${length} bytes`,
    });
}

/**
 * The id the manager keys a registered recovery by
 */
export function computeRecoveryId(account: Address, provider: Address, commitment: Hex): Hex {
    return keccak256(
        encodeAbiParameters(
            [{ type: 'address' }, { type: 'address' }, { type: 'bytes' }],
            [account, provider, commitment]
        )
    );
}

/**
 * The id a ceremony's request has on every chain
 */
export function computeRequestId(account: Address, subject: Hex, salt: Hex): Hex {
    return keccak256(
        encodeAbiParameters([{ type: 'address' }, { type: 'bytes' }, { type: 'bytes32' }], [account, subject, salt])
    );
}

/** Crockford's base32 alphabet: the digits and the letters without I, L, O and U. */
const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * A short code for a recovery request, the same on every screen that shows
 * it: the first 30 bits of `keccak256(requestId)` in Crockford base32, as
 * `XXX-XXX`.
 *
 * It lets two people, such as the recovering user and a guardian on a call,
 * confirm they are looking at the same request. It is derived from the
 * request id alone, so it proves nothing about who opened the request.
 *
 * @throws -32602 when `requestId` is not 32 bytes of hex
 */
export function recoveryRequestCode(requestId: Hex): string {
    if (typeof requestId !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(requestId)) {
        throw standardErrors.rpc.invalidParams({ message: 'A recovery request id is 32 bytes of hex' });
    }
    const bits = hexToBigInt(slice(keccak256(requestId), 0, 4)) >> 2n;
    const symbols = Array.from({ length: 6 }, (_, i) => CROCKFORD_BASE32[Number((bits >> BigInt(25 - 5 * i)) & 31n)]);
    return `${symbols.slice(0, 3).join('')}-${symbols.slice(3).join('')}`;
}

/**
 * Refuses a ceremony that is not the one `requestId` names: its id must hash
 * from its own account, subject and salt, and both must be `requestId`. A
 * screen calls this on a ceremony it fetched before showing it, so what the
 * guardian reads is what `requestId` commits to.
 *
 * @throws -32602 when the ceremony does not match `requestId`
 */
export function assertCeremonyForRequest(
    ceremony: Pick<Ceremony, 'requestId' | 'account' | 'subject' | 'salt'>,
    requestId: Hex
): void {
    let id: string | undefined;
    try {
        id = computeRequestId(ceremony.account, ceremony.subject, ceremony.salt).toLowerCase();
    } catch {
        // A tuple that cannot be encoded hashes to nothing: refused below.
    }
    const named = typeof ceremony.requestId === 'string' ? ceremony.requestId.toLowerCase() : undefined;
    if (id === undefined || id !== requestId.toLowerCase() || id !== named) {
        throw standardErrors.rpc.invalidParams({
            message: `Recovery request ${requestId} does not match the ceremony returned for it`,
        });
    }
}

/**
 * A fresh single-use salt for an admin batch or a ceremony
 */
export function randomSalt(): Hex {
    return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * EIP-712 types of the admin door, `JustaRecoveryManager.RECOVERY_ADMIN_TYPEHASH`
 */
export const RECOVERY_ADMIN_TYPES = {
    RecoveryAdmin: [
        { name: 'account', type: 'address' },
        { name: 'ops', type: 'AdminOp[]' },
        { name: 'salt', type: 'bytes32' },
        { name: 'expiry', type: 'uint256' },
    ],
    AdminOp: [
        { name: 'opType', type: 'uint8' },
        { name: 'data', type: 'bytes' },
    ],
} as const;

/**
 * EIP-712 types of a guardian's approval, `SignatureRecoveryProvider.RECOVER_TYPEHASH`.
 * `manager` is the recovery manager that submits the approval: the provider
 * binds its caller, so an approval verifies only on the manager it names.
 */
export const RECOVER_TYPES = {
    Recover: [
        { name: 'manager', type: 'address' },
        { name: 'account', type: 'address' },
        { name: 'subject', type: 'bytes' },
        { name: 'salt', type: 'bytes32' },
        { name: 'expiry', type: 'uint256' },
    ],
} as const;

export type RecoveryAdminMessage = {
    account: Address;
    ops: AdminOp[];
    salt: Hex;
    /** Unix seconds */
    expiry: number;
};

export type RecoverMessage = {
    account: Address;
    subject: Hex;
    salt: Hex;
    /** Unix seconds, or the ISO 8601 string the backend returns */
    expiry: number | string;
};

function expirySeconds(expiry: number | string): bigint {
    return BigInt(typeof expiry === 'number' ? expiry : Math.floor(Date.parse(expiry) / 1000));
}

/**
 * The typed data an owner signs to authorize an admin batch. The domain omits
 * chainId and the manager has one address on every chain, so the digest is the
 * same everywhere and the relayer can land one signature on each.
 *
 * @param contracts.manager - The manager the batch is for; `RECOVERY_MANAGER_ADDRESS` when omitted
 */
export function recoveryAdminTypedData(
    message: RecoveryAdminMessage,
    contracts?: { manager?: Address }
): TypedDataDefinition<typeof RECOVERY_ADMIN_TYPES, 'RecoveryAdmin'> {
    return {
        domain: {
            name: 'JustaRecoveryManager',
            version: '1',
            verifyingContract: contracts?.manager ?? RECOVERY_MANAGER_ADDRESS,
        },
        types: RECOVERY_ADMIN_TYPES,
        primaryType: 'RecoveryAdmin',
        message: { ...message, expiry: BigInt(message.expiry) },
    };
}

/**
 * The typed data a guardian signs to approve a ceremony, under the signature
 * provider's domain. Chain-free for the same reason as the admin batch, and
 * bound to the manager that submits it.
 *
 * @param contracts.manager - The manager the approval is for; `RECOVERY_MANAGER_ADDRESS` when omitted
 * @param contracts.provider - The provider that verifies it; `SIGNATURE_RECOVERY_PROVIDER_ADDRESS` when omitted
 */
export function recoverTypedData(
    message: RecoverMessage,
    contracts?: { manager?: Address; provider?: Address }
): TypedDataDefinition<typeof RECOVER_TYPES, 'Recover'> {
    return {
        domain: {
            name: 'SignatureRecoveryProvider',
            version: '1',
            verifyingContract: contracts?.provider ?? SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
        },
        types: RECOVER_TYPES,
        primaryType: 'Recover',
        message: {
            manager: contracts?.manager ?? RECOVERY_MANAGER_ADDRESS,
            account: message.account,
            subject: message.subject,
            salt: message.salt,
            expiry: expirySeconds(message.expiry),
        },
    };
}

/**
 * The provider an add names: the method's own, or the deployment's when it
 * names none. Only the deployment's provider is accepted: the manager takes
 * any contract as a provider, and one that accepts any proof would let
 * whoever proposed it recover the account.
 * @throws -32602 when the method names another provider
 */
function providerToAdd(method: RecoveryMethodInput, contracts?: { provider?: Address }): Address {
    const expected = contracts?.provider ?? SIGNATURE_RECOVERY_PROVIDER_ADDRESS;
    const provider = method.provider ?? expected;
    if (provider.toLowerCase() !== expected.toLowerCase()) {
        throw standardErrors.rpc.invalidParams({
            message: `provider must be the signature recovery provider ${expected}`,
        });
    }
    return provider;
}

/**
 * The admin op that registers a method.
 *
 * @param contracts.provider - The provider of the deployment the op is for; `SIGNATURE_RECOVERY_PROVIDER_ADDRESS` when omitted
 * @throws -32602 when the method names a provider other than the deployment's
 */
export function addRecoveryOp(method: RecoveryMethodInput, contracts?: { provider?: Address }): AdminOp {
    return {
        opType: AdminOpType.ADD_RECOVERY,
        data: encodeAbiParameters(
            [{ type: 'address' }, { type: 'bytes' }, { type: 'uint32' }],
            [providerToAdd(method, contracts), method.commitment, method.delay]
        ),
    };
}

export function removeRecoveryOp(recoveryId: Hex): AdminOp {
    return { opType: AdminOpType.REMOVE_RECOVERY, data: encodeAbiParameters([{ type: 'bytes32' }], [recoveryId]) };
}

export function setThresholdOp(threshold: number): AdminOp {
    return { opType: AdminOpType.SET_THRESHOLD, data: encodeAbiParameters([{ type: 'uint256' }], [BigInt(threshold)]) };
}

/**
 * The veto. A cancel travels alone: the backend refuses a batch that mixes it with other ops.
 */
export function cancelRequestOp(requestId: Hex): AdminOp {
    return { opType: AdminOpType.CANCEL_REQUEST, data: encodeAbiParameters([{ type: 'bytes32' }], [requestId]) };
}

/**
 * How long a batch of these ops stays submittable once signed, as the backend
 * bounds it: a lone cancel may wait a day less ten minutes, any other batch
 * ten minutes.
 * @internal
 */
export function recoveryAdminExpirySeconds(ops: AdminOp[]): number {
    return ops.length === 1 && ops[0].opType === AdminOpType.CANCEL_REQUEST
        ? DEFAULT_RECOVERY_CANCEL_EXPIRY_SECONDS
        : DEFAULT_RECOVERY_ADMIN_EXPIRY_SECONDS;
}

/**
 * Refuses, before anything is signed, a batch the backend would refuse for its
 * size: more than `MAX_RECOVERY_ADMIN_OPS` ops or more than
 * `MAX_RECOVERY_ADMIN_CHAINS` networks.
 * @throws -32602 naming the limit and the size asked for
 * @internal
 */
export function assertRecoveryAdminBatchLimits(ops: AdminOp[], chainIds: number[]): void {
    if (ops.length > MAX_RECOVERY_ADMIN_OPS) {
        throw standardErrors.rpc.invalidParams({
            message: `This recovery change needs ${ops.length} operations; one signed change carries at most ${MAX_RECOVERY_ADMIN_OPS}`,
        });
    }
    if (chainIds.length > MAX_RECOVERY_ADMIN_CHAINS) {
        throw standardErrors.rpc.invalidParams({
            message: `This recovery change targets ${chainIds.length} networks; one signed change reaches at most ${MAX_RECOVERY_ADMIN_CHAINS}`,
        });
    }
}

function methodKey(provider: Address, commitment: Hex): string {
    return `${provider.toLowerCase()}:${commitment.toLowerCase()}`;
}

function withProvider(method: RecoveryMethodInput): Required<RecoveryMethodInput> {
    return { ...method, provider: method.provider ?? SIGNATURE_RECOVERY_PROVIDER_ADDRESS };
}

/** Whether a provider is `SIGNATURE_RECOVERY_PROVIDER_ADDRESS`, in any case. */
function isSignatureRecoveryProvider(provider: string): boolean {
    return provider.toLowerCase() === SIGNATURE_RECOVERY_PROVIDER_ADDRESS.toLowerCase();
}

/** A method as the backend sends it, marked with whether this SDK recognizes its provider. */
function withRecognition<M extends Omit<RecoveryMethod, 'recognized'>>(method: M): M & { recognized: boolean } {
    return { ...method, recognized: isSignatureRecoveryProvider(method.provider) };
}

/**
 * Why the signature provider could never verify an approval from this
 * commitment, or undefined when it can. The provider takes 32 bytes holding a
 * non-zero address with zero upper bytes, verified with ecrecover, or a 64-byte
 * P-256 public key, verified as a WebAuthn assertion.
 * @internal
 */
export function recoveryCommitmentProblem(commitment: Hex): string | undefined {
    if (!isHexString(commitment) || (commitment.length - 2) % 2 !== 0) {
        return 'must be a 32-byte padded address or a 64-byte public key';
    }
    const length = size(commitment);
    if (length === 32) {
        if (hexToBigInt(slice(commitment, 0, 12)) !== 0n) {
            return 'must be an address padded with 12 zero bytes; its upper 12 bytes are not zero';
        }
        if (hexToBigInt(commitment) === 0n) return 'must not be the zero address';
        return undefined;
    }
    if (length === 64) {
        if (hexToBigInt(commitment) === 0n) return 'must not be an all-zero public key';
        try {
            P256.noble.ProjectivePoint.fromHex(`04${commitment.slice(2)}`);
        } catch {
            return 'must be a public key on the P-256 curve';
        }
        return undefined;
    }
    return 'must be a 32-byte padded address or a 64-byte public key';
}

/**
 * Refuses a desired config this SDK will not plan: a threshold outside 1 to
 * the number of methods, a method whose provider is not
 * `SIGNATURE_RECOVERY_PROVIDER_ADDRESS`, or a commitment the provider could
 * never verify an approval from.
 * @throws -32602 naming the field
 * @internal
 */
export function assertRecoveryConfig(config: RecoveryConfig): void {
    if (config.threshold < 1 || config.threshold > config.recoveries.length) {
        throw standardErrors.rpc.invalidParams({
            message: `Recovery threshold must be between 1 and ${config.recoveries.length}, got ${config.threshold}`,
        });
    }
    config.recoveries.forEach((method, index) => {
        if (method.provider !== undefined && !isSignatureRecoveryProvider(method.provider)) {
            throw standardErrors.rpc.invalidParams({
                message: `recoveries[${index}].provider must be the signature recovery provider ${SIGNATURE_RECOVERY_PROVIDER_ADDRESS}`,
            });
        }
        const problem = recoveryCommitmentProblem(method.commitment);
        if (problem) {
            throw standardErrors.rpc.invalidParams({ message: `recoveries[${index}].commitment ${problem}` });
        }
    });
}

/**
 * One step from the on-chain config to the desired one, as a confirm screen
 * lists it: each becomes one admin op of the relayed batch.
 */
export type RecoveryChange =
    | { kind: 'add'; method: Required<RecoveryMethodInput> }
    | { kind: 'remove'; recoveryId: Hex }
    | { kind: 'threshold'; threshold: number };

/**
 * The minimal ordered change list from the on-chain config to the desired one.
 *
 * Adds come first, then a delay change as a remove plus an add of the same
 * commitment (the manager has no edit), then the threshold, then removals. The
 * threshold drops to 1 for the swap so the removal never falls below it, and is
 * set before the removals for the same reason. The manager applies a batch's
 * ops atomically, so no intermediate state ever exists on chain.
 *
 * The desired methods all use `SIGNATURE_RECOVERY_PROVIDER_ADDRESS`, so an
 * on-chain method with another provider is never kept: every change removes it.
 *
 * @throws -32602 for a desired config `assertRecoveryConfig` refuses
 */
export function planRecoveryChanges(current: ReachableRecoveryChainConfig, desired: RecoveryConfig): RecoveryChange[] {
    assertRecoveryConfig(desired);

    const registered = new Map(
        current.recoveries.map((method) => [methodKey(method.provider, method.commitment), method])
    );
    const wanted = desired.recoveries.map(withProvider);
    const wantedKeys = new Set(wanted.map((method) => methodKey(method.provider, method.commitment)));

    const changes: RecoveryChange[] = [];

    for (const method of wanted) {
        if (!registered.has(methodKey(method.provider, method.commitment))) changes.push({ kind: 'add', method });
    }

    const redelayed = wanted.filter((method) => {
        const existing = registered.get(methodKey(method.provider, method.commitment));
        return existing !== undefined && existing.delay !== method.delay;
    });
    if (redelayed.length > 0) {
        changes.push({ kind: 'threshold', threshold: 1 });
        for (const method of redelayed) {
            const existing = registered.get(methodKey(method.provider, method.commitment));
            if (existing) changes.push({ kind: 'remove', recoveryId: existing.recoveryId }, { kind: 'add', method });
        }
    }

    if (redelayed.length > 0 || current.threshold !== desired.threshold) {
        changes.push({ kind: 'threshold', threshold: desired.threshold });
    }

    for (const [key, method] of registered) {
        if (!wantedKeys.has(key)) changes.push({ kind: 'remove', recoveryId: method.recoveryId });
    }

    return changes;
}

function changeToOp(change: RecoveryChange): AdminOp {
    switch (change.kind) {
        case 'add':
            return addRecoveryOp(change.method);
        case 'remove':
            return removeRecoveryOp(change.recoveryId);
        case 'threshold':
            return setThresholdOp(change.threshold);
    }
}

/**
 * The admin-door batch that takes the on-chain config to the desired one, as
 * the owner signs it: one signature, relayed to every enrolled chain.
 */
export function diffRecoveryConfig(current: ReachableRecoveryChainConfig, desired: RecoveryConfig): AdminOp[] {
    return planRecoveryChanges(current, desired).map(changeToOp);
}

/**
 * Why a network can or cannot take a relayed recovery change:
 * - `ready`: the change is relayed there.
 * - `not-deployed`: the account has no code there.
 * - `not-available`: deployed, but the recovery manager is not an owner (an
 *   account created before recovery, or a 7702 or local-key account before its
 *   next transaction there).
 * - `not-owner`: the key signing the change is not an owner there.
 * - `behind`: it holds no guardians while the base network holds some, as a
 *   network the account started using after setup does; `planRecoverySync`
 *   copies the base's guardians there.
 * - `out-of-sync`: its guardians or threshold differ from the base network's,
 *   so the same change would not apply there; `planRecoverySync` brings it to
 *   the base's.
 * - `unreachable`: the network did not answer the config read, so nothing about
 *   the account there is known; the change is not relayed there.
 */
export type RecoveryNetworkStatus =
    | 'ready'
    | 'not-deployed'
    | 'not-available'
    | 'not-owner'
    | 'behind'
    | 'out-of-sync'
    | 'unreachable';

/** One network, whether it can take a relayed recovery change, and its config there. */
export type RecoveryNetwork = {
    chainId: number;
    status: RecoveryNetworkStatus;
    config: RecoveryChainConfig;
    /**
     * One ordinary transaction from the account on this network would give it
     * what a relayed change needs: it deploys the account with the recovery
     * manager as an owner, or adds the missing owners. Set by
     * `Account.getRecoveryNetworks`, which knows how the account gets its owners.
     */
    enabledByTransaction?: boolean;
};

/**
 * The networks a recovery change goes to. `base` is the config the change is
 * planned from; absent when no network is ready, so nothing can be relayed.
 */
export type RecoveryNetworksPlan = {
    base?: ReachableRecoveryChainConfig;
    networks: RecoveryNetwork[];
};

/**
 * Where one signed recovery change can be relayed. The backend dry-runs a
 * batch on every network it names and rejects the whole batch if one fails,
 * so only networks where it passes are `ready`: deployed, the manager an
 * owner, the signing key an owner, and the same config as the base. A network
 * that did not answer the config read is `unreachable`, never assumed to be
 * undeployed or unenrolled.
 *
 * The base is chosen among the networks that could take a change. A network
 * with no guardians is never the base while another of them holds some, so a
 * network the account started using after setup never hides the guardians it
 * has elsewhere: it is `behind` instead. Among the networks with guardians, or
 * among all of them when none has any, the base is the connected network,
 * else the one whose config the most others share, else the lowest chain id.
 *
 * @param signerIsOwner - Whether the signing key owns the account, per chain
 * id; a deployed, enrolled network missing from it counts as not owned.
 */
export function planRecoveryNetworks(
    chains: RecoveryChainConfig[],
    signerIsOwner: ReadonlyMap<number, boolean>,
    connectedChainId: number
): RecoveryNetworksPlan {
    const reachable = (chain: RecoveryChainConfig): RecoveryNetworkStatus => {
        if (chain.status !== 'OK') return 'unreachable';
        if (!chain.deployed) return 'not-deployed';
        if (!chain.enrolled) return 'not-available';
        if (signerIsOwner.get(chain.chainId) !== true) return 'not-owner';
        return 'ready';
    };

    const candidates = chains.filter((chain): chain is ReachableRecoveryChainConfig => reachable(chain) === 'ready');
    const base = recoveryBase(candidates, connectedChainId);

    const networks = chains.map((config) => {
        const status = reachable(config);
        return {
            chainId: config.chainId,
            status: status === 'ready' && base && config.status === 'OK' ? syncStatus(config, base) : status,
            config,
        } satisfies RecoveryNetwork;
    });

    return { ...(base ? { base } : {}), networks };
}

/**
 * The network a change is planned from, among those that can take one: see
 * `planRecoveryNetworks`.
 */
function recoveryBase(
    candidates: ReachableRecoveryChainConfig[],
    connectedChainId: number
): ReachableRecoveryChainConfig | undefined {
    const guarded = candidates.filter((chain) => chain.recoveries.length > 0);
    const pool = guarded.length > 0 ? guarded : candidates;
    const connected = pool.find((chain) => chain.chainId === connectedChainId);
    if (connected) return connected;

    const agreeing = (chain: ReachableRecoveryChainConfig) =>
        candidates.filter((other) => other.chainId !== chain.chainId && sameRecoveryConfig(other, chain)).length;
    return [...pool].sort((a, b) => agreeing(b) - agreeing(a) || a.chainId - b.chainId)[0];
}

/** How a network that can take a change stands against the base. */
function syncStatus(
    config: ReachableRecoveryChainConfig,
    base: ReachableRecoveryChainConfig
): 'ready' | 'behind' | 'out-of-sync' {
    if (sameRecoveryConfig(config, base)) return 'ready';
    return config.recoveries.length === 0 && base.recoveries.length > 0 ? 'behind' : 'out-of-sync';
}

/** Whether two networks hold the same threshold and the same methods, each with the same wait. */
function sameRecoveryConfig(a: ReachableRecoveryChainConfig, b: ReachableRecoveryChainConfig): boolean {
    const methods = (config: ReachableRecoveryChainConfig) =>
        new Set(config.recoveries.map((method) => `${methodKey(method.provider, method.commitment)}:${method.delay}`));
    const [left, right] = [methods(a), methods(b)];
    return a.threshold === b.threshold && left.size === right.size && [...left].every((key) => right.has(key));
}

/**
 * A network a change or a repair was not relayed to, and why: its status in
 * `getRecoveryNetworks`. `behind` and `out-of-sync` are what
 * `Account.syncRecovery` repairs; `not-owner` needs a key that owns the
 * account there; `unreachable` needs another try.
 */
export type RecoverySkippedNetwork = {
    chainId: number;
    reason: 'behind' | 'out-of-sync' | 'not-owner' | 'unreachable';
};

/**
 * Networks whose configs differ from the base's the same way, and the one
 * batch that takes each of them to the base's config: one owner signature.
 */
export type RecoverySyncGroup = {
    /** The networks this batch is relayed to, ascending; at most `MAX_RECOVERY_ADMIN_CHAINS` */
    chainIds: number[];
    /** The changes, as a confirm screen lists them */
    changes: RecoveryChange[];
    /** The ops the owner signs, in order; at most `MAX_RECOVERY_ADMIN_OPS` */
    ops: AdminOp[];
};

/**
 * What a repair would do before anything is signed: the base config it copies,
 * one group per signature, and the networks it leaves as they are.
 */
export type RecoverySyncPlan = {
    /** The config every group copies; absent when no network can take a change */
    base?: ReachableRecoveryChainConfig;
    /** One per owner signature, ordered by their lowest chain id; empty when nothing differs from the base */
    groups: RecoverySyncGroup[];
    /** The networks asked about that a relayed repair cannot reach: `not-owner` or `unreachable` */
    skipped: RecoverySkippedNetwork[];
};

/**
 * What Account.syncRecovery returns: one entry per group that was signed and
 * relayed. Poll each `batchId` with `getAdminBatch` until no network is in
 * flight.
 */
export type RecoverySyncResult = {
    batches: Array<{ batchId: Hex; chainIds: number[]; chains: AdminBatchChain[] }>;
    skipped: RecoverySkippedNetwork[];
};

/**
 * The repair that brings networks into line with the base: for each network
 * that is `behind` or `out-of-sync`, the ops that take it from its own config
 * to the base's (`diffRecoveryConfig`). Networks that need the same ops share
 * one group, so one signature; a group is split when it names more networks
 * than one batch reaches. It only ever copies the base's config and signs
 * nothing.
 *
 * @param plan - The networks, as `planRecoveryNetworks` or `Account.getRecoveryNetworks` returns them
 * @param chainIds - The networks to repair; every one that differs when omitted
 * @throws -32602 when the base's config cannot be copied (a method with another provider, or a commitment the provider cannot verify), or a network needs more than `MAX_RECOVERY_ADMIN_OPS` ops to match it
 */
export function planRecoverySync(plan: RecoveryNetworksPlan, chainIds?: readonly number[]): RecoverySyncPlan {
    const asked = plan.networks.filter((network) => chainIds === undefined || chainIds.includes(network.chainId));
    const skipped = asked.flatMap((network): RecoverySkippedNetwork[] =>
        network.status === 'not-owner' || network.status === 'unreachable'
            ? [{ chainId: network.chainId, reason: network.status }]
            : []
    );
    const { base } = plan;
    const targets = asked.flatMap((network) =>
        (network.status === 'behind' || network.status === 'out-of-sync') && network.config.status === 'OK'
            ? [network.config]
            : []
    );
    if (!base || base.recoveries.length === 0 || targets.length === 0) {
        return { ...(base ? { base } : {}), groups: [], skipped };
    }

    const desired: RecoveryConfig = {
        recoveries: base.recoveries.map(({ provider, commitment, delay }) => ({ provider, commitment, delay })),
        threshold: base.threshold,
    };
    try {
        assertRecoveryConfig(desired);
    } catch (error) {
        throw standardErrors.rpc.invalidParams({
            message: `The guardians on chain ${base.chainId} cannot be copied: ${error instanceof Error ? error.message : String(error)}`,
        });
    }

    const byOps = new Map<string, Omit<RecoverySyncGroup, 'chainIds'> & { chainIds: number[] }>();
    for (const target of targets) {
        const changes = planRecoveryChanges(target, desired);
        const ops = changes.map(changeToOp);
        if (ops.length > MAX_RECOVERY_ADMIN_OPS) {
            throw standardErrors.rpc.invalidParams({
                message: `Chain ${target.chainId} needs ${ops.length} operations to match chain ${base.chainId}; one signed change carries at most ${MAX_RECOVERY_ADMIN_OPS}`,
            });
        }
        const key = ops.map((op) => `${op.opType}:${op.data.toLowerCase()}`).join('|');
        const group = byOps.get(key);
        if (group) group.chainIds.push(target.chainId);
        else byOps.set(key, { chainIds: [target.chainId], changes, ops });
    }

    const groups = [...byOps.values()].flatMap(({ chainIds: ids, changes, ops }) => {
        const sorted = [...ids].sort((a, b) => a - b);
        return Array.from({ length: Math.ceil(sorted.length / MAX_RECOVERY_ADMIN_CHAINS) }, (_, i) => ({
            chainIds: sorted.slice(i * MAX_RECOVERY_ADMIN_CHAINS, (i + 1) * MAX_RECOVERY_ADMIN_CHAINS),
            changes,
            ops,
        }));
    });
    groups.sort((a, b) => a.chainIds[0] - b.chainIds[0]);
    return { base, groups, skipped };
}

/**
 * Whether a setup on this chain is the first one: the manager is not an owner
 * yet, or holds no method for the account. Anything else is an edit. Both are
 * relayed the same way; the screens only name them differently.
 */
export function isFirstRecoverySetup(current: ReachableRecoveryChainConfig): boolean {
    return !current.enrolled || current.recoveries.length === 0;
}

/**
 * The shortest wait any group of methods able to meet the threshold could get:
 * the threshold-th smallest delay. A request waits for the longest delay among
 * the methods that approved it, so this is the owner's guaranteed time to
 * cancel. Null while the list cannot meet the threshold.
 */
export function minimumRecoveryDelay(recoveries: RecoveryMethodInput[], threshold: number): number | null {
    if (threshold < 1 || threshold > recoveries.length) return null;
    return recoveries.map((method) => method.delay).sort((a, b) => a - b)[threshold - 1];
}

/**
 * The call that makes the recovery manager one of the account's owners:
 * `addOwnerAddress(manager)` on the account itself.
 *
 * This and the encoders after it (`buildAddRecoveryCall`,
 * `buildRemoveRecoveryCall`, `buildSetRecoveryThresholdCall` and
 * `buildCancelRecoveryRequestCall`) are the calls the account itself can make
 * to the manager, sent from the account like any other call. `Account`'s
 * recovery methods do not use them: a setup or a cancel there is one owner
 * signature over a relayed admin batch.
 */
export function buildEnrollRecoveryCall(account: Address): { to: Address; data: Hex } {
    return {
        to: account,
        data: encodeFunctionData({
            abi: justanAccountAbi,
            functionName: 'addOwnerAddress',
            args: [RECOVERY_MANAGER_ADDRESS],
        }),
    };
}

/**
 * The call the account itself can make to the manager to register a method
 * (`addRecovery`). Not used by `Account`'s relayed methods.
 *
 * @param contracts.provider - The provider of the deployment the call is for; `SIGNATURE_RECOVERY_PROVIDER_ADDRESS` when omitted
 * @throws -32602 when the method names a provider other than the deployment's
 */
export function buildAddRecoveryCall(
    account: Address,
    method: RecoveryMethodInput,
    contracts?: { provider?: Address }
): { to: Address; data: Hex } {
    return {
        to: RECOVERY_MANAGER_ADDRESS,
        data: encodeFunctionData({
            abi: RECOVERY_MANAGER_ABI,
            functionName: 'addRecovery',
            args: [account, providerToAdd(method, contracts), method.commitment, method.delay],
        }),
    };
}

/**
 * The call the account itself can make to the manager to remove a method
 * (`removeRecovery`). Not used by `Account`'s relayed methods.
 */
export function buildRemoveRecoveryCall(account: Address, recoveryId: Hex): { to: Address; data: Hex } {
    return {
        to: RECOVERY_MANAGER_ADDRESS,
        data: encodeFunctionData({
            abi: RECOVERY_MANAGER_ABI,
            functionName: 'removeRecovery',
            args: [account, recoveryId],
        }),
    };
}

/**
 * The call the account itself can make to the manager to set its threshold
 * (`setRecoveryThreshold`). Not used by `Account`'s relayed methods.
 */
export function buildSetRecoveryThresholdCall(account: Address, threshold: number): { to: Address; data: Hex } {
    return {
        to: RECOVERY_MANAGER_ADDRESS,
        data: encodeFunctionData({
            abi: RECOVERY_MANAGER_ABI,
            functionName: 'setRecoveryThreshold',
            args: [account, BigInt(threshold)],
        }),
    };
}

/**
 * The call the account itself can make to the manager to veto a request on the
 * chain it is sent on (`cancelRecoveryRequest`). Not used by
 * `Account.cancelRecovery`, which relays one owner signature to every network
 * of the request.
 */
export function buildCancelRecoveryRequestCall(requestId: Hex): { to: Address; data: Hex } {
    return {
        to: RECOVERY_MANAGER_ADDRESS,
        data: encodeFunctionData({
            abi: RECOVERY_MANAGER_ABI,
            functionName: 'cancelRecoveryRequest',
            args: [requestId],
        }),
    };
}

function apiKeyHeaders(apiKey?: string): { 'x-api-key'?: string } {
    return apiKey ? { 'x-api-key': apiKey } : {};
}

/** Whether a configs read is what the backend answers: the chains, each one that answered with its methods. */
function isRecoveryConfigBody(body: unknown): boolean {
    return (
        isRecord(body) &&
        Array.isArray(body.chains) &&
        body.chains.every((chain) => isRecord(chain) && (chain.status !== 'OK' || Array.isArray(chain.recoveries)))
    );
}

/** Whether a ceremony list page is what the backend answers: its ceremonies. */
function isCeremonyListBody(body: unknown): boolean {
    return isRecord(body) && Array.isArray(body.ceremonies);
}

/**
 * The account's recovery state on every recovery-supported chain, read from
 * the chain. Each method is marked `recognized` or not; one with another
 * provider is returned like any other, so a screen can show it and offer to
 * remove it.
 *
 * @throws {RecoveryBackendError} when the read fails, after the retries a read gets, or answers a body that is not a list of chains
 */
export async function getRecoveryConfig(account: Address, apiKey?: string): Promise<RecoveryConfigResponse> {
    const response = await recoveryCall(
        'GET_RECOVERY_CONFIG',
        () => restCall('GET_RECOVERY_CONFIG', 'GET', {}, apiKeyHeaders(apiKey), { account }),
        { accept: isRecoveryConfigBody }
    );
    return {
        ...response,
        chains: response.chains.map((chain) =>
            chain.status === 'OK' ? { ...chain, recoveries: chain.recoveries.map(withRecognition) } : chain
        ),
    } as RecoveryConfigResponse;
}

/**
 * The id the backend gives a signed admin batch: `keccak256(abi.encodePacked(account, salt))`
 */
export function computeAdminBatchId(account: Address, salt: Hex): Hex {
    return keccak256(encodePacked(['address', 'bytes32'], [account, salt]));
}

/** Whether a batch the backend holds is the one `request` signed: its id, its expiry and its networks. */
function isSubmittedBatch(batch: AdminBatch, request: SubmitAdminBatchRequest): boolean {
    let id: string;
    try {
        id = computeAdminBatchId(request.account, request.salt).toLowerCase();
    } catch {
        return false;
    }
    const held = new Set(Array.isArray(batch.chains) ? batch.chains.map((chain) => chain.chainId) : []);
    const sent = new Set(request.chainIds);
    return (
        typeof batch.id === 'string' &&
        batch.id.toLowerCase() === id &&
        Date.parse(batch.expiry) === request.expiry * 1000 &&
        held.size === sent.size &&
        [...sent].every((chainId) => held.has(chainId))
    );
}

/**
 * Submit a signed admin batch. The backend dry-runs it on every chain, then
 * queues one relayer job per chain and answers with their initial status.
 *
 * Sent again only when the backend answers `quota_busy`, which it raises
 * before anything is stored. A batch whose answer never arrived may have
 * landed, so it is not sent again here. When the same signed batch is
 * submitted again and the backend answers `batch_exists`, the batch it holds
 * under this account and salt is read back and returned if it has this
 * batch's expiry and networks.
 *
 * @throws {RecoveryBackendError} when the backend refuses the batch or cannot be reached
 */
export async function submitAdminBatch(request: SubmitAdminBatchRequest, apiKey?: string): Promise<AdminBatch> {
    try {
        return await recoveryCall('SUBMIT_ADMIN_BATCH', () =>
            restCall('SUBMIT_ADMIN_BATCH', 'POST', request, apiKeyHeaders(apiKey))
        );
    } catch (error) {
        if (!(error instanceof RecoveryBackendError) || error.code !== 'batch_exists') throw error;
        let held: AdminBatch;
        try {
            held = await getAdminBatch(computeAdminBatchId(request.account, request.salt), apiKey);
        } catch {
            // The batch the backend holds could not be read back: its refusal stands.
            throw error;
        }
        if (isSubmittedBatch(held, request)) return held;
        throw error;
    }
}

/**
 * An admin batch and the status of its job on every chain.
 *
 * @throws {RecoveryBackendError} when the read fails, after the retries a read gets
 */
export async function getAdminBatch(id: Hex, apiKey?: string): Promise<AdminBatch> {
    return await recoveryCall('GET_ADMIN_BATCH', () =>
        restCall('GET_ADMIN_BATCH', 'GET', {}, apiKeyHeaders(apiKey), { id })
    );
}

/** Whether a ceremony the backend holds is the one `request` opens: the same tuple, hashing to its id. */
function isCreatedCeremony(ceremony: Ceremony, request: CreateCeremonyRequest): boolean {
    let id: string;
    try {
        id = computeRequestId(request.account, request.subject, request.salt).toLowerCase();
        assertCeremonyForRequest(ceremony, id as Hex);
    } catch {
        return false;
    }
    return (
        ceremony.account.toLowerCase() === request.account.toLowerCase() &&
        ceremony.subject.toLowerCase() === request.subject.toLowerCase() &&
        ceremony.salt.toLowerCase() === request.salt.toLowerCase()
    );
}

/**
 * Open a ceremony for a new owner. The backend sets the expiry.
 *
 * The ceremony's id is the hash of the account, subject and salt sent, and
 * the backend refuses a second ceremony with the same id (`ceremony_exists`)
 * before anything else. So the same tuple is sent again when no answer
 * arrived, or when the backend answers `quota_busy`; and when the backend
 * answers `ceremony_exists`, the ceremony it holds under that id is read back
 * and returned if it is the one sent.
 *
 * @throws {RecoveryBackendError} when the backend refuses the ceremony or cannot be reached
 */
export async function createCeremony(request: CreateCeremonyRequest, apiKey?: string): Promise<CreatedCeremony> {
    try {
        return await recoveryCall('CREATE_CEREMONY', () =>
            restCall('CREATE_CEREMONY', 'POST', request, apiKeyHeaders(apiKey))
        );
    } catch (error) {
        if (!(error instanceof RecoveryBackendError) || error.code !== 'ceremony_exists') throw error;
        let held: Ceremony;
        try {
            held = await getCeremony(computeRequestId(request.account, request.subject, request.salt), apiKey);
        } catch {
            // The ceremony the backend holds could not be read back: its refusal stands.
            throw error;
        }
        if (!isCreatedCeremony(held, request)) throw error;
        const { requestId, account, subject, salt, expiry } = held;
        return { requestId, account, subject, salt, expiry };
    }
}

/**
 * Post a guardian's proof. The backend verifies it against the provider on
 * chain before counting it.
 *
 * The same proof is sent again when the error passes soon: the backend takes
 * a repeated approval of the same guardian as the same approval.
 *
 * @throws {RecoveryBackendError} when the backend refuses the approval or cannot be reached; `stored` says whether it was recorded anyway
 */
export async function approveCeremony(
    requestId: Hex,
    request: ApproveCeremonyRequest,
    apiKey?: string
): Promise<CeremonyApproval> {
    return await recoveryCall('APPROVE_CEREMONY', () =>
        restCall('APPROVE_CEREMONY', 'POST', request, apiKeyHeaders(apiKey), { requestId })
    );
}

/**
 * A ceremony as the backend holds it, each guardian marked `recognized` or not
 *
 * @throws {RecoveryBackendError} when the read fails, after the retries a read gets
 */
export async function getCeremony(requestId: Hex, apiKey?: string): Promise<Ceremony> {
    const ceremony = await recoveryCall(
        'GET_CEREMONY',
        () => restCall('GET_CEREMONY', 'GET', {}, apiKeyHeaders(apiKey), { requestId }),
        { accept: isRecord }
    );
    return Array.isArray(ceremony.guardians)
        ? { ...ceremony, guardians: ceremony.guardians.map(withRecognition) }
        : (ceremony as Ceremony);
}

/**
 * One page of the account's ceremonies, newest first. Pass the page's
 * `nextCursor` back as `before`, with the same filters, for the next one;
 * `listAllCeremonies` follows them all.
 *
 * @param options.executed - true keeps the ceremonies executed on at least one chain, false the others
 * @param options.pending - true keeps the ceremonies still collecting approvals, waiting to execute, or with a cancel that did not land, on at least one chain; false the others
 * @param options.subject - Keeps the ceremonies that would install this new owner
 * @param options.before - The `nextCursor` of the previous page; omitted for the first page
 * @throws {RecoveryBackendError} when the read fails, after the retries a read gets, or answers a body with no ceremonies
 */
export async function listCeremonies(
    account: Address,
    options?: CeremonyListFilter & { before?: string },
    apiKey?: string
): Promise<CeremonyListResponse> {
    return await recoveryCall(
        'LIST_CEREMONIES',
        () =>
            restCall(
                'LIST_CEREMONIES',
                'GET',
                {
                    account,
                    ...(options?.executed === undefined ? {} : { executed: options.executed ? 'true' : 'false' }),
                    ...(options?.pending === undefined ? {} : { pending: options.pending ? 'true' : 'false' }),
                    ...(options?.subject === undefined ? {} : { subject: options.subject }),
                    ...(options?.before === undefined ? {} : { before: options.before }),
                },
                apiKeyHeaders(apiKey)
            ),
        { accept: isCeremonyListBody }
    );
}

/**
 * Every ceremony of the account that passes the filters, newest first: each
 * page `listCeremonies` returns, following `nextCursor` until the last. A
 * list that could not be read in full is never returned in part.
 *
 * @throws {RecoveryListIncompleteError} (-32603) when the backend is still paging after `MAX_CEREMONY_LIST_PAGES` pages
 * @throws {RecoveryBackendError} when a page cannot be read
 */
export async function listAllCeremonies(
    account: Address,
    filter?: CeremonyListFilter,
    apiKey?: string
): Promise<CeremonyListEntry[]> {
    const ceremonies: CeremonyListEntry[] = [];
    let before: string | undefined;
    for (let page = 0; page < MAX_CEREMONY_LIST_PAGES; page++) {
        const response = await listCeremonies(
            account,
            { ...filter, ...(before === undefined ? {} : { before }) },
            apiKey
        );
        ceremonies.push(...response.ceremonies);
        if (!response.nextCursor) return ceremonies;
        before = response.nextCursor;
    }
    throw new RecoveryListIncompleteError(account);
}

/**
 * A recovery request as the manager on one network holds it, read from the
 * chain. The backend's status for a network is its own bookkeeping: a network
 * it reports as failed, switched off or not included can still hold the
 * request, which anyone can execute once its delay passes. A read that fails
 * answers `pending: null`, never false.
 *
 * @param apiKey - API key for JAW's RPC, if the caller has one
 */
export async function readRecoveryRequest(
    requestId: Hex,
    chainId: number,
    apiKey?: string
): Promise<RecoveryRequestOnChain> {
    const client = createPublicClient({
        chain: { id: chainId } as Parameters<typeof createPublicClient>[0]['chain'],
        transport: jawHttp(
            apiKey ? `${JAW_RPC_URL}?chainId=${chainId}&api-key=${apiKey}` : `${JAW_RPC_URL}?chainId=${chainId}`
        ),
    });
    let request: { account: Address; executeAt: bigint };
    try {
        request = await client.readContract({
            address: RECOVERY_MANAGER_ADDRESS,
            abi: RECOVERY_MANAGER_ABI,
            functionName: 'recoveryRequest',
            args: [requestId],
        });
    } catch {
        return { chainId, pending: null, executeAt: null };
    }
    const pending = request.account !== zeroAddress;
    return {
        chainId,
        pending,
        executeAt: pending ? new Date(Number(request.executeAt) * 1000).toISOString() : null,
    };
}

/**
 * The request as every network of the ceremony holds it on chain, whatever
 * the backend status there: one `readRecoveryRequest` per entry of `chains`,
 * in parallel and in the same order. The networks where it is live are those
 * with `pending: true`; `pending: null` is a network that could not be read.
 *
 * @param apiKey - API key for JAW's RPC, if the caller has one
 */
export async function readRecoveryRequestNetworks(
    ceremony: Pick<Ceremony, 'requestId' | 'chains'>,
    apiKey?: string
): Promise<RecoveryRequestOnChain[]> {
    return await Promise.all(
        ceremony.chains.map((chain) => readRecoveryRequest(ceremony.requestId, chain.chainId, apiKey))
    );
}

/**
 * Why a network of the request cannot take a cancel, before the signing key's
 * ownership is read; undefined when it can.
 *
 * A cancel is needed where the manager holds the request, where the request
 * may still land (its job queued or in flight, or held while the network is
 * switched off), or where the backend says it is pending and the chain could
 * not be read. A network the backend reports as requested whose manager no
 * longer holds the request is `nothing-to-cancel`: the backend refuses a
 * cancel batch naming a network whose request landed and is gone. A failed
 * read is never taken as nothing to cancel.
 *
 * A network that needs one still cannot take it when recovery is switched off
 * there (the ceremony says `DISABLED`, or the config read, which lists only
 * the networks that are on, leaves it out), when the config read could not
 * reach it, or when the account has no code there.
 *
 * @param config - The network's entry in the config read; undefined when the read leaves it out
 * @internal
 */
export function recoveryCancelSkip(
    chain: CeremonyChain,
    onChain: RecoveryRequestOnChain | undefined,
    config: RecoveryChainConfig | undefined
): RecoveryCancelSkipReason | undefined {
    const live = onChain?.pending ?? null;
    const mayLand =
        chain.status === 'PENDING' ||
        ((chain.status === 'CANCEL_NOT_DELIVERED' || chain.status === 'DISABLED') && chain.executeAt === null);
    const backendPending =
        chain.status === 'PENDING' ||
        chain.status === 'REQUESTED' ||
        chain.status === 'CANCEL_NOT_DELIVERED' ||
        chain.status === 'DISABLED';
    if (live === false && !mayLand) return 'nothing-to-cancel';
    if (live === null && !backendPending) return 'unreachable';

    if (chain.status === 'DISABLED' || !config) return 'switched-off';
    if (config.status !== 'OK') return 'unreachable';
    if (!config.deployed) return 'not-owner';
    return undefined;
}

/**
 * The networks of a request whose ownership a cancel reads: those that pass
 * every other check (`recoveryCancelNetworks`). The rest are decided without
 * it, so their owners are never read.
 *
 * @param onChain - The request as each network's manager holds it (`readRecoveryRequestNetworks`), matched by chain id
 * @param configs - The account's recovery config per network (`getRecoveryConfig`), which lists only the networks where recovery is on
 */
export function recoveryCancelOwnershipChainIds(
    ceremony: Pick<Ceremony, 'chains'>,
    onChain: readonly RecoveryRequestOnChain[],
    configs: readonly RecoveryChainConfig[]
): number[] {
    return ceremony.chains
        .filter(
            (chain) =>
                !recoveryCancelSkip(
                    chain,
                    onChain.find((entry) => entry.chainId === chain.chainId),
                    configs.find((entry) => entry.chainId === chain.chainId)
                )
        )
        .map((chain) => chain.chainId);
}

/**
 * Where a cancel signed now goes, network by network: `cancel-requested`, or
 * `skipped` with why. `Account.cancelRecovery` relays to exactly the networks
 * this marks `cancel-requested`, so a screen that shows it before the owner
 * signs lists what the cancel does.
 *
 * Each network is decided from the backend's status there, the manager's own
 * answer, the account's recovery config, and then whether the signing key
 * owns the account there: `not-owner` when the read says it does not, and
 * `unreachable` when that read failed or was not made.
 *
 * @param onChain - The request as each network's manager holds it (`readRecoveryRequestNetworks`), matched by chain id
 * @param configs - The account's recovery config per network (`getRecoveryConfig`), which lists only the networks where recovery is on
 * @param owned - Whether the signing key owns the account, per network read (`recoveryCancelOwnershipChainIds`); null where the read failed
 */
export function recoveryCancelNetworks(
    ceremony: Pick<Ceremony, 'chains'>,
    onChain: readonly RecoveryRequestOnChain[],
    configs: readonly RecoveryChainConfig[],
    owned: ReadonlyMap<number, boolean | null>
): RecoveryCancelNetwork[] {
    return ceremony.chains.map((chain): RecoveryCancelNetwork => {
        const { chainId } = chain;
        const skip =
            recoveryCancelSkip(
                chain,
                onChain.find((entry) => entry.chainId === chainId),
                configs.find((entry) => entry.chainId === chainId)
            ) ?? ownershipSkip(owned.get(chainId));
        return skip ? { chainId, status: 'skipped', reason: skip } : { chainId, status: 'cancel-requested' };
    });
}

/** What the signing key's ownership read says about a network that passed every other check. */
function ownershipSkip(owner: boolean | null | undefined): RecoveryCancelSkipReason | undefined {
    if (owner === true) return undefined;
    return owner === false ? 'not-owner' : 'unreachable';
}

/**
 * Approve a ceremony as a guardian that signs with a wallet or a server key.
 *
 * What is signed is the ceremony the guardian was shown when the caller
 * passes it, else the one the backend holds for `requestId`; never a tuple
 * the caller assembles. Before any signing prompt, the ceremony's id must hash
 * from its own account, subject and salt, its expiry must lie between now and
 * `MAX_RECOVERY_APPROVAL_EXPIRY_SECONDS` ahead, and the signer must be one of
 * its guardians.
 *
 * @param params.requestId - The ceremony's request id
 * @param params.signer - The guardian's address and typed-data signer
 * @param params.apiKey - API key for the recovery backend, if the caller has one
 * @param params.ceremony - The ceremony the guardian was shown; read from the backend when omitted
 * @returns The approvals collected so far, and whether this one queued the request
 * @throws -32602 when the ceremony's id does not match it, its expiry has passed or is too far ahead, the signer is not one of its guardians, or the network its guardians are read from did not answer; nothing is signed
 * @throws {RecoveryBackendError} when the ceremony cannot be read or the backend refuses the approval; its `stored` says whether the approval was recorded anyway
 *
 * @example
 * ```typescript
 * import { privateKeyToAccount } from 'viem/accounts';
 *
 * const approval = await approveRecovery({
 *   requestId: '0x…',
 *   signer: privateKeyToAccount('0x…'),
 * });
 * ```
 */
export async function approveRecovery({
    requestId,
    signer,
    apiKey,
    ceremony,
}: ApproveRecoveryParams): Promise<CeremonyApproval> {
    return await approveCeremonyAs(
        requestId,
        toOwnerBytes(signer.address),
        (typedData) => signer.signTypedData(typedData),
        apiKey,
        ceremony
    );
}

/**
 * Refuses an approval whose signed expiry has passed, or lies further ahead
 * than any ceremony the backend opens.
 * @throws -32602 naming the request and the expiry
 */
function assertApprovableExpiry(requestId: Hex, expiry: string | number): void {
    const seconds = typeof expiry === 'number' ? expiry : Math.floor(Date.parse(expiry) / 1000);
    if (!Number.isSafeInteger(seconds)) {
        throw standardErrors.rpc.invalidParams({ message: `Recovery request ${requestId} has no valid expiry` });
    }
    const now = Math.floor(Date.now() / 1000);
    if (seconds <= now) {
        throw standardErrors.rpc.invalidParams({
            message: `Recovery request ${requestId} expired at ${expiry}; it can no longer be approved`,
        });
    }
    if (seconds > now + MAX_RECOVERY_APPROVAL_EXPIRY_SECONDS) {
        throw standardErrors.rpc.invalidParams({
            message: `Recovery request ${requestId} expires at ${expiry}, more than 31 days ahead, while a recovery request lasts 30 days; it is not approved`,
        });
    }
}

/**
 * One guardian's approval, shared by `approveRecovery` and
 * `Account.approveRecovery`: take the ceremony shown, or fetch it, check its
 * id and expiry and find the guardian known by `ownerBytes`, then sign its
 * typed data and post the proof.
 * @internal
 */
export async function approveCeremonyAs(
    requestId: Hex,
    ownerBytes: Hex,
    sign: (typedData: TypedDataDefinition<typeof RECOVER_TYPES, 'Recover'>) => Promise<Hex>,
    apiKey?: string,
    shown?: Ceremony
): Promise<CeremonyApproval> {
    const ceremony = shown ?? (await getCeremony(requestId, apiKey));
    assertCeremonyForRequest(ceremony, requestId);
    assertApprovableExpiry(requestId, ceremony.expiry);

    if (!Array.isArray(ceremony.guardians)) {
        throw standardErrors.rpc.invalidParams({
            message: `The guardians of recovery request ${requestId} could not be read: chain ${ceremony.configChainId} did not answer; try again`,
        });
    }
    const guardian = ceremony.guardians.find(
        (candidate) =>
            isSignatureRecoveryProvider(candidate.provider) &&
            candidate.commitment.toLowerCase() === ownerBytes.toLowerCase()
    );
    if (!guardian) {
        throw standardErrors.rpc.invalidParams({
            message: `This signer is not a guardian of recovery request ${requestId}`,
        });
    }

    const { account, subject, salt, expiry } = ceremony;
    const proof = await sign(recoverTypedData({ account, subject, salt, expiry }));
    return await approveCeremony(requestId, { recoveryId: guardian.recoveryId, proof }, apiKey);
}

/**
 * Whether a guardian's approval is recorded on a ceremony just read: true when the guardian is
 * one of its guardians and its approval verified, false when it is one and has not approved,
 * null when the guardians could not be read or the key is none of them.
 *
 * The guardian is known by the key it approves with, as `approveRecovery` finds it: an address
 * (padded to 32 bytes) or a passkey's 64-byte public key. A value that is neither is none of them.
 * Never throws.
 */
export function isRecoveryApprovalRecorded(
    ceremony: Pick<Ceremony, 'guardians'>,
    guardian: Address | Hex
): boolean | null {
    if (!Array.isArray(ceremony.guardians)) return null;
    let ownerBytes: string;
    try {
        ownerBytes = toOwnerBytes(guardian).toLowerCase();
    } catch {
        return null;
    }
    const found = ceremony.guardians.find(
        (candidate) =>
            isSignatureRecoveryProvider(candidate.provider) && candidate.commitment.toLowerCase() === ownerBytes
    );
    if (!found) return null;
    return found.approvedAt !== null;
}

const SETUP_METHOD = 'wallet_setupRecovery';
const CANCEL_METHOD = 'wallet_cancelRecovery';
const GET_METHOD = 'wallet_getRecovery';
const START_METHOD = 'wallet_startRecovery';
const APPROVE_METHOD = 'wallet_approveRecovery';
const STATUS_METHOD = 'wallet_getRecoveryStatus';

/** The largest delay the manager stores: `addRecovery` takes a uint32 */
const MAX_RECOVERY_DELAY = 0xffffffff;

/**
 * A commitment as a dApp may send it: a 20-byte address, padded here to the
 * 32 bytes the signature provider compares against, or a 32-byte or 64-byte
 * value kept as it is. A value the provider could never verify an approval
 * from (dirty upper bytes, the zero address, a key off the P-256 curve) is
 * refused too. Refused here rather than inside an open dialog.
 */
function requireCommitment(value: unknown, method: string, field: string): Hex {
    if (isHexString(value) && value.length % 2 === 0) {
        const length = size(value);
        const commitment = length === 20 ? pad(value, { size: 32 }) : value;
        if (length === 20 || length === 32 || length === 64) {
            const problem = recoveryCommitmentProblem(commitment);
            if (problem) throw standardErrors.rpc.invalidParams(`${method}: ${field} ${problem}`);
            return commitment;
        }
    }
    throw standardErrors.rpc.invalidParams(
        `${method}: ${field} must be a 20-byte address, a 32-byte padded address or a 64-byte public key`
    );
}

/**
 * The provider a dApp may name: only `SIGNATURE_RECOVERY_PROVIDER_ADDRESS`.
 * The manager accepts any contract as a provider, and a provider that accepts
 * any proof would let whoever proposed it recover the account.
 */
function optionalRecoveryProvider(value: unknown, method: string, field: string): Address | undefined {
    const provider = optionalHexAddress(value, method, field);
    if (provider !== undefined && !isSignatureRecoveryProvider(provider)) {
        throw standardErrors.rpc.invalidParams(
            `${method}: ${field} must be the signature recovery provider ${SIGNATURE_RECOVERY_PROVIDER_ADDRESS}`
        );
    }
    return provider;
}

function requireDelay(value: unknown, method: string, field: string): number {
    // Bounded to the uint32 the manager stores: the ABI encoder would otherwise
    // throw an untyped error from inside the dialog instead of -32602 here.
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_RECOVERY_DELAY) {
        throw standardErrors.rpc.invalidParams(
            `${method}: ${field} must be a whole number of seconds between 0 and ${MAX_RECOVERY_DELAY}`
        );
    }
    return value;
}

function requireThreshold(value: unknown, method: string): number {
    if (value === undefined || value === null) {
        throw standardErrors.rpc.invalidParams(`${method}: threshold is required`);
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw standardErrors.rpc.invalidParams(`${method}: threshold must be a positive integer`);
    }
    return value;
}

/**
 * The methods. An empty list is refused: a config with no methods can never be
 * valid, since the threshold must be at least one. A method repeated within the
 * list is refused too, because the manager rejects the second add.
 */
function requireRecoveries(value: unknown, method: string): RecoveryMethodInput[] {
    if (value === undefined || value === null) {
        throw standardErrors.rpc.invalidParams(`${method}: recoveries is required`);
    }
    if (!Array.isArray(value)) {
        throw standardErrors.rpc.invalidParams(`${method}: recoveries must be an array`);
    }
    if (value.length === 0) {
        throw standardErrors.rpc.invalidParams(`${method}: recoveries must not be empty`);
    }

    const seen = new Set<string>();
    return value.map((entry, index) => {
        const field = `recoveries[${index}]`;
        if (!isRecord(entry)) {
            throw standardErrors.rpc.invalidParams(`${method}: ${field} must be an object`);
        }
        const commitment = requireCommitment(entry.commitment, method, `${field}.commitment`);
        const delay = requireDelay(entry.delay, method, `${field}.delay`);
        const provider = optionalRecoveryProvider(entry.provider, method, `${field}.provider`);

        const key = methodKey(provider ?? SIGNATURE_RECOVERY_PROVIDER_ADDRESS, commitment);
        if (seen.has(key)) {
            throw standardErrors.rpc.invalidParams(`${method}: ${field} repeats an earlier method`);
        }
        seen.add(key);

        return { commitment, delay, ...(provider && { provider }) };
    });
}

/**
 * The desired recovery config, held to the rules both setup entry points share,
 * `Account.setupRecovery` and wallet_setupRecovery: at least one method, none
 * listed twice; each commitment one the signature provider could verify an
 * approval from, a 20-byte address padded to 32 bytes; each wait a whole number
 * of seconds the manager can store; no provider but the signature provider;
 * and a threshold that is a whole number from 1 to the number of methods.
 *
 * It reads nothing, so a config is refused before anything is read or signed.
 *
 * @param label - The entry point, named at the start of every refusal
 * @returns The config with each commitment in its canonical form (see toOwnerBytes)
 * @throws -32602 naming the field
 * @internal
 */
export function normalizeRecoveryConfig(recoveries: unknown, threshold: unknown, label: string): RecoveryConfig {
    const methods = requireRecoveries(recoveries, label);
    const approvals = requireThreshold(threshold, label);

    if (approvals > methods.length) {
        throw standardErrors.rpc.invalidParams(
            `${label}: threshold ${approvals} exceeds the ${methods.length} recovery methods proposed`
        );
    }

    return { recoveries: methods, threshold: approvals };
}

/**
 * Validates wallet_setupRecovery params. Runs in `validateSigningRequest`, so a
 * malformed or missing config is refused with -32602 before any dialog opens,
 * in both modes. The config is held to `normalizeRecoveryConfig`, the rules
 * `Account.setupRecovery` applies too.
 *
 * The screen displays and approves, as for wallet_grantPermissions, so the
 * whole end state is required. Keys unrelated to it, such as an `address` or a
 * `chainId`, are not read.
 */
export function normalizeSetupRecoveryParams(params: unknown): NormalizedSetupRecoveryParams {
    const envelope = requireParamsObject(params, SETUP_METHOD);
    const { recoveries, threshold } = normalizeRecoveryConfig(envelope.recoveries, envelope.threshold, SETUP_METHOD);

    return { recoveries, threshold, capabilities: envelope.capabilities as RequestCapabilities | undefined };
}

/**
 * Validates wallet_cancelRecovery params.
 *
 * The veto is about one ceremony, so a missing request id is a malformed
 * request, not an absence: refused here with -32602 before any dialog opens,
 * the way `wallet_revokePermissions` refuses a missing permission id.
 */
export function normalizeCancelRecoveryParams(params: unknown): NormalizedCancelRecoveryParams {
    const envelope = requireParamsObject(params, CANCEL_METHOD);
    return {
        requestId: requireHexBytes32(envelope.requestId, CANCEL_METHOD, 'requestId'),
        capabilities: envelope.capabilities as RequestCapabilities | undefined,
    };
}

/**
 * Validates wallet_startRecovery params. Runs in `validateSigningRequest`, so a
 * malformed account is refused with -32602 before any screen opens, in both
 * modes.
 *
 * The account is optional, and so is the envelope that carries it: without
 * one, the screen asks which account to recover.
 */
export function normalizeStartRecoveryParams(params: unknown): NormalizedStartRecoveryParams {
    if (params === undefined || (Array.isArray(params) && params.length === 0)) return {};
    const envelope = requireParamsObject(params, START_METHOD);
    const account = optionalHexAddress(envelope.account, START_METHOD, 'account');
    return account ? { account: getAddress(account) } : {};
}

/**
 * Validates wallet_approveRecovery and wallet_getRecoveryStatus params.
 *
 * Both are about one ceremony, so a missing request id is a malformed request,
 * as for the veto: refused here with -32602 before any screen opens or
 * anything is read.
 */
export function normalizeRecoveryRequestParams(
    params: unknown,
    method: 'wallet_approveRecovery' | 'wallet_getRecoveryStatus'
): NormalizedRecoveryRequestParams {
    const envelope = requireParamsObject(params, method);
    return { requestId: requireHexBytes32(envelope.requestId, method, 'requestId') };
}

/**
 * Validates wallet_getRecovery params: the account to read, when the request
 * names one. A request that names none reads the connected account, so the
 * absence is not refused here. The address is checked before it goes into a
 * request path.
 */
export function normalizeGetRecoveryParams(params: unknown): NormalizedGetRecoveryParams {
    const requested = Array.isArray(params) && isRecord(params[0]) ? params[0].address : undefined;
    const address = optionalHexAddress(requested, GET_METHOD, 'address');
    return address ? { address } : {};
}

/**
 * Validates the params of a recovery method with that method's normalizer;
 * undefined for any other method. The one place a recovery method is matched
 * to its normalizer: the signer runs it before a screen opens, and the provider
 * before it signs anyone in or exchanges keys with keys, so a request that is
 * refused prompts and opens nothing, in both modes.
 *
 * @throws -32602 when the method's normalizer refuses the params
 */
export function normalizeRecoveryParams(request: RequestArguments): NormalizedRecoveryParams | undefined {
    switch (request.method) {
        case SETUP_METHOD:
            return { method: SETUP_METHOD, params: normalizeSetupRecoveryParams(request.params) };
        case CANCEL_METHOD:
            return { method: CANCEL_METHOD, params: normalizeCancelRecoveryParams(request.params) };
        case START_METHOD:
            return { method: START_METHOD, params: normalizeStartRecoveryParams(request.params) };
        case APPROVE_METHOD:
            return { method: APPROVE_METHOD, params: normalizeRecoveryRequestParams(request.params, APPROVE_METHOD) };
        case STATUS_METHOD:
            return { method: STATUS_METHOD, params: normalizeRecoveryRequestParams(request.params, STATUS_METHOD) };
        case GET_METHOD:
            return { method: GET_METHOD, params: normalizeGetRecoveryParams(request.params) };
        default:
            return undefined;
    }
}

/**
 * Handle wallet_getRecovery request
 *
 * Reads the account named in the params, or the connected account when the
 * params name none; refuses when there is neither, as `wallet_getPermissions`
 * does. The address is checked before it goes into a request path.
 *
 * Each request carries `onChain`, as `Account.getRecovery` returns it: the
 * manager's own answer on every network of the request, so a request live on
 * a network shows whatever the backend reports there. A network that could not
 * be read says `pending: null`.
 *
 * @param request - The wallet_getRecovery request
 * @param apiKey - API key for the recovery backend, if the caller has one
 * @param connectedAddress - Optional connected account address to inject if no address in params
 * @returns The config on every supported chain and the requests that can still complete
 * @throws {RecoveryBackendError} when the config or a page of the list cannot be read
 */
export async function handleGetRecoveryRequest(
    request: RequestArguments,
    apiKey: string | undefined,
    connectedAddress?: Address
): Promise<RecoveryState> {
    const address = normalizeGetRecoveryParams(request.params).address ?? connectedAddress;
    if (!address) {
        throw standardErrors.rpc.invalidParams({ message: `${GET_METHOD} requires an address parameter` });
    }

    const [{ chains }, listed] = await Promise.all([
        getRecoveryConfig(address, apiKey),
        listAllCeremonies(address, { pending: true }, apiKey),
    ]);
    return { chains, pending: await withOnChain(listed, apiKey) };
}

/**
 * Each listed request with `onChain`: the request as every network of it
 * holds it on chain. Shared by `handleGetRecoveryRequest` and
 * `Account.getRecovery`, so both answer the same.
 * @internal
 */
export async function withOnChain(listed: CeremonyListEntry[], apiKey?: string): Promise<PendingRecoveryRequest[]> {
    return await Promise.all(
        listed.map(async (entry) => ({ ...entry, onChain: await readRecoveryRequestNetworks(entry, apiKey) }))
    );
}

/**
 * Handle wallet_getRecoveryStatus request
 *
 * Reads one request's progress: the approvals collected and its state on every
 * chain. The request id names the ceremony, so it needs no session, as for a
 * recovering user or a guardian following the shared link.
 *
 * @param request - The wallet_getRecoveryStatus request
 * @param apiKey - API key for the recovery backend, if the caller has one
 * @returns The ceremony, as getCeremony returns it
 * @throws {RecoveryBackendError} when the ceremony cannot be read
 */
export async function handleGetRecoveryStatusRequest(
    request: RequestArguments,
    apiKey: string | undefined
): Promise<Ceremony> {
    const { requestId } = normalizeRecoveryRequestParams(request.params, STATUS_METHOD);
    return await getCeremony(requestId, apiKey);
}
