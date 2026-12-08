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
import { SUPPORTED_CHAINS } from '../account/smartAccount.js';
import { restCall } from '../api/index.js';
import { standardErrorCodes } from '../errors/constants.js';
import { standardErrors } from '../errors/errors.js';
import { RecoveryBackendError, recoveryBackendRpcCode } from '../errors/recoveryBackendError.js';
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
 * 50 ceremonies, so this is room for 1,000; past it the read stops rather than
 * follow a server that never stops paging. The open requests of an account are
 * read this way, through the backend's `pending` filter, which looks through at
 * most 500 of the account's requests per page: past this many pages the read
 * of the open requests says so (`pendingIncomplete`).
 */
export const MAX_CEREMONY_LIST_PAGES = 20;

/**
 * How long a request's guardian approvals stay valid once it is opened, in
 * seconds: 30 days. The backend sets a ceremony's expiry this long after its
 * creation, and lists ceremonies newest first, so the read of recent requests
 * stops at the first one opened longer ago than this.
 */
export const RECOVERY_APPROVAL_LIFETIME_SECONDS = 2_592_000;

/**
 * The most pages of the account's whole ceremony list the read of recent
 * requests follows, newest first: room for 200 requests opened within
 * `RECOVERY_APPROVAL_LIFETIME_SECONDS`. Past it the read stops and says so
 * (`recentIncomplete`); the open requests are read on their own and are never
 * cut by it.
 */
export const MAX_RECENT_REQUEST_PAGES = 4;

/**
 * The most requests whose approvers a recovery change reads, one ceremony read
 * each. Past it the rest are not read, and the change is planned as for
 * requests that could not be read (`unreadRequests`).
 */
export const MAX_RECOVERY_APPROVER_READS = 20;

/**
 * How many of those ceremony reads are in flight at once.
 * @internal
 */
export const RECOVERY_APPROVER_READ_CONCURRENCY = 4;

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
 *
 * Read with the backend's word for the network (`readRecoveryRequestNetworks`,
 * `readRecoveryRequests`), a network where the backend says the request landed
 * and the manager holds none is told apart: the request's new key is an owner
 * of the account there (`executed`), or the read is shown to be from after the
 * request landed (`pending: false`), or neither is known (`pending: null`).
 */
export type RecoveryRequestOnChain = {
    chainId: number;
    /**
     * true: the manager holds the request, and anyone can execute it from
     * `executeAt`, whatever the backend says; false: it holds none by this id;
     * null: nothing is known, because the read failed, or because the manager
     * holds none on a network where the backend says the request landed while
     * nothing shows the read was made after it landed (a node behind).
     */
    pending: boolean | null;
    /** When the request becomes executable, ISO 8601; null unless pending */
    executeAt: string | null;
    /**
     * Set, with `pending: false`, where the backend says the request landed
     * and has not seen it executed or cancelled, the manager holds none, and
     * the request's new key (`subject`) is an owner of the account at the same
     * block: the recovery completed there, whatever the backend reports yet.
     */
    executed?: true;
};

/** One request of the account that is open somewhere, as Account.getRecovery returns it. */
export type PendingRecoveryRequest = CeremonyListEntry & {
    /**
     * Set by Account.getRecovery: the request as the manager holds it on
     * chain, whatever the backend status there, on every network of `chains`
     * and then every other network of the account's recovery config
     */
    onChain?: RecoveryRequestOnChain[];
    /**
     * Set by Account.getRecovery when there are any: the networks where the
     * manager may hold the request and could not be read, ascending. Nothing
     * is known there, so the request counts as open while any is listed.
     */
    uncheckedChainIds?: number[];
};

/**
 * A request that no network holds, by the backend and on chain, while the
 * guardian approvals collected for it have not expired, or their expiry
 * could not be read. Until `expiry` those approvals can still open it on a
 * network whose manager holds enough of the same guardians and where it was
 * never opened.
 */
export type ClosedRecoveryRequest = CeremonyListEntry & {
    /** The request as the manager holds it on every network of `chains` and of the account's recovery config */
    onChain: RecoveryRequestOnChain[];
    /**
     * Whether the approvals reached the threshold, as the backend's statuses
     * show it: true once a request was queued on a network; null when the
     * statuses do not say
     */
    thresholdReached: boolean | null;
};

/**
 * The account's requests a screen shows, in the two groups `readRecoveryRequests` sorts them into.
 *
 * Two lists are read. The requests the backend lists as open (collecting
 * approvals, queued, waiting out their delay, paused, or with a cancel that
 * did not land) are read whatever their age. A request the backend lists as
 * closed (executed, cancelled, failed, skipped, expired or not included on
 * each of its networks) is read only while it is recent: opened within
 * `RECOVERY_APPROVAL_LIFETIME_SECONDS` (30 days), among the newest
 * `MAX_RECENT_REQUEST_PAGES` pages of 50. A network's manager can still hold
 * a request the backend lists as closed; such a request is found only while
 * it is recent.
 */
export type RecoveryRequests = {
    /**
     * Open somewhere, newest first: every request read that the manager
     * holds on a network, that the backend lists as open on a network where
     * the manager does not answer that it holds none (or where the request
     * is still to be sent), or that a manager may hold on a network that
     * could not be read (`uncheckedChainIds`).
     */
    pending: PendingRecoveryRequest[];
    /**
     * Held nowhere, while its approvals have not expired or their expiry
     * could not be read; newest first. Read from the recent requests.
     */
    closedWithValidApprovals: ClosedRecoveryRequest[];
    /**
     * True when the requests the backend lists as open could not all be
     * read: the list was still paging after `MAX_CEREMONY_LIST_PAGES` pages.
     * `pending` then holds the ones read, and there may be more.
     */
    pendingIncomplete: boolean;
    /**
     * True when the account's recent requests could not be read in full: a
     * page failed, or the list was still paging after
     * `MAX_RECENT_REQUEST_PAGES` pages. A recent request the backend lists
     * as closed may then be missing, from `closedWithValidApprovals` and,
     * when a network's manager still holds it, from `pending`.
     */
    recentIncomplete: boolean;
};

/**
 * What Account.getRecovery returns
 */
export type RecoveryState = {
    /** The recovery config on every recovery-supported chain */
    chains: RecoveryChainConfig[];
    /**
     * The account's requests that are open somewhere: what
     * `RecoveryRequests.pending` says; newest first
     */
    pending: PendingRecoveryRequest[];
    /**
     * Set by Account.getRecovery and wallet_getRecovery: the requests held
     * nowhere whose approvals have not expired; newest first
     */
    closedWithValidApprovals?: ClosedRecoveryRequest[];
    /** Set by Account.getRecovery and wallet_getRecovery: see `RecoveryRequests.pendingIncomplete` */
    pendingIncomplete?: boolean;
    /** Set by Account.getRecovery and wallet_getRecovery: see `RecoveryRequests.recentIncomplete` */
    recentIncomplete?: boolean;
};

/**
 * What Account.cancelRecoveryOnNetwork resolves with once its transaction
 * succeeded: the transaction, and the request as the manager on that network
 * holds it after it.
 */
export type RecoveryNetworkCancelResult = {
    chainId: number;
    /** The transaction that carried the cancel */
    transactionHash: Hex;
    /**
     * Read again once the transaction succeeded, at the block it landed in:
     * true when the manager holds no request by this id any more, false when
     * it still does, null when the read failed, as it does on a node that has
     * not reached that block
     */
    gone: boolean | null;
};

/**
 * Thrown by Account.cancelRecoveryOnNetwork when its transaction landed and
 * reverted: the cancel did not take effect, and the request is as it was.
 * Carries -32003 for JSON-RPC callers, and its name, request, network and
 * transaction as `data`.
 */
export class RecoveryNetworkCancelError extends Error {
    /** -32003, the transaction was rejected */
    readonly code = standardErrorCodes.rpc.transactionRejected;
    /** The request the cancel was for */
    readonly requestId: Hex;
    /** The network the transaction was sent on */
    readonly chainId: number;
    /** The transaction that reverted */
    readonly transactionHash: Hex;
    /** What the error carries across the JSON-RPC boundary */
    readonly data: { name: 'RecoveryNetworkCancelError'; requestId: Hex; chainId: number; transactionHash: Hex };

    constructor(requestId: Hex, chainId: number, transactionHash: Hex) {
        super(`The cancel of recovery request ${requestId} on chain ${chainId} reverted in ${transactionHash}`);
        this.name = 'RecoveryNetworkCancelError';
        this.requestId = requestId;
        this.chainId = chainId;
        this.transactionHash = transactionHash;
        this.data = { name: 'RecoveryNetworkCancelError', requestId, chainId, transactionHash };
    }
}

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
 * Thrown by `listAllCeremonies` when the account's ceremony list could not be
 * read in full: the backend was still paging after `MAX_CEREMONY_LIST_PAGES`
 * pages. A caller that needs every ceremony gets this rather than part of the
 * list. Carries -32603 for JSON-RPC callers, and its name and account as
 * `data`, so `describeRecoveryError` reads it on either side of the provider.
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
 * Which check a recovery config the backend answered failed:
 * - `recovery-id`: a guardian's id is not the one its account, provider and
 *   commitment hash to.
 * - `chain`: the recovery manager on the network holds other guardians, or
 *   another threshold, than the backend answered.
 */
export type RecoveryConfigMismatch = 'recovery-id' | 'chain';

/**
 * Thrown when the backend's answer about an account's guardians on a network
 * is not what that network holds: a guardian whose id does not hash from its
 * own fields, or a manager whose guardians or threshold differ. Nothing is
 * planned or signed from such an answer. Carries -32603 for JSON-RPC callers,
 * and its name, account, network and check as `data`, so
 * `describeRecoveryError` reads it on either side of the provider.
 */
export class RecoveryConfigMismatchError extends Error {
    /** -32603, the JSON-RPC internal error */
    readonly code = standardErrorCodes.rpc.internal;
    /** The account whose config was read */
    readonly account: Address;
    /** The network whose config does not check out */
    readonly chainId: number;
    /** Which check failed */
    readonly mismatch: RecoveryConfigMismatch;
    /** What the error carries across the JSON-RPC boundary */
    readonly data: {
        name: 'RecoveryConfigMismatchError';
        account: Address;
        chainId: number;
        mismatch: RecoveryConfigMismatch;
    };

    constructor(account: Address, chainId: number, mismatch: RecoveryConfigMismatch) {
        super(
            mismatch === 'recovery-id'
                ? `The recovery backend answered a guardian of ${account} on chain ${chainId} whose id does not match it; nothing is planned from that answer`
                : `The recovery manager on chain ${chainId} holds other guardians or another threshold for ${account} than the recovery backend answered; nothing is signed`
        );
        this.name = 'RecoveryConfigMismatchError';
        this.account = account;
        this.chainId = chainId;
        this.mismatch = mismatch;
        this.data = { name: 'RecoveryConfigMismatchError', account, chainId, mismatch };
    }
}

/**
 * Thrown by Account.syncRecovery when a group after the first could not be
 * signed or relayed: the groups before it are already relayed, and `sent`
 * lists them, so a screen follows those batches and offers the rest again.
 * Carries the code of the failure it wraps (-32603 when that has none), and
 * its name, what was sent and the failure's own `data` as `data`.
 */
export class RecoverySyncIncompleteError extends Error {
    /** The JSON-RPC code of the failure that stopped the repair */
    readonly code: number;
    /** The batches relayed before the failure, in the order they were signed */
    readonly sent: RecoverySyncResult['batches'];
    /** What the error carries across the JSON-RPC boundary; `cause` is the failure's own `data`, or null */
    readonly data: {
        name: 'RecoverySyncIncompleteError';
        sent: RecoverySyncResult['batches'];
        cause: unknown;
    };

    constructor(
        sent: RecoverySyncResult['batches'],
        /** The failure that stopped the repair */
        public override readonly cause: unknown
    ) {
        super(
            `Repaired ${sent.length} group${sent.length === 1 ? '' : 's'} of networks, then stopped: ${
                cause instanceof Error ? cause.message : String(cause)
            }`
        );
        this.name = 'RecoverySyncIncompleteError';
        const code =
            cause instanceof RecoveryBackendError
                ? recoveryBackendRpcCode(cause)
                : isRecord(cause) && typeof cause.code === 'number'
                  ? cause.code
                  : undefined;
        this.code = code ?? standardErrorCodes.rpc.internal;
        this.sent = sent;
        const causeData =
            cause instanceof RecoveryBackendError
                ? cause.toRpcData()
                : isRecord(cause) && 'data' in cause
                  ? (cause.data ?? null)
                  : null;
        this.data = { name: 'RecoverySyncIncompleteError', sent, cause: causeData };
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
 * How the base of a recovery change was picked, among the networks that can
 * take a change and hold guardians (all that can take a change when none
 * holds any):
 * - `majority`: more than half of those networks hold its config.
 * - `plurality`: more of them hold its config than hold any other, but not
 *   more than half.
 * - `tie`: another config is held by as many of them; the base is the
 *   connected network's config when it is one of them, else the lowest chain
 *   id's. A screen asks which one to keep.
 * - `chosen`: the caller named it (`baseChainId`).
 */
export type RecoveryBaseChoice = 'majority' | 'plurality' | 'tie' | 'chosen';

/**
 * One config the base of a recovery change can be: the networks that can take
 * a change and hold it, ascending, and the config of the lowest of them.
 */
export type RecoveryBaseOption = {
    chainIds: number[];
    config: ReachableRecoveryChainConfig;
};

/**
 * The networks a recovery change goes to. `base` is the config the change is
 * planned from; absent when no network is ready, so nothing can be relayed.
 */
export type RecoveryNetworksPlan = {
    base?: ReachableRecoveryChainConfig;
    networks: RecoveryNetwork[];
    /**
     * Set by `planRecoveryNetworks` when there is a base: whether it is the
     * connected network. False when more networks share another config, the
     * caller chose another, or the connected one cannot take a change, so a
     * screen can say which network the change is planned from and why.
     */
    connectedIsBase?: boolean;
    /** Set by `planRecoveryNetworks` when there is a base: how it was picked */
    baseChoice?: RecoveryBaseChoice;
    /**
     * Set by `planRecoveryNetworks` when there is a base: every config with
     * guardians the base can be, held by the most networks first, then by the
     * lowest chain id; empty when no network that can take a change holds
     * guardians. More than one when those networks hold different guardians
     * or thresholds; pass a `chainIds` entry of any of them as `baseChainId`
     * to plan from it.
     */
    baseOptions?: RecoveryBaseOption[];
};

/**
 * Where one signed recovery change can be relayed. The backend dry-runs a
 * batch on every network it names and rejects the whole batch if one fails,
 * so only networks where it passes are `ready`: deployed, the manager an
 * owner, the signing key an owner, and the same config as the base. A network
 * that did not answer the config read, or whose owner read failed, is
 * `unreachable`, never assumed to be undeployed, unenrolled or not owned.
 *
 * The base is chosen among the networks that could take a change. A network
 * with no guardians is never the base while another of them holds some, so a
 * network the account started using after setup never hides the guardians it
 * has elsewhere: it is `behind` instead. Among the networks with guardians, or
 * among all of them when none has any, the base is the config the most of
 * them share; the connected network wins only a tie; then the lowest chain
 * id. `baseChoice` says whether more than half of them hold it, the most of
 * them do, or it is a tie, and `baseOptions` lists every config with
 * guardians the base can be, so a screen can let the owner pick:
 * `baseChainId` plans from the network the caller names instead.
 *
 * @param signerIsOwner - Whether the signing key owns the account, per chain
 * id; null for a network whose owner read failed, which is `unreachable`. A
 * deployed, enrolled network missing from it counts as not owned.
 * @param baseChainId - The network to plan from instead of the default: one
 * that can take a change and holds guardians
 * @throws -32602 when `baseChainId` names a network that cannot take a change or holds no guardians
 */
export function planRecoveryNetworks(
    chains: RecoveryChainConfig[],
    signerIsOwner: ReadonlyMap<number, boolean | null>,
    connectedChainId: number,
    baseChainId?: number
): RecoveryNetworksPlan {
    const reachable = (chain: RecoveryChainConfig): RecoveryNetworkStatus => {
        if (chain.status !== 'OK') return 'unreachable';
        if (!chain.deployed) return 'not-deployed';
        if (!chain.enrolled) return 'not-available';
        const owned = signerIsOwner.get(chain.chainId);
        if (owned === null) return 'unreachable';
        if (owned !== true) return 'not-owner';
        return 'ready';
    };

    const candidates = chains.filter((chain): chain is ReachableRecoveryChainConfig => reachable(chain) === 'ready');
    const picked = recoveryBase(candidates, connectedChainId, baseChainId);
    const base = picked?.base;

    const networks = chains.map((config) => {
        const status = reachable(config);
        return {
            chainId: config.chainId,
            status: status === 'ready' && base && config.status === 'OK' ? syncStatus(config, base) : status,
            config,
        } satisfies RecoveryNetwork;
    });

    return picked
        ? {
              base: picked.base,
              networks,
              connectedIsBase: picked.base.chainId === connectedChainId,
              baseChoice: picked.choice,
              baseOptions: picked.options,
          }
        : { networks };
}

/**
 * The network a change is planned from, among those that can take one, how it
 * was picked, and every config it could be: see `planRecoveryNetworks`.
 * @throws -32602 when `baseChainId` is not among those that can take a change and hold guardians
 */
function recoveryBase(
    candidates: ReachableRecoveryChainConfig[],
    connectedChainId: number,
    baseChainId?: number
): { base: ReachableRecoveryChainConfig; choice: RecoveryBaseChoice; options: RecoveryBaseOption[] } | undefined {
    const guarded = candidates.filter((chain) => chain.recoveries.length > 0);
    // Only a config with guardians can be named as `baseChainId`, so only those are offered.
    const options = recoveryBaseOptions(guarded);

    if (baseChainId !== undefined) {
        const chosen = guarded.find((chain) => chain.chainId === baseChainId);
        if (!chosen) {
            throw standardErrors.rpc.invalidParams({
                message: `Chain ${baseChainId} cannot be the network a recovery change is planned from: it must be one that can take a change and holds guardians`,
            });
        }
        return { base: chosen, choice: 'chosen', options };
    }

    const pool = guarded.length > 0 ? guarded : candidates;
    const held = guarded.length > 0 ? options : recoveryBaseOptions(pool);
    if (held.length === 0) return undefined;

    const most = held[0].chainIds.length;
    const tied = held.filter((option) => option.chainIds.length === most);
    const connected = tied.flatMap((option) => option.chainIds).includes(connectedChainId);
    const base = connected ? pool.find((chain) => chain.chainId === connectedChainId) : held[0].config;
    const choice: RecoveryBaseChoice = tied.length > 1 ? 'tie' : most * 2 > pool.length ? 'majority' : 'plurality';
    return { base: base ?? held[0].config, choice, options };
}

/** The distinct configs of `pool`, held by the most networks first, then by the lowest chain id. */
function recoveryBaseOptions(pool: readonly ReachableRecoveryChainConfig[]): RecoveryBaseOption[] {
    const options: RecoveryBaseOption[] = [];
    for (const chain of [...pool].sort((a, b) => a.chainId - b.chainId)) {
        const option = options.find((held) => sameRecoveryConfig(held.config, chain));
        if (option) option.chainIds.push(chain.chainId);
        else options.push({ chainIds: [chain.chainId], config: chain });
    }
    return options.sort((a, b) => b.chainIds.length - a.chainIds.length || a.chainIds[0] - b.chainIds[0]);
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
    /**
     * Set when the plan was given the approvals in force (`Account.getRecoverySyncPlan`
     * gives them): the requests the repair would let be opened on a network
     * it writes to; empty when there are none. `Account.syncRecovery` refuses
     * while there are any unless the caller acknowledges each by its id.
     */
    openableRequests?: RecoveryOpenableRequest[];
    /**
     * Set with `openableRequests`: true when some of the account's requests
     * whose approvals may be valid could not be read, and the repair adds a
     * guardian or lowers a threshold on a network it writes to, so one of them
     * could be opened there. `Account.syncRecovery` refuses unless the caller
     * acknowledges it with `'unread-requests'`.
     */
    unreadRequests?: boolean;
};

/**
 * What a recovery setup or edit would do before anything is signed: the base
 * config it is planned from, the changes and the ops of its one signature,
 * the networks it is relayed to, and the networks it leaves as they are.
 */
export type RecoverySetupPlan = {
    /** The config the change is planned from; absent when no network can take a change */
    base?: ReachableRecoveryChainConfig;
    /** The changes, as a confirm screen lists them; empty when the networks already hold the config */
    changes: RecoveryChange[];
    /** The ops the owner signs, in order */
    ops: AdminOp[];
    /** The networks the change is relayed to: every `ready` one, in the order the networks were read */
    chainIds: number[];
    /** The networks left as they are that a screen should name, and why */
    skipped: RecoverySkippedNetwork[];
    /** Set when the plan was given the approvals in force: see `RecoverySyncPlan.openableRequests` */
    openableRequests?: RecoveryOpenableRequest[];
    /** Set with `openableRequests`: see `RecoverySyncPlan.unreadRequests` */
    unreadRequests?: boolean;
};

/**
 * A request whose guardian approvals have not expired, and who gave them:
 * what decides whether writing a config to a network lets the request be
 * opened there. `Account` reads it for every request of the account whose
 * approvals are valid, open somewhere or closed everywhere.
 */
export type RecoveryApprovalsInForce = {
    requestId: Hex;
    /** When the approvals expire, ISO 8601: from then on they open nothing */
    expiry: string;
    /** The guardians that approved (provider and commitment); null when they could not be read */
    approvedBy: Array<Pick<RecoveryMethod, 'provider' | 'commitment'>> | null;
    /** The networks where the request was opened: the manager there spent its approvals */
    openedOn: number[];
};

/**
 * A request a recovery change would let be opened: its approvals, valid until
 * `expiry`, reach the threshold the change writes to `chainIds`, where the
 * request was never opened, and do not reach the threshold those networks
 * hold now. A request whose approvers could not be read is listed for a
 * network where the change adds a guardian or lowers the threshold. To go
 * ahead, wait until `expiry`, change the guardians, or acknowledge it by its
 * id once a screen showed it.
 */
export type RecoveryOpenableRequest = {
    requestId: Hex;
    /** When the approvals expire, ISO 8601 */
    expiry: string;
    /** The networks of the change where the request could then be opened, ascending */
    chainIds: number[];
};

/**
 * The batch a screen showed, as `Account.setupRecovery` and
 * `Account.syncRecovery` compare it with the one they would sign: the ops in
 * order and the networks they go to. A `RecoverySetupPlan`, or a group of a
 * `RecoverySyncPlan`, is one.
 */
export type RecoveryShownBatch = {
    ops: readonly AdminOp[];
    chainIds: readonly number[];
};

/** Whether approvals given by `approvedBy` reach the threshold of `config`. */
function approvalsReach(
    approvedBy: ReadonlyArray<Pick<RecoveryMethod, 'provider' | 'commitment'>>,
    config: { recoveries: ReadonlyArray<{ provider?: Address; commitment: Hex }>; threshold: number }
): boolean {
    const held = new Set(
        config.recoveries.map((method) =>
            methodKey(method.provider ?? SIGNATURE_RECOVERY_PROVIDER_ADDRESS, method.commitment)
        )
    );
    const counted = new Set(
        approvedBy.map((guardian) => methodKey(guardian.provider, guardian.commitment)).filter((key) => held.has(key))
    );
    return config.recoveries.length > 0 && counted.size >= config.threshold;
}

/**
 * Whether writing `written` over `current` adds a guardian there or lowers its
 * threshold: the only changes that can let approvals reach a threshold they do
 * not reach now, whoever gave them.
 */
function addsGuardianOrLowersThreshold(
    current: ReachableRecoveryChainConfig,
    written: { recoveries: ReadonlyArray<{ provider?: Address; commitment: Hex }>; threshold: number }
): boolean {
    const held = new Set(current.recoveries.map((method) => methodKey(method.provider, method.commitment)));
    return (
        written.threshold < current.threshold ||
        written.recoveries.some(
            (method) => !held.has(methodKey(method.provider ?? SIGNATURE_RECOVERY_PROVIDER_ADDRESS, method.commitment))
        )
    );
}

/**
 * The requests a recovery change would let be opened: for each network it
 * writes to, a request whose approvals reach the threshold written there,
 * that was never opened there, and whose approvals do not already reach the
 * threshold the network holds now. A request whose approvers could not be
 * read counts as reaching the threshold written to a network where the change
 * adds a guardian or lowers the threshold, and as reaching it nowhere else.
 *
 * @param approvals - The requests whose approvals are in force
 * @param writes - Each network the change writes to: its config now, and the config written
 */
export function recoveryOpenableRequests(
    approvals: readonly RecoveryApprovalsInForce[],
    writes: ReadonlyArray<{ chainId: number; current: ReachableRecoveryChainConfig; written: RecoveryConfig }>
): RecoveryOpenableRequest[] {
    return approvals.flatMap((request): RecoveryOpenableRequest[] => {
        const chainIds = writes
            .filter(({ chainId, current, written }) => {
                if (request.openedOn.includes(chainId)) return false;
                if (request.approvedBy === null) return addsGuardianOrLowersThreshold(current, written);
                return approvalsReach(request.approvedBy, written) && !approvalsReach(request.approvedBy, current);
            })
            .map(({ chainId }) => chainId)
            .sort((a, b) => a - b);
        return chainIds.length > 0 ? [{ requestId: request.requestId, expiry: request.expiry, chainIds }] : [];
    });
}

/**
 * Whether a change can let any request be opened that cannot be opened now:
 * on a network it writes to, it adds a guardian or lowers the threshold.
 * Approvals that do not reach the threshold a network holds cannot reach it
 * once guardians are only removed, the threshold only raised, or a wait
 * changed, so a change that does none of the others opens nothing, whoever
 * approved what, and is planned without reading the account's requests.
 *
 * @param writes - Each network the change writes to: its config now, and the config written
 * @internal
 */
export function recoveryChangeCanOpenRequests(
    writes: ReadonlyArray<{ current: ReachableRecoveryChainConfig; written: RecoveryConfig }>
): boolean {
    return writes.some(({ current, written }) => addsGuardianOrLowersThreshold(current, written));
}

/**
 * Whether requests that could not be read could be opened by a change: one of
 * its writes adds a guardian or lowers the threshold. False when every
 * request whose approvals may be valid was read.
 */
function unreadRequestsOpenable(
    approvalsIncomplete: boolean,
    writes: ReadonlyArray<{ current: ReachableRecoveryChainConfig; written: RecoveryConfig }>
): boolean {
    return approvalsIncomplete && recoveryChangeCanOpenRequests(writes);
}

/**
 * What `Account.setupRecovery` signs for a desired config, planned from the
 * networks read (`planRecoveryNetworks` or `Account.getRecoveryNetworks`):
 * the changes from the base's config, relayed to every `ready` network, and
 * the networks left as they are. Signs nothing.
 *
 * @param approvals - The requests whose approvals are in force; `openableRequests` and `unreadRequests` are set when given
 * @param approvalsIncomplete - Whether requests whose approvals may be valid could not be read
 * @throws -32602 for a desired config `assertRecoveryConfig` refuses
 */
export function planRecoverySetup(
    plan: RecoveryNetworksPlan,
    desired: RecoveryConfig,
    approvals?: readonly RecoveryApprovalsInForce[],
    approvalsIncomplete = false
): RecoverySetupPlan {
    const skipped = plan.networks.flatMap((network): RecoverySkippedNetwork[] =>
        network.status === 'behind' ||
        network.status === 'out-of-sync' ||
        network.status === 'not-owner' ||
        network.status === 'unreachable'
            ? [{ chainId: network.chainId, reason: network.status }]
            : []
    );
    const ready = plan.networks.filter((network) => network.status === 'ready');
    const chainIds = ready.map((network) => network.chainId);
    const { base } = plan;
    if (!base) return { changes: [], ops: [], chainIds: [], skipped };

    const changes = planRecoveryChanges(base, desired);
    const writes =
        changes.length === 0
            ? []
            : ready.flatMap((network) =>
                  network.config.status === 'OK'
                      ? [{ chainId: network.chainId, current: network.config, written: desired }]
                      : []
              );
    const openable =
        approvals === undefined
            ? {}
            : {
                  openableRequests: recoveryOpenableRequests(approvals, writes),
                  unreadRequests: unreadRequestsOpenable(approvalsIncomplete, writes),
              };
    return { base, changes, ops: changes.map(changeToOp), chainIds, skipped, ...openable };
}

/**
 * What a caller acknowledges before a recovery change goes ahead: the id of a
 * request in the plan's `openableRequests` that a screen showed, or
 * `'unread-requests'` once a screen said that some requests could not be read
 * (the plan's `unreadRequests`).
 */
export type RecoveryAcknowledgement = Hex | 'unread-requests';

/** Options of `Account.setupRecovery`. */
export type RecoverySetupOptions = {
    /**
     * The plan a screen showed (`Account.getRecoverySetupPlan`): the change is
     * refused with -32602 when the one planned when it signs differs, so what
     * is signed is what was shown
     */
    expected?: RecoveryShownBatch;
    /**
     * What the screen showed and the owner accepted: the id of each request of
     * the plan's `openableRequests` it listed, and `'unread-requests'` when it
     * said some requests could not be read. The change is refused with -32602
     * while a request the plan names, or `unreadRequests`, is not in it.
     */
    acknowledgeOpenableRequests?: readonly RecoveryAcknowledgement[];
    /**
     * The network whose guardians and threshold the change is planned from,
     * instead of the one most networks share: one that can take a change and
     * holds guardians (`RecoveryNetworksPlan.baseOptions`)
     */
    baseChainId?: number;
};

/** Options of `Account.syncRecovery`. */
export type RecoverySyncOptions = {
    /** The networks to repair; every one that differs from the base when omitted */
    chainIds?: number[];
    /**
     * The repair a screen showed (`Account.getRecoverySyncPlan`), group by
     * group: refused with -32602 when the groups planned when it signs differ
     */
    expected?: { groups: readonly RecoveryShownBatch[] };
    /** What the screen showed and the owner accepted: see `RecoverySetupOptions` */
    acknowledgeOpenableRequests?: readonly RecoveryAcknowledgement[];
    /** The network whose guardians and threshold the repair copies: see `RecoverySetupOptions` */
    baseChainId?: number;
};

/**
 * Whether a network's recovery manager holds `config`: the same methods, each
 * with the same provider, commitment and wait, and the same threshold.
 *
 * @param held - What the manager answered: `getRecoveries` and `recoveryThreshold`
 * @internal
 */
export function isRecoveryConfigHeld(
    config: Pick<ReachableRecoveryChainConfig, 'recoveries' | 'threshold'>,
    held: {
        recoveries: ReadonlyArray<{ provider: Address; commitment: Hex; delay: number | bigint }>;
        threshold: number | bigint;
    }
): boolean {
    const methods = (list: ReadonlyArray<{ provider: Address; commitment: Hex; delay: number | bigint }>) =>
        new Set(list.map((method) => `${methodKey(method.provider, method.commitment)}:${BigInt(method.delay)}`));
    const [expected, onChain] = [methods(config.recoveries), methods(held.recoveries)];
    return (
        BigInt(held.threshold) === BigInt(config.threshold) &&
        held.recoveries.length === config.recoveries.length &&
        expected.size === onChain.size &&
        [...expected].every((key) => onChain.has(key))
    );
}

/** Whether two batches carry the same ops in the same order to the same networks. @internal */
export function sameRecoveryBatch(shown: RecoveryShownBatch, planned: RecoveryShownBatch): boolean {
    const ids = (batch: RecoveryShownBatch) => [...batch.chainIds].sort((a, b) => a - b).join(',');
    return (
        shown.ops.length === planned.ops.length &&
        shown.ops.every(
            (op, i) =>
                op.opType === planned.ops[i].opType && op.data.toLowerCase() === planned.ops[i].data.toLowerCase()
        ) &&
        ids(shown) === ids(planned)
    );
}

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
 * @param approvals - The requests whose approvals are in force; `openableRequests` and `unreadRequests` are set when given
 * @param approvalsIncomplete - Whether requests whose approvals may be valid could not be read
 * @throws -32602 when the base's config cannot be copied (a method with another provider, or a commitment the provider cannot verify), or a network needs more than `MAX_RECOVERY_ADMIN_OPS` ops to match it
 */
export function planRecoverySync(
    plan: RecoveryNetworksPlan,
    chainIds?: readonly number[],
    approvals?: readonly RecoveryApprovalsInForce[],
    approvalsIncomplete = false
): RecoverySyncPlan {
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
        return {
            ...(base ? { base } : {}),
            groups: [],
            skipped,
            ...(approvals === undefined ? {} : { openableRequests: [], unreadRequests: false }),
        };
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
    const writes = targets.map((target) => ({ chainId: target.chainId, current: target, written: desired }));
    const openable =
        approvals === undefined
            ? {}
            : {
                  openableRequests: recoveryOpenableRequests(approvals, writes),
                  unreadRequests: unreadRequestsOpenable(approvalsIncomplete, writes),
              };
    return { base, groups, skipped, ...openable };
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
 * recovery methods relay one owner signature over an admin batch instead;
 * only `Account.cancelRecoveryOnNetwork` sends one of them.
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
 * chain it is sent on (`cancelRecoveryRequest`). `Account.cancelRecoveryOnNetwork`
 * sends it; `Account.cancelRecovery` relays one owner signature to every
 * network of the request instead.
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
 * Every method's `recoveryId` is the one the manager keys it by, hashed here
 * from the account, the method's provider and its commitment: a removal is
 * planned from that id, so an answer that names another is refused.
 *
 * @throws {RecoveryBackendError} when the read fails, after the retries a read gets, or answers a body that is not a list of chains
 * @throws {RecoveryConfigMismatchError} (-32603) when a method's `recoveryId` does not hash from the account, its provider and its commitment
 */
export async function getRecoveryConfig(account: Address, apiKey?: string): Promise<RecoveryConfigResponse> {
    const response = await recoveryCall(
        'GET_RECOVERY_CONFIG',
        () => restCall('GET_RECOVERY_CONFIG', 'GET', {}, apiKeyHeaders(apiKey), { account }),
        { accept: isRecoveryConfigBody }
    );
    const chains = response.chains.map((chain) =>
        chain.status === 'OK' ? { ...chain, recoveries: chain.recoveries.map(withRecognition) } : chain
    ) as RecoveryChainConfig[];
    for (const chain of chains) {
        if (chain.status === 'OK' && !chain.recoveries.every((method) => isRecoveryIdOf(account, method))) {
            throw new RecoveryConfigMismatchError(account, chain.chainId, 'recovery-id');
        }
    }
    return { ...response, chains } as RecoveryConfigResponse;
}

/** Whether a method's `recoveryId` is the one its account, provider and commitment hash to. */
function isRecoveryIdOf(account: Address, method: RecoveryMethod): boolean {
    try {
        return (
            typeof method.recoveryId === 'string' &&
            computeRecoveryId(account, method.provider, method.commitment).toLowerCase() ===
                method.recoveryId.toLowerCase()
        );
    } catch {
        return false;
    }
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
    const { ceremonies, complete } = await listCeremonyPages(account, filter, apiKey);
    if (!complete) throw new RecoveryListIncompleteError(account);
    return ceremonies;
}

/**
 * The ceremonies of the account that pass the filters, newest first, from at
 * most `MAX_CEREMONY_LIST_PAGES` pages: `complete` is false when the backend
 * was still paging after them, and `ceremonies` holds what those pages held.
 *
 * @throws {RecoveryBackendError} when a page cannot be read
 */
async function listCeremonyPages(
    account: Address,
    filter: CeremonyListFilter | undefined,
    apiKey: string | undefined
): Promise<{ ceremonies: CeremonyListEntry[]; complete: boolean }> {
    const ceremonies: CeremonyListEntry[] = [];
    let before: string | undefined;
    for (let page = 0; page < MAX_CEREMONY_LIST_PAGES; page++) {
        const response = await listCeremonies(
            account,
            { ...filter, ...(before === undefined ? {} : { before }) },
            apiKey
        );
        ceremonies.push(...response.ceremonies);
        if (!response.nextCursor) return { ceremonies, complete: true };
        before = response.nextCursor;
    }
    return { ceremonies, complete: false };
}

/**
 * The account's requests opened within `RECOVERY_APPROVAL_LIFETIME_SECONDS`
 * of `now`, newest first: the whole list read page by page, stopping at the
 * first request opened longer ago (`approvalsExpiredAt`), and after
 * `MAX_RECENT_REQUEST_PAGES` pages. Never throws: a page that cannot be read,
 * or a list still paging at the cap, ends the read with `complete` false and
 * what was read so far.
 *
 * @param now - The time the requests' ages are checked against, in ms
 * @internal
 */
export async function listRecentCeremonies(
    account: Address,
    now: number,
    apiKey?: string
): Promise<{ ceremonies: CeremonyListEntry[]; complete: boolean }> {
    const ceremonies: CeremonyListEntry[] = [];
    let before: string | undefined;
    for (let page = 0; page < MAX_RECENT_REQUEST_PAGES; page++) {
        let response: CeremonyListResponse;
        try {
            response = await listCeremonies(account, before === undefined ? {} : { before }, apiKey);
        } catch {
            return { ceremonies, complete: false };
        }
        for (const entry of response.ceremonies) {
            if (approvalsExpiredAt(entry, now)) return { ceremonies, complete: true };
            ceremonies.push(entry);
        }
        if (!response.nextCursor) return { ceremonies, complete: true };
        before = response.nextCursor;
    }
    return { ceremonies, complete: false };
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
        transport: jawHttp(recoveryRpcUrl(chainId, apiKey)),
    });
    return await readHeldRequest(client, requestId, chainId);
}

/** JAW's RPC for a network. */
function recoveryRpcUrl(chainId: number, apiKey?: string): string {
    return apiKey ? `${JAW_RPC_URL}?chainId=${chainId}&api-key=${apiKey}` : `${JAW_RPC_URL}?chainId=${chainId}`;
}

/** The calldata one Multicall3 call carries at most, in bytes: room for about 900 request reads. */
const RECOVERY_MULTICALL_BYTES = 32_768;

/**
 * A client for JAW's RPC on one network that folds the reads made in one tick
 * into one Multicall3 call, on a network whose chain definition names one;
 * elsewhere each read is its own call. A read that reverts inside the fold
 * fails alone.
 */
function recoveryBatchClient(chainId: number, apiKey?: string) {
    const known = SUPPORTED_CHAINS.find((chain) => chain.id === chainId);
    return createPublicClient({
        chain: { id: chainId, ...(known?.contracts ? { contracts: known.contracts } : {}) } as Parameters<
            typeof createPublicClient
        >[0]['chain'],
        transport: jawHttp(recoveryRpcUrl(chainId, apiKey)),
        batch: { multicall: { batchSize: RECOVERY_MULTICALL_BYTES } },
    });
}

/** The client calls a network read makes. */
type NetworkClient = Pick<
    ReturnType<typeof createPublicClient>,
    'readContract' | 'getBlockNumber' | 'getTransactionReceipt'
>;

/**
 * `recoveryRequest(requestId)` through `client`, at `blockNumber` when given;
 * a read that fails is `pending: null`, never false.
 */
async function readHeldRequest(
    client: Pick<NetworkClient, 'readContract'>,
    requestId: Hex,
    chainId: number,
    blockNumber?: bigint
): Promise<RecoveryRequestOnChain> {
    let request: { account: Address; executeAt: bigint };
    try {
        request = await client.readContract({
            address: RECOVERY_MANAGER_ADDRESS,
            abi: RECOVERY_MANAGER_ABI,
            functionName: 'recoveryRequest',
            args: [requestId],
            ...(blockNumber === undefined ? {} : { blockNumber }),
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
 * Whether the backend's word for a network says the request landed there and
 * has seen it neither execute nor be cancelled: waiting out its delay
 * (`REQUESTED`), or paused, left with a cancel that did not land, skipped or
 * failed after it landed. The backend sets a network's `executeAt` only once
 * the request landed there.
 */
function backendSaysLanded(chain: CeremonyChain): boolean {
    if (chain.status === 'REQUESTED') return true;
    return chain.executeAt !== null && chain.status !== 'EXECUTED' && chain.status !== 'CANCELLED';
}

/**
 * Whether the backend says the request landed on a network and keeps it open
 * there: waiting out its delay, or paused or left with a cancel that did not
 * land after it landed. A manager that holds no request there closes it only
 * once the read is shown to be from after it landed.
 */
function backendKeepsLandedOpen(chain: CeremonyChain): boolean {
    return (
        chain.status === 'REQUESTED' ||
        ((chain.status === 'DISABLED' || chain.status === 'CANCEL_NOT_DELIVERED') && chain.executeAt !== null)
    );
}

/** One request read on one network: the request, and the backend's word for it there when it lists that network. */
type NetworkRead = Pick<CeremonyListEntry, 'requestId' | 'account' | 'subject'> & { chain?: CeremonyChain };

/** `isOwnerBytes(subject)` on the account through `client`; null when the read fails. */
async function readSubjectIsOwner(
    client: Pick<NetworkClient, 'readContract'>,
    read: NetworkRead,
    blockNumber: bigint | undefined
): Promise<boolean | null> {
    try {
        return await client.readContract({
            address: read.account,
            abi: justanAccountAbi,
            functionName: 'isOwnerBytes',
            args: [read.subject],
            ...(blockNumber === undefined ? {} : { blockNumber }),
        });
    } catch {
        return null;
    }
}

/** The block the transaction landed in, as the node knows it; null when it does not, or the read fails. */
async function landingBlock(client: Pick<NetworkClient, 'getTransactionReceipt'>, hash: Hex): Promise<bigint | null> {
    try {
        return (await client.getTransactionReceipt({ hash })).blockNumber;
    } catch {
        return null;
    }
}

/**
 * Each request as the manager on one network holds it. The reads are pinned
 * to one block, the latest the node names, and go out together, folded into
 * one call where the network has Multicall3. Where the backend says the
 * request landed and has not seen it end (`backendSaysLanded`), the request's
 * new key is read with it: an owner there and no request held means the
 * recovery completed (`executed`). Where the backend keeps the landed request
 * open (`backendKeepsLandedOpen`) and the manager holds none while the new key
 * is not an owner, the request is closed there only when the transaction that
 * landed it (`requestTxHash`) is in that block or an earlier one; otherwise,
 * or when a read fails, nothing is known (`pending: null`).
 *
 * A node behind the block another node named fails a read pinned to it, so a
 * request whose pinned read fails is read again at the latest block. That
 * read is not pinned: it can show the manager holding the request, or the
 * recovery completed, and elsewhere it answers as an unpinned read would, but
 * it never closes a network where the backend keeps the landed request open.
 *
 * @returns The answers in the order of `reads`
 */
async function readNetworkRequests(
    client: NetworkClient,
    chainId: number,
    reads: readonly NetworkRead[]
): Promise<RecoveryRequestOnChain[]> {
    let block: bigint | undefined;
    try {
        block = await client.getBlockNumber({ cacheTime: 0 });
    } catch {
        block = undefined;
    }
    const readAt = (read: NetworkRead, at: bigint | undefined) => {
        const landed = !!read.chain && backendSaysLanded(read.chain);
        return Promise.all([
            readHeldRequest(client, read.requestId, chainId, at),
            landed ? readSubjectIsOwner(client, read, at) : Promise.resolve(null),
        ]).then(([held, subjectIsOwner]) => ({ held, subjectIsOwner, at }));
    };
    const pinned = await Promise.all(reads.map((read) => readAt(read, block)));
    const answers =
        block === undefined || pinned.every(({ held }) => held.pending !== null)
            ? pinned
            : await Promise.all(
                  pinned.map((answer, i) => (answer.held.pending === null ? readAt(reads[i], undefined) : answer))
              );
    const unknown: RecoveryRequestOnChain = { chainId, pending: null, executeAt: null };
    return await Promise.all(
        reads.map(async (read, i) => {
            const { held, subjectIsOwner, at } = answers[i];
            if (!read.chain || !backendSaysLanded(read.chain) || held.pending !== false) return held;
            if (subjectIsOwner === true) return { chainId, pending: false, executeAt: null, executed: true };
            // Skipped or failed: the backend itself reports the request ended there.
            if (!backendKeepsLandedOpen(read.chain)) return held;
            if (subjectIsOwner === null || at === undefined || read.chain.requestTxHash === null) return unknown;
            const landedIn = await landingBlock(client, read.chain.requestTxHash);
            return landedIn !== null && landedIn <= at ? held : unknown;
        })
    );
}

/**
 * Each request as the manager on each of its networks holds it, read with
 * the backend's word for each of its own networks (`readNetworkRequests`).
 * The reads on one network go out together, at one block, folded into one
 * call where the network has Multicall3, so the cost there is one call however
 * many requests, and a receipt read for each landed request whose manager
 * holds none; on a network without Multicall3, each read is its own call.
 *
 * @returns By request id in lowercase, the answers in the order of its networks
 */
async function readHeldRequests(
    reads: ReadonlyArray<{ entry: CeremonyListEntry; chainIds: readonly number[] }>,
    apiKey?: string
): Promise<Map<string, RecoveryRequestOnChain[]>> {
    const byChain = new Map<number, Map<string, NetworkRead>>();
    for (const { entry, chainIds } of reads) {
        for (const chainId of chainIds) {
            const onNetwork = byChain.get(chainId) ?? new Map<string, NetworkRead>();
            const chain = entry.chains.find((candidate) => candidate.chainId === chainId);
            onNetwork.set(entry.requestId.toLowerCase(), {
                requestId: entry.requestId,
                account: entry.account,
                subject: entry.subject,
                ...(chain ? { chain } : {}),
            });
            byChain.set(chainId, onNetwork);
        }
    }
    const answers = new Map<string, RecoveryRequestOnChain>();
    await Promise.all(
        [...byChain].map(async ([chainId, onNetwork]) => {
            const ids = [...onNetwork.keys()];
            const read = await readNetworkRequests(recoveryBatchClient(chainId, apiKey), chainId, [
                ...onNetwork.values(),
            ]);
            ids.forEach((id, i) => answers.set(`${chainId}:${id}`, read[i]));
        })
    );
    return new Map(
        reads.map(({ entry, chainIds }) => {
            const id = entry.requestId.toLowerCase();
            return [
                id,
                chainIds.map(
                    (chainId) => answers.get(`${chainId}:${id}`) ?? { chainId, pending: null, executeAt: null }
                ),
            ];
        })
    );
}

/**
 * The request as every network of the ceremony holds it on chain, whatever
 * the backend status there, in the order of `chains`; the networks are read
 * in parallel. The networks where it is live are those with `pending: true`;
 * `pending: null` is a network where nothing is known. Each network is read
 * with the backend's word for it (`readNetworkRequests`): where the backend
 * says the request landed and the manager holds none, the request's new key
 * is read with it at the same block, and the network reads `executed` when it
 * is an owner, and `pending: false` only when the transaction that landed the
 * request is shown to be in that block or an earlier one.
 *
 * @param apiKey - API key for JAW's RPC, if the caller has one
 */
export async function readRecoveryRequestNetworks(
    ceremony: Pick<Ceremony, 'requestId' | 'account' | 'subject' | 'chains'>,
    apiKey?: string
): Promise<RecoveryRequestOnChain[]> {
    return await Promise.all(
        ceremony.chains.map(async (chain) => {
            const [answer] = await readNetworkRequests(recoveryBatchClient(chain.chainId, apiKey), chain.chainId, [
                { requestId: ceremony.requestId, account: ceremony.account, subject: ceremony.subject, chain },
            ]);
            return answer;
        })
    );
}

/** The statuses the backend's `pending` filter keeps: a request that can still move there. */
const BACKEND_PENDING_STATUSES: ReadonlySet<CeremonyChainStatus> = new Set<CeremonyChainStatus>([
    'COLLECTING',
    'QUEUE_BLOCKED',
    'PENDING',
    'REQUESTED',
    'DISABLED',
    'CANCEL_NOT_DELIVERED',
]);

/** The statuses only a request queued with enough approvals reaches. */
const QUEUED_STATUSES: ReadonlySet<CeremonyChainStatus> = new Set<CeremonyChainStatus>([
    'QUEUE_BLOCKED',
    'PENDING',
    'REQUESTED',
    'EXECUTED',
    'CANCELLED',
    'CANCEL_NOT_DELIVERED',
    'FAILED',
    'SKIPPED',
    'NOT_INCLUDED',
]);

/** Whether the backend lists the request as pending: what its `pending` filter keeps. */
function isBackendPending(entry: Pick<CeremonyListEntry, 'chains'>): boolean {
    return entry.chains.some((chain) => BACKEND_PENDING_STATUSES.has(chain.status));
}

/**
 * Whether the backend's status keeps the request open on one network, against the manager's own
 * answer there (`readNetworkRequests`): a status the backend lists as pending, unless the request
 * landed there (`backendKeepsLandedOpen`) and the manager's answer is that it holds none, which
 * `pending: false` says only once the read is shown to be from after it landed, or with
 * `executed` once the request's new key is an owner there. A request still to be sent (collecting
 * approvals, queued, held by a daily limit, or paused or with a cancel that did not land before it
 * landed) stays open whatever the manager holds. A cancel sent straight to the manager leaves the
 * backend reporting `REQUESTED` until the wait would have ended, and the manager's answer is the
 * one that holds.
 */
function backendKeepsOpen(chain: CeremonyChain, onChain: RecoveryRequestOnChain | undefined): boolean {
    if (!BACKEND_PENDING_STATUSES.has(chain.status)) return false;
    return !backendKeepsLandedOpen(chain) || onChain?.pending !== false;
}

/**
 * Whether the request's guardian approvals are still valid at `now` (ms):
 * true before its expiry, false from it, null when the expiry cannot be read.
 * @internal
 */
export function recoveryApprovalsValid(entry: Pick<CeremonyListEntry, 'expiry'>, now: number): boolean | null {
    const expiry = typeof entry.expiry === 'string' ? Date.parse(entry.expiry) : Number.NaN;
    if (!Number.isFinite(expiry)) return null;
    return expiry > now;
}

/**
 * Whether the request's approvals had expired by `now` (ms), from its expiry,
 * else from when it was opened plus `RECOVERY_APPROVAL_LIFETIME_SECONDS`.
 * False when neither can be read: its age is not known.
 */
function approvalsExpiredAt(entry: Pick<CeremonyListEntry, 'expiry' | 'createdAt'>, now: number): boolean {
    const valid = recoveryApprovalsValid(entry, now);
    if (valid !== null) return !valid;
    const created = typeof entry.createdAt === 'string' ? Date.parse(entry.createdAt) : Number.NaN;
    return Number.isFinite(created) && created + RECOVERY_APPROVAL_LIFETIME_SECONDS * 1000 <= now;
}

/**
 * Whether a manager may hold the request on a network where the backend has
 * not seen it execute or be cancelled: it landed there, or a job died there
 * (`FAILED`), which leaves the request wherever it got to.
 */
function mayStillBeHeld(entry: Pick<CeremonyListEntry, 'chains'>): boolean {
    return entry.chains.some((chain) => landedAndNotEnded(chain));
}

function landedAndNotEnded(chain: CeremonyChain): boolean {
    return (
        (chain.requestTxHash !== null || chain.status === 'FAILED') &&
        chain.status !== 'EXECUTED' &&
        chain.status !== 'CANCELLED'
    );
}

/**
 * Whether the manager on a network may hold the request: it landed there and
 * the backend has not seen it leave, or it was never opened there while its
 * approvals may still be valid and may reach the threshold, so anyone could
 * have opened it there with them.
 *
 * @param approvalsValid - `recoveryApprovalsValid` for the request
 */
function mayBeHeldOn(
    entry: Pick<CeremonyListEntry, 'chains'>,
    chainId: number,
    approvalsValid: boolean | null
): boolean {
    const chain = entry.chains.find((candidate) => candidate.chainId === chainId);
    if (chain && (chain.status === 'EXECUTED' || chain.status === 'CANCELLED')) return false;
    if (chain && (landedAndNotEnded(chain) || backendKeepsLandedOpen(chain))) return true;
    return approvalsValid !== false && thresholdReachedOf(entry) !== false;
}

/** Whether the approvals reached the threshold, as the backend's statuses show it; null when they do not say. */
function thresholdReachedOf(entry: Pick<CeremonyListEntry, 'chains'>): boolean | null {
    if (entry.chains.some((chain) => QUEUED_STATUSES.has(chain.status) || chain.requestTxHash !== null)) return true;
    if (entry.chains.length > 0 && entry.chains.every((chain) => chain.status === 'COLLECTING')) return false;
    return null;
}

/** The networks a request is read on: its own, in its order, then every other network of the account's config. */
function requestNetworks(entry: Pick<CeremonyListEntry, 'chains'>, chains: readonly RecoveryChainConfig[]): number[] {
    const own = entry.chains.map((chain) => chain.chainId);
    return [...own, ...chains.map((chain) => chain.chainId).filter((chainId) => !own.includes(chainId))];
}

/**
 * The account's requests in the two groups a screen shows: open somewhere,
 * or held nowhere while their approvals may be valid. Each request listed is
 * read whatever the backend's status, since a request it calls failed,
 * cancelled, skipped or not included can still be held by a manager, and its
 * approvals stay valid until its expiry. Each is marked with the manager's
 * own answer on every network of it and of the account's recovery config
 * (`chains`), folded into one call per network where it has Multicall3.
 *
 * A request is open when a manager holds it, the backend lists it as pending
 * on a network where the manager's answer does not say otherwise, or a
 * network where a manager may hold it could not be read: unknown counts as
 * open (`uncheckedChainIds`). The backend's status keeps a network open
 * against a manager that holds no request there while something is still
 * to be sent there (collecting approvals, queued, held by a daily limit, or
 * paused or with a cancel that did not land before it landed). Where the
 * backend says it landed and keeps it open, the manager's answer that it
 * holds none closes the network only as `readNetworkRequests` gives it: the
 * request's new key is an owner there (it completed), or the read is shown
 * to be from after it landed (it was cancelled there); else nothing is known
 * there and the network is unchecked. A manager may hold it where it landed and the
 * backend has not seen it leave, and, while its approvals may be valid, where
 * it was never opened. A request whose expiry cannot be read counts as one
 * whose approvals may be valid. A request held nowhere whose approvals
 * expired is left out. A request listed twice is read once.
 *
 * @param listed - The account's requests, newest first
 * @param chains - The account's recovery config (`getRecoveryConfig`)
 * @param now - The time the expiries are checked against, in ms
 * @internal
 */
export async function recoveryRequestsOf(
    listed: readonly CeremonyListEntry[],
    chains: readonly RecoveryChainConfig[],
    apiKey?: string,
    now: number = Date.now()
): Promise<Pick<RecoveryRequests, 'pending' | 'closedWithValidApprovals'>> {
    const seen = new Set<string>();
    const read = listed.filter((entry) => {
        const id = entry.requestId.toLowerCase();
        if (seen.has(id)) return false;
        seen.add(id);
        return isBackendPending(entry) || recoveryApprovalsValid(entry, now) !== false || mayStillBeHeld(entry);
    });
    const held = await readHeldRequests(
        read.map((entry) => ({ entry, chainIds: requestNetworks(entry, chains) })),
        apiKey
    );

    const pending: PendingRecoveryRequest[] = [];
    const closedWithValidApprovals: ClosedRecoveryRequest[] = [];
    for (const entry of read) {
        const onChain = held.get(entry.requestId.toLowerCase()) ?? [];
        const valid = recoveryApprovalsValid(entry, now);
        const uncheckedChainIds = onChain
            .filter((network) => network.pending === null && mayBeHeldOn(entry, network.chainId, valid))
            .map((network) => network.chainId)
            .sort((a, b) => a - b);
        const open =
            entry.chains.some((chain) =>
                backendKeepsOpen(
                    chain,
                    onChain.find((network) => network.chainId === chain.chainId)
                )
            ) ||
            onChain.some((network) => network.pending === true) ||
            uncheckedChainIds.length > 0;
        if (open) pending.push({ ...entry, onChain, ...(uncheckedChainIds.length > 0 ? { uncheckedChainIds } : {}) });
        else if (valid !== false) {
            closedWithValidApprovals.push({ ...entry, onChain, thresholdReached: thresholdReachedOf(entry) });
        }
    }
    return { pending, closedWithValidApprovals };
}

/**
 * The account's recovery requests a screen shows, in two groups: those open
 * somewhere (a manager holds them on a network, the backend lists them as
 * pending on a network whose manager does not answer that it holds none
 * while nothing is still to be sent there, or a network where one may could
 * not be read), and those held
 * nowhere whose guardian approvals have not expired, which could still be
 * opened where the same guardians are set up. What `Account.getRecovery` and
 * wallet_getRecovery return, for a screen with no session behind it.
 *
 * Two reads, side by side. The open requests are the pages of the list
 * through the backend's `pending` filter, up to `MAX_CEREMONY_LIST_PAGES`;
 * a failure there rejects, and a list still paging after them sets
 * `pendingIncomplete`, with the requests read so far. The recent requests are
 * the whole list newest first, up to the first one opened longer ago than
 * `RECOVERY_APPROVAL_LIFETIME_SECONDS` (`listRecentCeremonies`); a failure or
 * the page cap there never rejects: it sets `recentIncomplete`. A request the
 * backend lists as closed is in the second read only, so it is read only
 * while it is recent. Then the manager's own answer for each request on every
 * network of it and of `chains`, one batched read per network: one
 * Multicall3 call where the network has Multicall3, else one call per
 * request.
 *
 * @param chains - The account's recovery config (`getRecoveryConfig`), whose networks are read
 * @param apiKey - API key for the recovery backend and JAW's RPC, if the caller has one
 * @param now - The time the expiries are checked against, in ms
 * @throws {RecoveryBackendError} when a page of the open requests cannot be read
 */
export async function readRecoveryRequests(
    account: Address,
    chains: readonly RecoveryChainConfig[],
    apiKey?: string,
    now: number = Date.now()
): Promise<RecoveryRequests> {
    return await sortRecoveryRequests(await listAccountRequests(account, now, apiKey), chains, apiKey, now);
}

/** What `listAccountRequests` read: both lists together, and which of them was cut short. */
type ListedRequests = { listed: CeremonyListEntry[]; pendingIncomplete: boolean; recentIncomplete: boolean };

/** The open requests and the recent ones, read side by side: see `readRecoveryRequests`. */
async function listAccountRequests(account: Address, now: number, apiKey?: string): Promise<ListedRequests> {
    const [open, recent] = await Promise.all([
        listCeremonyPages(account, { pending: true }, apiKey),
        listRecentCeremonies(account, now, apiKey),
    ]);
    return {
        listed: [...open.ceremonies, ...recent.ceremonies],
        pendingIncomplete: !open.complete,
        recentIncomplete: !recent.complete,
    };
}

/** `recoveryRequestsOf` over what `listAccountRequests` read, each group newest first. */
async function sortRecoveryRequests(
    { listed, pendingIncomplete, recentIncomplete }: ListedRequests,
    chains: readonly RecoveryChainConfig[],
    apiKey: string | undefined,
    now: number
): Promise<RecoveryRequests> {
    const sorted = await recoveryRequestsOf(listed, chains, apiKey, now);
    const newestFirst = <T extends Pick<CeremonyListEntry, 'createdAt'>>(requests: T[]) =>
        requests.sort((a, b) => createdMs(b) - createdMs(a));
    return {
        pending: newestFirst(sorted.pending),
        closedWithValidApprovals: newestFirst(sorted.closedWithValidApprovals),
        pendingIncomplete,
        recentIncomplete,
    };
}

/** When a request was opened, in ms; an unreadable time sorts last. */
function createdMs(entry: Pick<CeremonyListEntry, 'createdAt'>): number {
    const created = typeof entry.createdAt === 'string' ? Date.parse(entry.createdAt) : Number.NaN;
    return Number.isFinite(created) ? created : Number.NEGATIVE_INFINITY;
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
 * names one. The params are a single object, as for every recovery method, or
 * none: `[{ address }]`, `[{}]`, `[]` or absent. A request that names no
 * address reads the connected account, so the absence is not refused here;
 * params of any other shape are, so an address sent outside that shape is
 * never silently replaced by the connected account. The address is checked
 * before it goes into a request path.
 *
 * @throws -32602 when the params are not a single object or none, or the address is not a 20-byte hex address
 */
export function normalizeGetRecoveryParams(params: unknown): NormalizedGetRecoveryParams {
    if (params === undefined || (Array.isArray(params) && params.length === 0)) return {};
    const envelope = requireParamsObject(params, GET_METHOD);
    const address = optionalHexAddress(envelope.address, GET_METHOD, 'address');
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
 * The requests come in the two groups `readRecoveryRequests` sorts them
 * into: `pending`, open somewhere, and `closedWithValidApprovals`, with
 * `pendingIncomplete` true when the requests the backend lists as open could
 * not all be read, and `recentIncomplete` true when the recent requests could
 * not be read in full. Each carries `onChain`, as `Account.getRecovery`
 * returns it: the manager's own answer on every network of the request and of
 * the account's recovery config, so a request live on a network shows
 * whatever the backend reports there. A network that could not be read says
 * `pending: null`.
 *
 * @param request - The wallet_getRecovery request
 * @param apiKey - API key for the recovery backend, if the caller has one
 * @param connectedAddress - Optional connected account address to inject if no address in params
 * @returns The config on every supported chain and the requests in their two groups
 * @throws -32602 when the params are not a single object or none, or name no address while no account is connected
 * @throws {RecoveryBackendError} when the config or a page of the open requests cannot be read
 * @throws {RecoveryConfigMismatchError} when a guardian's id in the config does not hash from its own fields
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
    return await readRecoveryState(address, apiKey);
}

/**
 * The account's recovery config and its requests in their two groups: what
 * `handleGetRecoveryRequest` and `Account.getRecovery` both answer. The config
 * and both reads of `readRecoveryRequests` go out side by side.
 *
 * @param now - The time the expiries are checked against, in ms
 * @internal
 */
export async function readRecoveryState(
    account: Address,
    apiKey?: string,
    now: number = Date.now()
): Promise<RecoveryState> {
    const [{ chains }, listed] = await Promise.all([
        getRecoveryConfig(account, apiKey),
        listAccountRequests(account, now, apiKey),
    ]);
    const { pending, closedWithValidApprovals, pendingIncomplete, recentIncomplete } = await sortRecoveryRequests(
        listed,
        chains,
        apiKey,
        now
    );
    return { chains, pending, closedWithValidApprovals, pendingIncomplete, recentIncomplete };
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
