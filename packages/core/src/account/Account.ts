import type { Address, Hash, Hex, TypedDataDefinition, TypedData, LocalAccount } from 'viem';
import {
    isHex,
    isAddress,
    getAddress,
    encodeFunctionData,
    decodeFunctionData,
    erc20Abi,
    createPublicClient,
    numberToHex,
    hashTypedData,
    maxUint256,
    size,
    slice,
    zeroAddress,
} from 'viem';
import { toWebAuthnAccount, type SmartAccount, type WebAuthnAccount } from 'viem/account-abstraction';
import {
    createSmartAccount,
    createSmartAccountForAddress,
    sendTransaction as sendSmartAccountTransaction,
    sendTransactionForResult as sendSmartAccountTransactionForResult,
    sendCalls as sendSmartAccountCalls,
    sendCallsWithPermission as sendSmartAccountCallsWithPermission,
    buildPermissionManagerCall,
    estimateUserOpGas,
    estimateUserOpGasWithPermission,
    calculateGas,
    getBundlerClient,
    createSmartAccountEip7702,
    SUPPORTED_CHAINS,
    type BundledTransactionResult,
    type OwnerSetup,
} from './smartAccount.js';
import {
    storeCallStatus,
    waitForReceiptInBackground,
    getCallStatusEIP5792,
    transformReceiptsToEIP5792,
    type CallStatusResponse,
} from '../rpc/wallet_sendCalls.js';
import {
    type JustanAccountImplementation,
    abi as justanAccountAbi,
    factoryAbi,
    sign as signWithOwner,
} from './toJustanAccount.js';
import {
    type AccountRecord,
    deriveNewAccountRecord,
    isAccountRecordOf,
    resolveAccountRecord,
} from './accountRecord.js';
import { recordOfEntryWithoutRecord } from './storedAccountRecord.js';
import { jawHttp } from '../utils/jawHttp.js';
import { mapWithConcurrency } from '../utils/mapWithConcurrency.js';
import { withoutApiKey } from '../utils/redact.js';
import {
    PasskeyManager,
    PasskeyLookupError,
    type PasskeyAccount,
    type NativePasskeyGetFn,
    type NativePasskeyCreateFn,
    resolvePasskeyOptions,
    resolveRpId,
    createPasskeyUtils,
} from '../passkey-manager/index.js';
import type { SyncStorage } from '../storage-manager/index.js';
import {
    checkSpenderPrefund,
    quoteSpenderPrefund,
    type GrantPermissionsOptions,
    type PrefundReader,
    type SpenderPrefundQuote,
} from './spenderPrefund.js';
import {
    grantPermissions as grantSmartAccountPermissions,
    revokePermission as revokeSmartAccountPermission,
    getPermissionFromRelay,
    relayPermissionToPermission,
    relayCallToCallPermission,
    buildGrantPermissionCall,
    buildRevokePermissionCall,
    NATIVE_TOKEN,
    type PermissionsDetail,
    type WalletGrantPermissionsResponse,
    type RevokePermissionApiResponse,
    type CallPermissionDetail,
    type SpendPermissionDetail,
} from '../rpc/permissions.js';
import {
    type AdminOp,
    type Ceremony,
    type CeremonyApproval,
    type ReachableRecoveryChainConfig,
    type RecoveryApprovalsInForce,
    type RecoveryCancelResult,
    type RecoveryChainConfig,
    type RecoveryChange,
    type RecoveryConfig,
    type RecoveryNetworkStatus,
    type RecoveryNetworksPlan,
    type RecoveryOpenableRequest,
    type RecoveryAcknowledgement,
    type RecoveryNetworkCancelResult,
    type RecoverySetupOptions,
    type RecoverySetupPlan,
    type RecoverySetupResult,
    type RecoveryShownBatch,
    type RecoveryState,
    type RecoverySyncOptions,
    type RecoverySyncPlan,
    type RecoverySyncResult,
    type StartedRecovery,
    MAX_RECOVERY_APPROVER_READS,
    RECOVERY_APPROVER_READ_CONCURRENCY,
    RecoveryConfigMismatchError,
    RecoveryNetworkCancelError,
    RecoverySyncIncompleteError,
    approveCeremonyAs,
    assertCeremonyForRequest,
    assertRecoveryAdminBatchLimits,
    buildCancelRecoveryRequestCall,
    cancelRequestOp,
    createCeremony,
    getCeremony,
    getRecoveryConfig,
    isRecoveryConfigHeld,
    normalizeRecoveryConfig,
    planRecoveryNetworks,
    planRecoverySetup,
    planRecoverySync,
    randomSalt,
    readRecoveryRequestNetworks,
    readRecoveryState,
    recoveryAdminExpirySeconds,
    recoveryAdminTypedData,
    readRecoveryRequests,
    recoveryApprovalsValid,
    recoveryCancelNetworks,
    recoveryCancelOwnershipChainIds,
    recoveryChangeCanOpenRequests,
    sameRecoveryBatch,
    submitAdminBatch,
    toOwnerBytes,
} from '../rpc/recovery.js';
import { RECOVERY_MANAGER_ABI } from '../rpc/recoveryAbi.js';
import {
    EIP7702_CODE_PREFIX,
    JAW_RPC_URL,
    JAW_PAYMASTER_URL,
    jawPaymasterUrl,
    PERMISSIONS_MANAGER_ADDRESS,
    RECOVERY_MANAGER_ADDRESS,
} from '../constants.js';
import { standardErrorCodes } from '../errors/constants.js';
import { standardErrors } from '../errors/errors.js';
import { RecoveryBackendError, type RecoveryBackendErrorData } from '../errors/recoveryBackendError.js';
import { type Chain, chains as chainStore, dropChainClients } from '../store/index.js';
import { logAccountIssuance } from '../analytics/index.js';

/**
 * Configuration for creating or loading an Account
 */
export interface AccountConfig {
    /** Chain ID for the account */
    chainId: number;
    /** API key for JAW services, if the caller has one */
    apiKey?: string;
    /** Custom paymaster URL for gas sponsorship */
    paymasterUrl?: string;
    /** Custom paymaster context for gas sponsorship */
    paymasterContext?: Record<string, unknown>;
    /** Custom storage implementation (defaults to localStorage on web, in-memory in RN) */
    storage?: SyncStorage;
    /** Native passkey get function for React Native (e.g. Passkey.get from react-native-passkey) */
    nativeGetFn?: NativePasskeyGetFn;
    /** Native passkey create function for React Native (e.g. Passkey.create from react-native-passkey) */
    nativeCreateFn?: NativePasskeyCreateFn;
    /** Relying party identifier (defaults to window.location.hostname). Required in React Native. */
    rpId?: string;
    /** Relying party name (defaults to 'JAW') */
    rpName?: string;
    /**
     * Passkey server endpoint that registers passkeys and looks them up
     * (defaults to https://api.justaname.id/wallet/v2/passkeys).
     */
    serverUrl?: string;
}

/**
 * Options for creating a new account with passkey
 */
export interface CreateAccountOptions {
    /** Username/display name for the passkey */
    username: string;
}

/**
 * Options for starting the recovery of an account whose passkey is lost
 */
export interface StartRecoveryOptions {
    /** The account to recover */
    account: Address;
    /** Username/display name for the new passkey */
    username: string;
}

/**
 * Thrown at sign-in with a passkey that a recovery added to an account, while
 * the chain does not list it as an owner there: the recovery has not executed
 * yet, or was cancelled.
 */
export class RecoveryNotFinishedError extends Error {
    /** The account the recovery adds this passkey to */
    readonly account: Address;
    /** The passkey's public key: the subject of the recovery request that adds it */
    readonly publicKey: Hex;
    /** The chain the sign-in read the account's owners on */
    readonly chainId: number;

    constructor(account: Address, chainId: number, publicKey: Hex) {
        super(`Recovery not finished yet: this passkey is not an owner of ${account} on chain ${chainId}`);
        this.name = 'RecoveryNotFinishedError';
        this.account = account;
        this.publicKey = publicKey;
        this.chainId = chainId;
    }
}

/**
 * Thrown at sign-in with a passkey that a recovery added to an account, when
 * the account has no code on the chain signed in to: the key cannot sign for
 * it there, whatever the recovery's state, so the user signs in on a network
 * where the account is deployed. A RecoveryNotFinishedError for that chain, so
 * a screen that only knows that error still shows the recovery.
 */
export class AccountNotOnNetworkError extends RecoveryNotFinishedError {
    constructor(account: Address, chainId: number, publicKey: Hex) {
        super(account, chainId, publicKey);
        this.message = `Account ${account} is not deployed on chain ${chainId}: sign in on a network where it is`;
        this.name = 'AccountNotOnNetworkError';
    }
}

/**
 * Thrown by Account.startRecovery when the recovery request is open but the
 * new passkey could not be linked to the account on the passkey server. The
 * request stays open until it expires and the guardians can approve it, but
 * signing in with the new passkey finds the account only once the link
 * exists: retry it with `PasskeyManager.addPasskeyToAccount` and the
 * credential this error carries. Carries -32603 for JSON-RPC callers, and
 * its name, the request, the new passkey and the link's failure as `data`, so
 * `describeRecoveryError` reads it on either side of the provider.
 */
export class RecoveryPasskeyNotLinkedError extends Error {
    /** -32603, the JSON-RPC internal error */
    readonly code = standardErrorCodes.rpc.internal;
    /** The open recovery request */
    readonly requestId: Hex;
    /** The account being recovered */
    readonly account: Address;
    /** The new passkey's credential id */
    readonly credentialId: string;
    /** The new passkey's public key: the subject of the request */
    readonly publicKey: Hex;
    /** What the error carries across the JSON-RPC boundary; `cause` is null unless the link failed with a `RecoveryBackendError` */
    readonly data: {
        name: 'RecoveryPasskeyNotLinkedError';
        requestId: Hex;
        account: Address;
        credentialId: string;
        publicKey: Hex;
        cause: RecoveryBackendErrorData | null;
    };

    constructor(
        started: { requestId: Hex; account: Address; credentialId: string; publicKey: Hex },
        /** The passkey server's refusal of the link, a `RecoveryBackendError` when the backend was called */
        public override readonly cause: unknown
    ) {
        super(
            `Recovery request ${started.requestId} is open, but the new passkey could not be linked to ${started.account}: ${
                cause instanceof Error ? cause.message : String(cause)
            }. Signing in with the new passkey finds the account once the link is made again.`
        );
        this.name = 'RecoveryPasskeyNotLinkedError';
        this.requestId = started.requestId;
        this.account = started.account;
        this.credentialId = started.credentialId;
        this.publicKey = started.publicKey;
        this.data = {
            name: 'RecoveryPasskeyNotLinkedError',
            ...started,
            cause: cause instanceof RecoveryBackendError ? cause.toRpcData() : null,
        };
    }
}

/**
 * Thrown by `Account.removeOwner` when the removal was sent and is known not
 * to have removed the owner: the operation failed inside the transaction it
 * landed in, or the network still lists the owner at that transaction's block
 * or a later one. Carries -32003 for JSON-RPC callers, and its name, the
 * owner, the network and the transaction as `data`.
 */
export class OwnerNotRemovedError extends Error {
    /** -32003, the transaction was rejected */
    readonly code = standardErrorCodes.rpc.transactionRejected;
    /** The owner the removal was for, as `listOwners` returns it */
    readonly ownerBytes: Hex;
    /** The network the removal was sent on */
    readonly chainId: number;
    /** The transaction the operation landed in */
    readonly transactionHash: Hex;
    /** What the error carries across the JSON-RPC boundary */
    readonly data: { name: 'OwnerNotRemovedError'; ownerBytes: Hex; chainId: number; transactionHash: Hex };

    constructor(ownerBytes: Hex, chainId: number, transactionHash: Hex) {
        super(
            `Owner ${ownerBytes} was not removed on chain ${chainId}: the operation in ${transactionHash} did not remove it`
        );
        this.name = 'OwnerNotRemovedError';
        this.ownerBytes = ownerBytes;
        this.chainId = chainId;
        this.transactionHash = transactionHash;
        this.data = { name: 'OwnerNotRemovedError', ownerBytes, chainId, transactionHash };
    }
}

/**
 * Thrown by `Account.removeOwner` when the removal was sent and its operation
 * succeeded, but no read of the owners afterwards answered, so whether the
 * owner is gone is not known yet. Read the owners again (`listOwners`) before
 * sending another removal: the transaction is already on the network. Carries
 * -32603 for JSON-RPC callers, and its name, the owner, the network and the
 * transaction as `data`; the last read's failure is the `cause`.
 */
export class OwnerRemovalUnconfirmedError extends Error {
    /** -32603, the JSON-RPC internal error */
    readonly code = standardErrorCodes.rpc.internal;
    /** The owner the removal was for, as `listOwners` returns it */
    readonly ownerBytes: Hex;
    /** The network the removal was sent on */
    readonly chainId: number;
    /** The transaction the operation landed in */
    readonly transactionHash: Hex;
    /** What the error carries across the JSON-RPC boundary */
    readonly data: { name: 'OwnerRemovalUnconfirmedError'; ownerBytes: Hex; chainId: number; transactionHash: Hex };

    constructor(
        ownerBytes: Hex,
        chainId: number,
        transactionHash: Hex,
        /** Why the last read of the owners failed */
        public override readonly cause: unknown
    ) {
        super(
            `The removal of owner ${ownerBytes} landed in ${transactionHash} on chain ${chainId}, but the owners could not be read afterwards to confirm it; read them again`
        );
        this.name = 'OwnerRemovalUnconfirmedError';
        this.ownerBytes = ownerBytes;
        this.chainId = chainId;
        this.transactionHash = transactionHash;
        this.data = { name: 'OwnerRemovalUnconfirmedError', ownerBytes, chainId, transactionHash };
    }
}

/**
 * Thrown by `Account.removeOwner` when the owner is not an owner of the
 * account on the connected network: it was removed already, or never added
 * there. Nothing is sent. Carries -32602 for JSON-RPC callers, and its name,
 * the owner and the network as `data`.
 */
export class OwnerNotListedError extends Error {
    /** -32602, the JSON-RPC invalid params error */
    readonly code = standardErrorCodes.rpc.invalidParams;
    /** The owner bytes the removal was asked for */
    readonly ownerBytes: Hex;
    /** The connected network */
    readonly chainId: number;
    /** What the error carries across the JSON-RPC boundary */
    readonly data: { name: 'OwnerNotListedError'; ownerBytes: Hex; chainId: number };

    constructor(ownerBytes: Hex, chainId: number) {
        super(`${ownerBytes} is not an owner of this account on chain ${chainId}`);
        this.name = 'OwnerNotListedError';
        this.ownerBytes = ownerBytes;
        this.chainId = chainId;
        this.data = { name: 'OwnerNotListedError', ownerBytes, chainId };
    }
}

/**
 * Thrown by a send when the bundler refuses the operation for its signature
 * and the network says the key this Account signs with is not an owner of the
 * account there: the key was removed, so it can sign in but no longer sign for
 * the account. The bundler's own error is the `cause`. Carries -32003 for
 * JSON-RPC callers, and its name, the account and the network as `data`.
 */
export class SignerNotOwnerError extends Error {
    /** -32003, the transaction was rejected */
    readonly code = standardErrorCodes.rpc.transactionRejected;
    /** The account the operation was sent from */
    readonly account: Address;
    /** The network the operation was sent on */
    readonly chainId: number;
    /** What the error carries across the JSON-RPC boundary */
    readonly data: { name: 'SignerNotOwnerError'; account: Address; chainId: number };

    constructor(
        signer: { account: Address; chainId: number; passkey: boolean },
        /** The bundler's refusal */
        public override readonly cause: unknown
    ) {
        super(
            `This ${signer.passkey ? 'passkey' : 'key'} no longer controls this account on ${networkNameOf(signer.chainId)}`
        );
        this.name = 'SignerNotOwnerError';
        this.account = signer.account;
        this.chainId = signer.chainId;
        this.data = { name: 'SignerNotOwnerError', account: signer.account, chainId: signer.chainId };
    }
}

/** A network's name as a sentence says it: the SDK's own name for it, else its id. */
function networkNameOf(chainId: number): string {
    return SUPPORTED_CHAINS.find((chain) => chain.id === chainId)?.name ?? `network ${chainId}`;
}

/**
 * Whether the bundler refused an operation for the account's own signature,
 * anywhere along the error's causes: the refusal names AA24, and nothing along
 * the causes names a paymaster's signature refusal (AA34). The signature check
 * code -32507 alone does not say whose signature failed, since bundlers answer
 * a paymaster's refusal with the same code, so it is not enough.
 */
function isSignatureRefusal(error: unknown): boolean {
    const seen = new Set<unknown>();
    let account = false;
    for (let e: unknown = error; typeof e === 'object' && e !== null && !seen.has(e); ) {
        seen.add(e);
        const { name, message } = e as { name?: unknown; message?: unknown };
        if (name === 'UserOperationPaymasterSignatureError') return false;
        if (typeof message === 'string' && /\bAA34\b/i.test(message)) return false;
        if (name === 'UserOperationSignatureError') account = true;
        if (typeof message === 'string' && /\bAA24\b/i.test(message)) account = true;
        e = (e as { cause?: unknown }).cause;
    }
    return account;
}

/**
 * How long a refused send waits for the read of whether its key is still an
 * owner, in ms. The read is made once, with no retries: when it does not
 * answer in time, the bundler's refusal reaches the caller as it was.
 */
const SIGNER_OWNER_READ_TIMEOUT_MS = 5_000;

/**
 * The call gas a removal asks the bundler for on top of its estimate. Removing
 * an owner clears its storage, and the gas that clearing refunds only comes
 * back after the call: a bundler that estimates from the gas the call used net
 * of refunds (Alto does) sets a limit the call runs out of before the refund.
 * Clearing a 64-byte passkey owner refunds about 19,200 gas (four slots at
 * 4,800); this covers it twice over, and gas left unused costs at most a tenth
 * of it.
 */
const REMOVE_OWNER_CALL_GAS_HEADROOM = 40_000n;

/**
 * How many times a removal reads the owner at the block it landed in before it
 * falls back to the latest block: a node one block behind answers that read
 * with an error ("header not found") until it has the block.
 */
const REMOVAL_CONFIRM_READS = 4;

/** How long a removal waits between those reads, in ms. */
const REMOVAL_CONFIRM_WAIT_MS = 750;

/**
 * Transaction call structure
 */
export interface TransactionCall {
    /** Target contract address */
    to: Address;
    /** Value to send in wei (bigint or hex string) */
    value?: bigint | string;
    /** Call data */
    data?: Hex;
}

/**
 * Options for sendCalls method
 */
export interface SendCallsOptions {
    /** Permission ID to use for executing the calls through the permission manager */
    permissionId?: Hex;
    /** Override account address — execute on behalf of a different account this passkey owns */
    from?: Address;
    /**
     * Called with the userOp hash once the userOp is signed, before it goes to
     * the bundler. A rejection stops the send, so nothing goes out with a hash
     * the caller failed to keep.
     */
    onSigned?: (userOpHash: Hash) => void | Promise<void>;
}

/**
 * One owner of the account on a network, as `ownerAtIndex` holds it
 */
export interface AccountOwner {
    /** The owner's slot: what `removeOwnerAtIndex` takes. Slots are never reused. */
    index: number;
    /** 32 bytes (a padded address) or 64 bytes (a passkey's x, y) */
    ownerBytes: Hex;
    /**
     * - `signer`: the key this Account signs with
     * - `permissions-manager`: the permissions manager, which runs granted permissions
     * - `recovery-manager`: the recovery manager, which adds a recovered owner
     * - `other`: any other owner, such as a passkey a recovery replaced
     */
    kind: 'signer' | 'permissions-manager' | 'recovery-manager' | 'other';
}

/**
 * Account metadata returned by getMetadata()
 */
export interface AccountMetadata {
    /** Username/display name for the account */
    username: string;
    /** ISO date string when the account was created */
    creationDate: string;
    /** Whether the account was imported from cloud backup */
    isImported: boolean;
    /** The credential ID of the passkey */
    credentialId: string;
}

/**
 * High-level API for smart account operations
 *
 * The Account class provides a unified interface for:
 * - Creating and managing smart accounts with passkey authentication
 * - Signing messages and typed data
 * - Sending transactions (single and bundled)
 * - Granting and revoking permissions
 *
 * @example
 * ```typescript
 * // Load the signed-in account
 * const account = await Account.get({ chainId: 1, apiKey: 'your-api-key' });
 *
 * // Create new account
 * const account = await Account.create(
 *   { chainId: 1, apiKey: 'your-api-key' },
 *   { username: 'myuser' }
 * );
 *
 * // Send transaction (value in wei)
 * const hash = await account.sendTransaction([
 *   { to: '0x...', value: 100000000000000000n, data: '0x' }
 * ]);
 * ```
 */
export class Account {
    private readonly _smartAccount: SmartAccount;
    private readonly _chain: Chain;
    private readonly _passkeyAccount: PasskeyAccount | null;
    private readonly _apiKey?: string;
    private readonly _localAccount: LocalAccount | null;
    /**
     * The key that signs for this account: the passkey, or the local key. Kept
     * for the signatures the smart account's own wrapper must not touch, such as
     * the recovery manager's owner proof.
     */
    private readonly _owner: WebAuthnAccount | LocalAccount;
    /** The owners this account's own sends add when it lacks them; none for a passkey account. */
    private readonly _ownerSetup: OwnerSetup | undefined;

    /**
     * Private constructor - use static factory methods to create instances
     */
    private constructor(
        smartAccount: SmartAccount,
        chain: Chain,
        apiKey: string | undefined,
        owner: WebAuthnAccount | LocalAccount,
        passkeyAccount?: PasskeyAccount,
        localAccount?: LocalAccount
    ) {
        this._smartAccount = smartAccount;
        this._chain = chain;
        this._passkeyAccount = passkeyAccount ?? null;
        this._apiKey = apiKey;
        this._localAccount = localAccount ?? null;
        this._owner = owner;
        this._ownerSetup = localAccount
            ? { kind: 'eip7702', localAccount }
            : owner.type === 'local'
              ? { kind: 'localKey' }
              : undefined;
    }

    // ============================================
    // Static Factory Methods
    // ============================================

    /** The PasskeyManager for a config: its storage, passkey server and API key. */
    private static passkeyManager(config: Partial<AccountConfig>): PasskeyManager {
        return new PasskeyManager(
            config.storage,
            config.serverUrl ? { serverUrl: config.serverUrl } : undefined,
            config.apiKey
        );
    }

    /**
     * Fill in the address and account record of stored accounts that predate
     * them, returning the (updated) stored list.
     *
     * Ceremony-free: nothing is ever signed. Each entry resolves the way
     * Account.get resolves it at login: its stored record, else the record of
     * the recipe whose address it stored (offline), else the passkey service's
     * record for its credential. Nothing is derived by assuming a recipe, so an
     * entry with neither a record nor an address needs the passkey service. A
     * record is stored only once it passes the check sign-in applies: it is
     * the one its key derives, or the chain says the key is an owner at its
     * address on `chainId`. Without a `chainId` only the first can be checked,
     * so another record is not stored. With a `chainId`, an entry whose stored
     * record does not pass is resolved again and its stored address and
     * record are replaced. A stored address is otherwise kept as it is.
     * Failures are per-record and non-fatal: an entry whose record cannot be
     * read or does not pass is left as it is, with nothing written, and
     * retried on the next call.
     *
     * Only `storage`, `serverUrl`, `apiKey` and `chainId` are read; the
     * paymaster options may be left out.
     */
    static async backfillStoredAccountAddresses(config: Partial<AccountConfig>): Promise<PasskeyAccount[]> {
        const passkeyManager = Account.passkeyManager(config);
        const accounts = passkeyManager.fetchAccounts();
        const { chainId, apiKey } = config;
        const missing = accounts.filter(
            (account) =>
                !account.address ||
                !account.account ||
                (chainId !== undefined && !isAccountRecordOf(account.account, account.publicKey))
        );
        if (missing.length === 0) return accounts;

        const resolved = await Promise.all(
            missing.map(async (account) => {
                try {
                    const { record, replace } = await Account.storedRecordOf(passkeyManager, account, chainId, apiKey);
                    if (!replace && account.address && account.account) return null;
                    const address = replace ? record.address : (account.address ?? record.address);
                    account.address = address;
                    if (replace || !account.account) account.account = record;
                    return { credentialId: account.credentialId, address, account: record, replace };
                } catch {
                    /* leave the entry as it is; next call retries */
                    return null;
                }
            })
        );

        // One batched write: a setAccountAddresses per result would race the reads
        // and drop all but the last address.
        passkeyManager.setAccountAddresses(
            resolved.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        );
        return accounts;
    }

    /**
     * The backend's record of the account a credential signs for, for a
     * credential this device has no entry for. The backend's record is the only
     * way to find the account: deriving one from the key gives the v1 address,
     * which for a newer account is a different, empty one. A failed lookup
     * throws so the user can retry; a record that is not this key's is checked
     * on chain (see `confirmedRecordOf`).
     */
    private static async fetchAccountRecordOf(
        passkeyManager: PasskeyManager,
        credentialId: string,
        publicKey: Hex,
        chainId: number,
        apiKey?: string
    ): Promise<AccountRecord> {
        let fetched: AccountRecord;
        try {
            fetched = await passkeyManager.fetchAccountRecord(credentialId);
        } catch (error) {
            throw new PasskeyLookupError(
                `Failed to look up the account for this passkey: ${error instanceof Error ? error.message : 'Unknown error'}`,
                error
            );
        }
        return await Account.confirmedRecordOf(fetched, publicKey, chainId, apiKey);
    }

    /**
     * The record a stored entry signs in with, and whether it replaces the
     * stored one. A stored record is checked like a fetched one
     * (`confirmedRecordOf`); one that does not pass for the entry's own key
     * is treated as no record. An entry with
     * none is never resolved by assuming a recipe: the address it stored names
     * the recipe its key created the account with, offline; with no such
     * address, the passkey service's record is read and checked like any
     * fetched one.
     *
     * @param chainId - The network the check reads the chain on; without one, only the key's own record passes
     * @returns The record, and `replace` when the entry stored another that did not pass
     * @throws {PasskeyLookupError} when the passkey service's record is needed and cannot be read
     * @throws what `confirmedRecordOf` throws for the record resolved
     */
    private static async storedRecordOf(
        passkeyManager: PasskeyManager,
        passkeyAccount: PasskeyAccount,
        chainId: number | undefined,
        apiKey?: string
    ): Promise<{ record: AccountRecord; replace: boolean }> {
        const stored = passkeyAccount.account;
        if (stored) {
            try {
                return {
                    record: await Account.confirmedRecordOf(stored, passkeyAccount.publicKey, chainId, apiKey),
                    replace: false,
                };
            } catch (error) {
                if (!(error instanceof RecoveryNotFinishedError || error instanceof PasskeyLookupError)) throw error;
                // Not a record this key signs in with: resolved again below, as for an entry without one.
            }
        }
        const record = await recordOfEntryWithoutRecord(passkeyAccount, (credentialId) =>
            passkeyManager.fetchAccountRecord(credentialId)
        );
        return {
            record: await Account.confirmedRecordOf(record, passkeyAccount.publicKey, chainId, apiKey),
            replace: stored !== undefined,
        };
    }

    /**
     * A record from the backend or this device, before anything signs in with
     * it or stores it. The key's own record is used as it is, with no chain
     * read. Any other record is the account a recovery added this key to,
     * accepted only once the chain says the key is an owner at its address on
     * `chainId`, so a record naming someone else's account never opens it.
     *
     * An account with no code on `chainId` cannot answer the owner read. That
     * is a definite answer, not a failed read: the key cannot sign for it on
     * this network.
     * @throws RecoveryNotFinishedError when the key is not an owner there
     * @throws AccountNotOnNetworkError when the account has no code there
     * @throws {PasskeyLookupError} when the record holds no valid address, or it is not the key's own and no `chainId` was given to check it on
     * @throws -32603 when the chain cannot be read; trying again may help
     */
    private static async confirmedRecordOf(
        record: AccountRecord,
        publicKey: Hex,
        chainId: number | undefined,
        apiKey?: string
    ): Promise<AccountRecord> {
        if (isAccountRecordOf(record, publicKey)) return resolveAccountRecord(record, publicKey);
        if (typeof record?.address !== 'string' || !isAddress(record.address, { strict: false })) {
            throw new PasskeyLookupError('The account record for this passkey is not valid');
        }
        if (chainId === undefined) {
            throw new PasskeyLookupError(
                'The account record for this passkey is not its own, and no network was given to check it on'
            );
        }

        const address = getAddress(record.address);
        let owned: Map<number, boolean>;
        try {
            owned = await Account.readOwnership(address, publicKey, [chainId], apiKey);
        } catch (error) {
            const code = await Account.readCode(address, chainId, apiKey).catch(() => null);
            if (code === undefined) throw new AccountNotOnNetworkError(address, chainId, publicKey);
            throw error;
        }
        if (owned.get(chainId) !== true) throw new RecoveryNotFinishedError(address, chainId, publicKey);
        return { ...record, address, factory: getAddress(record.factory) };
    }

    /**
     * Store `record` on a stored entry that has none yet, or in place of one
     * that did not pass (`replace`), so the next sign-in reads it instead of
     * deriving. Only a record `storedRecordOf` checked reaches here.
     *
     * The record is a cache derived again on every call, so a failed write
     * (a full localStorage, a storage that rejects writes) is ignored rather
     * than failing sign-in.
     */
    private static persistRecord(
        passkeyManager: PasskeyManager,
        passkeyAccount: PasskeyAccount | undefined,
        { record, replace }: { record: AccountRecord; replace: boolean }
    ): void {
        if (!passkeyAccount || (passkeyAccount.account && !replace)) return;
        try {
            passkeyManager.setAccountAddresses([
                { credentialId: passkeyAccount.credentialId, address: record.address, account: record, replace },
            ]);
        } catch {
            /* left as it is; the next call derives and retries */
        }
    }

    /**
     * Get an account - restores if already authenticated, or triggers login if credentialId provided
     *
     * This is the primary method to get an Account instance:
     * - If already authenticated: restores account from storage (no WebAuthn prompt)
     * - If credentialId provided and not authenticated: triggers WebAuthn login
     * - If not authenticated and no credentialId: throws error
     *
     * @param config - Account configuration
     * @param credentialId - Optional credential ID to login with (triggers WebAuthn if not already authenticated)
     * @returns Promise resolving to the Account instance
     * @throws Error if not authenticated and no credentialId provided
     *
     * @example
     * ```typescript
     * // Restore existing session (no prompt)
     * const account = await Account.get({ chainId: 1, apiKey: 'your-api-key' });
     *
     * // Login with specific credential (triggers WebAuthn if needed)
     * const accounts = Account.getStoredAccounts('your-api-key');
     * const account = await Account.get(
     *   { chainId: 1, apiKey: 'your-api-key' },
     *   accounts[0].credentialId
     * );
     * ```
     */
    static async get(config: AccountConfig, credentialId?: string): Promise<Account> {
        const { chainId, apiKey, paymasterUrl, paymasterContext } = config;

        // Resolve native passkey functions into viem-compatible getFn
        const resolved = resolvePasskeyOptions({
            nativeGetFn: config.nativeGetFn,
        });
        const getFn = resolved.getFn;
        const rpIdOption = config.rpId;

        const passkeyManager = Account.passkeyManager(config);
        const authResult = passkeyManager.checkAuth();

        // If credentialId is explicitly provided, always require WebAuthn authentication
        // This ensures user verification when selecting a specific account to login with
        if (credentialId) {
            const passkeyAccount = passkeyManager.getAccountByCredentialId(credentialId);
            if (!passkeyAccount) {
                throw new Error(`No account found for credential ID: ${credentialId}`);
            }

            const rpId = resolveRpId(rpIdOption);

            // Authenticate with WebAuthn
            await passkeyManager.authenticateWithWebAuthn(rpId, credentialId, undefined, getFn);

            const webAuthnAccount = toWebAuthnAccount({
                credential: {
                    id: credentialId,
                    publicKey: passkeyAccount.publicKey,
                },
                getFn,
                rpId,
            });

            const chain = Account.buildChainConfig(chainId, apiKey, paymasterUrl, paymasterContext);
            const bundlerClient = getBundlerClient(chain);
            const resolved = await Account.storedRecordOf(passkeyManager, passkeyAccount, chainId, apiKey);
            const smartAccount = await createSmartAccount(
                webAuthnAccount,
                bundlerClient as JustanAccountImplementation['client'],
                resolved.record
            );
            const address = await smartAccount.getAddress();
            Account.persistRecord(passkeyManager, passkeyAccount, resolved);

            // Store auth state
            passkeyManager.storeAuthState(address, credentialId);

            return new Account(smartAccount, chain, apiKey, webAuthnAccount, passkeyAccount);
        }

        // No credentialId provided - restore from existing auth state if available
        if (authResult.isAuthenticated && authResult.address) {
            const currentAccount = passkeyManager.getCurrentAccount();
            if (currentAccount) {
                const rpId = resolveRpId(rpIdOption);
                const webAuthnAccount = toWebAuthnAccount({
                    credential: {
                        id: currentAccount.credentialId,
                        publicKey: currentAccount.publicKey,
                    },
                    getFn,
                    rpId,
                });

                const chain = Account.buildChainConfig(chainId, apiKey, paymasterUrl, paymasterContext);
                const bundlerClient = getBundlerClient(chain);
                const resolved = await Account.storedRecordOf(passkeyManager, currentAccount, chainId, apiKey);
                const smartAccount = await createSmartAccount(
                    webAuthnAccount,
                    bundlerClient as JustanAccountImplementation['client'],
                    resolved.record
                );
                Account.persistRecord(passkeyManager, currentAccount, resolved);

                return new Account(smartAccount, chain, apiKey, webAuthnAccount, currentAccount);
            }
        }

        // Not authenticated and no credentialId provided
        throw new Error('Not authenticated. Please provide a credentialId to login, or create an account first.');
    }

    /**
     * Restore an Account from existing credential info WITHOUT triggering WebAuthn
     *
     * Use this method when the user has already authenticated (e.g., during connection)
     * and you just need to restore the Account instance for signing operations.
     * The actual signing will trigger its own WebAuthn prompt.
     *
     * @param config - Account configuration
     * @param credentialId - The credential ID of the passkey
     * @param publicKey - The public key of the passkey
     * @returns Promise resolving to the Account instance
     *
     * @example
     * ```typescript
     * // Restore account from session data (no WebAuthn prompt)
     * const account = await Account.restore(
     *   { chainId: 1, apiKey: 'your-api-key' },
     *   session.authState.credentialId,
     *   session.authState.publicKey
     * );
     *
     * // Signing will trigger WebAuthn
     * const signature = await account.signMessage('Hello');
     * ```
     */
    static async restore(config: AccountConfig, credentialId: string, publicKey: `0x${string}`): Promise<Account> {
        const { chainId, apiKey, paymasterUrl, paymasterContext } = config;

        if (!credentialId || !publicKey) {
            throw new Error('credentialId and publicKey are required to restore an account');
        }

        const resolved = resolvePasskeyOptions({
            nativeGetFn: config.nativeGetFn,
        });

        const passkeyManager = Account.passkeyManager(config);
        const passkeyAccount = passkeyManager.getAccountByCredentialId(credentialId);

        // validates publicKey against the locally cached entry when present; not a primary defense
        if (passkeyAccount && passkeyAccount.publicKey !== publicKey) {
            throw new Error(
                'Provided publicKey does not match the stored publicKey for this credential. ' +
                    'Use the publicKey from Account.getStoredAccounts() or Account.getCurrentAccount().'
            );
        }

        // Create WebAuthn account from credential info (no WebAuthn prompt)
        const webAuthnAccount = toWebAuthnAccount({
            credential: {
                id: credentialId,
                publicKey: publicKey,
            },
            getFn: resolved.getFn,
            ...(config.rpId ? { rpId: config.rpId } : {}),
        });

        const chain = Account.buildChainConfig(chainId, apiKey, paymasterUrl, paymasterContext);
        const bundlerClient = getBundlerClient(chain);
        // A credential with no entry on this device asks the backend.
        const checked = passkeyAccount
            ? await Account.storedRecordOf(passkeyManager, passkeyAccount, chainId, apiKey)
            : {
                  record: await Account.fetchAccountRecordOf(passkeyManager, credentialId, publicKey, chainId, apiKey),
                  replace: false,
              };
        const smartAccount = await createSmartAccount(
            webAuthnAccount,
            bundlerClient as JustanAccountImplementation['client'],
            checked.record
        );
        Account.persistRecord(passkeyManager, passkeyAccount, checked);

        // Use passkeyAccount if found, otherwise create minimal metadata
        const accountMetadata = passkeyAccount ?? {
            username: '',
            credentialId,
            publicKey,
            creationDate: new Date().toISOString(),
            isImported: false,
        };

        return new Account(smartAccount, chain, apiKey, webAuthnAccount, accountMetadata);
    }

    /**
     * Create a new account with a passkey
     *
     * @param config - Account configuration
     * @param options - Options for creating the passkey
     * @returns Promise resolving to the new Account instance
     *
     * @example
     * ```typescript
     * const account = await Account.create(
     *   { chainId: 1, apiKey: 'your-api-key' },
     *   { username: 'myuser' }
     * );
     * ```
     */
    static async create(config: AccountConfig, options: CreateAccountOptions): Promise<Account> {
        const { chainId, apiKey, paymasterUrl, paymasterContext } = config;
        const { username } = options;

        const resolved = resolvePasskeyOptions({
            nativeGetFn: config.nativeGetFn,
            nativeCreateFn: config.nativeCreateFn,
        });

        const resolvedRpId = resolveRpId(config.rpId);
        const resolvedRpName = config.rpName ?? 'JAW';

        const passkeyManager = Account.passkeyManager(config);

        // Create the passkey
        const { credentialId, publicKey, webAuthnAccount, passkeyAccount, authenticator } =
            await passkeyManager.createPasskey(
                username,
                resolvedRpId,
                resolvedRpName,
                undefined, // createFn — browser uses default, native path uses internalNativeCreateFn
                resolved.internalNativeCreateFn,
                resolved.getFn
            );

        const chain = Account.buildChainConfig(chainId, apiKey, paymasterUrl, paymasterContext);

        const bundlerClient = getBundlerClient(chain);
        const record = deriveNewAccountRecord(publicKey);
        const smartAccount = await createSmartAccount(
            webAuthnAccount,
            bundlerClient as JustanAccountImplementation['client'],
            record
        );
        const address = await smartAccount.getAddress();

        // Store the passkey account with the smart account address and the record it was created from
        await passkeyManager.storePasskeyAccount(
            username,
            credentialId,
            publicKey,
            address,
            false,
            record,
            authenticator
        );

        // Log account issuance for analytics (fire-and-forget)
        logAccountIssuance({ address, type: 'create', apiKey });

        return new Account(smartAccount, chain, apiKey, webAuthnAccount, passkeyAccount);
    }

    /**
     * Import a passkey from cloud backup
     *
     * @param config - Account configuration
     * @returns Promise resolving to the imported Account instance
     *
     * @example
     * ```typescript
     * const account = await Account.import({ chainId: 1, apiKey: 'your-api-key' });
     * ```
     */
    static async import(config: AccountConfig): Promise<Account> {
        const { chainId, apiKey, paymasterUrl, paymasterContext } = config;

        const resolved = resolvePasskeyOptions({
            nativeGetFn: config.nativeGetFn,
        });

        const passkeyManager = Account.passkeyManager(config);

        // Import passkey from cloud backup
        const importResult = await passkeyManager.importPasskeyAccount(resolved.getFn, config.rpId);

        const webAuthnAccount = toWebAuthnAccount({
            credential: {
                id: importResult.credential.id,
                publicKey: importResult.credential.publicKey,
            },
            getFn: resolved.getFn,
            ...(config.rpId ? { rpId: config.rpId } : {}),
        });

        const chain = Account.buildChainConfig(chainId, apiKey, paymasterUrl, paymasterContext);

        const record = await Account.fetchAccountRecordOf(
            passkeyManager,
            importResult.credential.id,
            importResult.credential.publicKey,
            chainId,
            apiKey
        );

        const bundlerClient = getBundlerClient(chain);
        const smartAccount = await createSmartAccount(
            webAuthnAccount,
            bundlerClient as JustanAccountImplementation['client'],
            record
        );
        const address = await smartAccount.getAddress();

        // Store for login (marks as imported)
        await passkeyManager.storePasskeyAccountForLogin(importResult.credential.id, address, false, record);
        // Saved locally before this returns; the passkey server is told in the background.
        if (importResult.authenticator) {
            void passkeyManager.recordAuthenticatorInfo(
                importResult.credential.id,
                importResult.authenticator,
                false,
                importResult.proof
            );
        }

        const passkeyAccount = passkeyManager.getAccountByCredentialId(importResult.credential.id);
        if (!passkeyAccount) {
            throw new Error('Failed to retrieve imported passkey account.');
        }

        // Log account issuance for analytics (fire-and-forget)
        logAccountIssuance({ address, type: 'import', apiKey });

        return new Account(smartAccount, chain, apiKey, webAuthnAccount, passkeyAccount);
    }

    /**
     * Create an account from a LocalAccount (e.g., from Privy, Dynamic, or private key)
     *
     * This method is ideal for server-side usage or when integrating with
     * embedded wallet providers like Privy, Dynamic, Magic, Turnkey, etc.
     *
     * @param config - Account configuration
     * @param localAccount - A viem LocalAccount instance
     * @param options - Optional settings
     * @param options.eip7702 - If true, the EOA address is preserved as the smart account address
     *                          via EIP-7702 delegation instead of creating a new counterfactual address
     * @returns Promise resolving to the Account instance
     *
     * @example
     * ```typescript
     * import { privateKeyToAccount } from 'viem/accounts';
     *
     * // New counterfactual address
     * const account = await Account.fromLocalAccount(
     *   { chainId: 1, apiKey: 'your-api-key' },
     *   privateKeyToAccount('0x...')
     * );
     *
     * // Keep EOA address via EIP-7702
     * const account = await Account.fromLocalAccount(
     *   { chainId: 1, apiKey: 'your-api-key' },
     *   privateKeyToAccount('0x...'),
     *   { eip7702: true }
     * );
     * // account.address === eoa.address
     * ```
     */
    static async fromLocalAccount(
        config: AccountConfig,
        localAccount: LocalAccount,
        options?: { eip7702?: boolean }
    ): Promise<Account> {
        const { chainId, apiKey, paymasterUrl, paymasterContext } = config;
        const isEip7702 = options?.eip7702 ?? false;

        const chain = Account.buildChainConfig(chainId, apiKey, paymasterUrl, paymasterContext);

        const bundlerClient = getBundlerClient(chain);
        const smartAccount = isEip7702
            ? await createSmartAccountEip7702(localAccount, bundlerClient as JustanAccountImplementation['client'])
            : await createSmartAccount(localAccount, bundlerClient as JustanAccountImplementation['client']);

        const address = await smartAccount.getAddress();

        // Log account issuance for analytics (fire-and-forget)
        logAccountIssuance({ address, type: 'fromLocalAccount', apiKey });

        return new Account(smartAccount, chain, apiKey, localAccount, undefined, isEip7702 ? localAccount : undefined);
    }

    // ============================================
    // Static Utility Methods
    // ============================================

    /**
     * Get the authenticated account address without fully loading the account
     *
     * Use this to check if authenticated: `Account.getAuthenticatedAddress() !== null`
     *
     * @param apiKey - Optional API key
     * @returns The account address or null if not authenticated
     *
     * @example
     * ```typescript
     * const address = Account.getAuthenticatedAddress('your-api-key');
     * if (address) {
     *   console.log('Current address:', address);
     *   const account = await Account.get({ chainId: 1, apiKey: 'your-api-key' });
     * }
     * ```
     */
    static getAuthenticatedAddress(apiKey?: string, storage?: SyncStorage): Address | null {
        const passkeyManager = new PasskeyManager(storage, undefined, apiKey);
        const authResult = passkeyManager.checkAuth();
        return authResult.isAuthenticated && authResult.address ? (authResult.address as Address) : null;
    }

    /**
     * Get all stored passkey accounts
     *
     * @param apiKey - Optional API key
     * @param storage - Optional custom storage (defaults to localStorage on web, in-memory in RN)
     * @returns Array of stored passkey accounts
     *
     * @example
     * ```typescript
     * const accounts = Account.getStoredAccounts('your-api-key');
     * console.log(`Found ${accounts.length} stored accounts`);
     * ```
     */
    static getStoredAccounts(apiKey?: string, storage?: SyncStorage): PasskeyAccount[] {
        const passkeyManager = new PasskeyManager(storage, undefined, apiKey);
        return passkeyManager.fetchAccounts();
    }

    /**
     * Get the currently authenticated account data
     *
     * @param apiKey - Optional API key
     * @param storage - Optional custom storage (defaults to localStorage on web, in-memory in RN)
     * @returns The current account data if authenticated, null otherwise
     *
     * @example
     * ```typescript
     * const account = Account.getCurrentAccount('your-api-key');
     * if (account) {
     *   console.log(`Authenticated as: ${account.username}`);
     * }
     * ```
     */
    static getCurrentAccount(apiKey?: string, storage?: SyncStorage): PasskeyAccount | null {
        const passkeyManager = new PasskeyManager(storage, undefined, apiKey);
        return passkeyManager.getCurrentAccount() || null;
    }

    /**
     * Clear authentication state (logout)
     *
     * @param apiKey - Optional API key
     * @param storage - Optional custom storage (defaults to localStorage on web, in-memory in RN)
     *
     * @example
     * ```typescript
     * Account.logout('your-api-key');
     * ```
     */
    static logout(apiKey?: string, storage?: SyncStorage): void {
        const passkeyManager = new PasskeyManager(storage, undefined, apiKey);
        passkeyManager.logout();
    }

    // ============================================
    // Instance Properties
    // ============================================

    /**
     * The smart account address
     */
    get address(): Address {
        return this._smartAccount.address;
    }

    /**
     * The current chain ID
     */
    get chainId(): number {
        return this._chain.id;
    }

    // ============================================
    // Instance Methods - Info
    // ============================================

    /**
     * Get account metadata (only available for passkey-based accounts)
     *
     * @returns Account metadata including username, creation date, and import status,
     *          or null for accounts created via fromLocalAccount
     *
     * @example
     * ```typescript
     * const metadata = account.getMetadata();
     * if (metadata) {
     *   console.log(`Username: ${metadata.username}`);
     *   console.log(`Created: ${metadata.creationDate}`);
     * } else {
     *   console.log('Local account - no passkey metadata');
     * }
     * ```
     */
    getMetadata(): AccountMetadata | null {
        if (!this._passkeyAccount) {
            return null;
        }
        return {
            username: this._passkeyAccount.username,
            creationDate: this._passkeyAccount.creationDate,
            isImported: this._passkeyAccount.isImported,
            credentialId: this._passkeyAccount.credentialId,
        };
    }

    /**
     * Get the underlying viem SmartAccount for advanced operations
     *
     * @returns The raw SmartAccount instance
     *
     * @example
     * ```typescript
     * const smartAccount = account.getSmartAccount();
     * // Use for advanced viem operations
     * ```
     */
    getSmartAccount(): SmartAccount {
        return this._smartAccount;
    }

    /**
     * Get the SmartAccount for a given address, resolving an override if needed.
     * If the address matches the connected account (or is omitted), returns the default SmartAccount.
     * Otherwise, creates a temporary SmartAccount for the target address using the current signer.
     */
    async getSmartAccountFor(address?: Address): Promise<SmartAccount> {
        return this.resolveSmartAccount(address);
    }

    /**
     * Get the chain configuration
     *
     * @returns The Chain configuration object
     *
     * @example
     * ```typescript
     * const chain = account.getChain();
     * console.log(`Paymaster: ${chain.paymaster?.url}`);
     * ```
     */
    getChain(): Chain {
        return { ...this._chain };
    }

    /**
     * Get the smart account address (async)
     *
     * This is useful for getting the counterfactual address before the account is deployed.
     * For deployed accounts, this returns the same value as the `address` property.
     *
     * @returns Promise resolving to the account address
     *
     * @example
     * ```typescript
     * const address = await account.getAddress();
     * console.log('Address:', address);
     * ```
     */
    async getAddress(): Promise<Address> {
        return await this._smartAccount.getAddress();
    }

    // ============================================
    // Instance Methods - Signing
    // ============================================

    /**
     * Sign a personal message
     *
     * @param message - The message to sign
     * @returns Promise resolving to the signature
     *
     * @example
     * ```typescript
     * const signature = await account.signMessage('Hello, World!');
     * ```
     */
    async signMessage(message: string, options?: { address?: Address }): Promise<Hex> {
        const smartAccount = await this.resolveSmartAccount(options?.address);
        return await smartAccount.signMessage({ message });
    }

    /**
     * Sign EIP-712 typed data
     *
     * @param typedData - The typed data to sign
     * @returns Promise resolving to the signature
     *
     * @example
     * ```typescript
     * const signature = await account.signTypedData({
     *   domain: { name: 'MyApp', version: '1' },
     *   types: { Message: [{ name: 'content', type: 'string' }] },
     *   primaryType: 'Message',
     *   message: { content: 'Hello' }
     * });
     * ```
     */
    async signTypedData(
        typedData: TypedDataDefinition<TypedData, string>,
        options?: { address?: Address }
    ): Promise<Hex> {
        const smartAccount = await this.resolveSmartAccount(options?.address);
        return await smartAccount.signTypedData(typedData);
    }

    // ============================================
    // Instance Methods - Transactions
    // ============================================

    /**
     * Send a transaction and wait for the receipt
     *
     * @param calls - Array of transaction calls
     * @returns Promise resolving to the transaction hash
     *
     * @example
     * ```typescript
     * import { parseEther } from 'viem';
     *
     * const hash = await account.sendTransaction([
     *   { to: '0x...', value: parseEther('0.1') },  // Send 0.1 ETH
     *   { to: '0x...', data: '0x...' }              // Contract call
     * ]);
     * ```
     */
    async sendTransaction(
        calls: TransactionCall[],
        paymasterUrlOverride?: string,
        paymasterContextOverride?: Record<string, unknown>,
        from?: Address
    ): Promise<Hash> {
        return await this.sendWithPaymaster(
            calls,
            sendSmartAccountTransaction,
            paymasterUrlOverride,
            paymasterContextOverride,
            from
        );
    }

    /**
     * Send calls from this account, wait for their result, and say whether the
     * operation succeeded and in which block: what `sendTransaction` does,
     * without taking a reverted operation for a landed one.
     *
     * @param callGasHeadroom - Call gas to ask for on top of the bundler's estimate, for a call it underestimates
     */
    private async sendCallsForResult(
        calls: TransactionCall[],
        callGasHeadroom?: bigint
    ): Promise<{ transactionHash: Hash; success: boolean; blockNumber: bigint }> {
        return await this.sendWithPaymaster(
            calls,
            sendSmartAccountTransactionForResult,
            undefined,
            undefined,
            undefined,
            callGasHeadroom
        );
    }

    /**
     * The send path of `sendTransaction`: the effective paymaster, the ERC-20
     * approval it needs prepended, the owner setup, and a refusal over the fee
     * or over a signer that no longer owns the account typed; `send` sends the
     * final calls and waits.
     */
    private async sendWithPaymaster<T>(
        calls: TransactionCall[],
        send: (...args: Parameters<typeof sendSmartAccountTransactionForResult>) => Promise<T>,
        paymasterUrlOverride?: string,
        paymasterContextOverride?: Record<string, unknown>,
        from?: Address,
        callGasHeadroom?: bigint
    ): Promise<T> {
        const smartAccount = await this.resolveSmartAccount(from);
        const isOverride = this.isAddressOverride(from);

        const formattedCalls = calls.map((call) => ({
            to: call.to,
            value: Account.parseValue(call.value),
            data: call.data,
        }));

        // If using JAW ERC-20 paymaster, prepend approval call if needed
        const paymaster = this.resolveEffectivePaymaster(paymasterUrlOverride, paymasterContextOverride);
        const ownerSetup = isOverride ? undefined : this._ownerSetup;
        try {
            const approvalCall = await this.createErc20ApprovalCall(
                paymaster.url,
                paymaster.context,
                formattedCalls,
                smartAccount,
                ownerSetup,
                callGasHeadroom
            );
            const finalCalls = approvalCall ? [approvalCall, ...formattedCalls] : formattedCalls;

            return await send(
                smartAccount,
                finalCalls,
                this._chain,
                paymaster.url,
                paymaster.context,
                this._apiKey,
                ownerSetup,
                callGasHeadroom
            );
        } catch (error) {
            const typed = await Account.typedFeeRefusal(error, paymaster.context);
            throw typed === error ? await this.typedSignerRefusal(error, smartAccount.address) : typed;
        }
    }

    /**
     * Send multiple calls as a bundled user operation without waiting for receipt
     *
     * @param calls - Array of transaction calls
     * @param options - Optional settings including permissionId for permission-based execution
     * @returns Promise resolving to the user operation ID and chain ID
     *
     * @example
     * ```typescript
     * import { parseEther } from 'viem';
     *
     * // Standard execution
     * const { id, chainId } = await account.sendCalls([
     *   { to: '0x...', value: parseEther('0.1') }
     * ]);
     * console.log('UserOp hash:', id);
     *
     * // Execution with permission (delegated execution)
     * const { id, chainId } = await account.sendCalls(
     *   [{ to: '0x...', value: parseEther('0.1') }],
     *   { permissionId: '0x...' }
     * );
     *
     * // Check status later
     * const status = await account.getCallStatus(id);
     * ```
     */
    async sendCalls(
        calls: TransactionCall[],
        options?: SendCallsOptions,
        paymasterUrlOverride?: string,
        paymasterContextOverride?: Record<string, unknown>
    ): Promise<BundledTransactionResult> {
        const smartAccount = await this.resolveSmartAccount(options?.from);
        const isOverride = this.isAddressOverride(options?.from);

        const formattedCalls = calls.map((call) => ({
            to: call.to,
            value: Account.parseValue(call.value),
            data: call.data,
        }));

        const paymaster = this.resolveEffectivePaymaster(paymasterUrlOverride, paymasterContextOverride);

        // No owner setup when overriding the address: the target is another account, not this one
        const ownerSetup = isOverride ? undefined : this._ownerSetup;

        let result: BundledTransactionResult;

        try {
            if (options?.permissionId) {
                // Execute through permission manager.
                //
                // The permission-manager call is built here rather than downstream so
                // the ERC-20 approval can be sized over it. What goes out is the
                // wrapper, not the raw calls, and its signature verification and spend
                // accounting cost gas the raw calls do not — sizing over the raw calls
                // approves a ceiling under what the paymaster then charges. It is
                // handed down so the permission is still fetched once and the sized
                // userOp is the sent one.
                const permission = relayPermissionToPermission(
                    await getPermissionFromRelay(options.permissionId, this._apiKey)
                );
                const permissionCall = buildPermissionManagerCall(permission, formattedCalls);

                // The approval call must be placed at the spender level (alongside the
                // permission manager call), not inside the permission batch — the
                // permission manager validates each call's selector and would reject
                // the approve selector.
                const approvalCall = await this.createErc20ApprovalCall(
                    paymaster.url,
                    paymaster.context,
                    [permissionCall],
                    smartAccount,
                    ownerSetup
                );

                result = await sendSmartAccountCallsWithPermission(
                    smartAccount,
                    formattedCalls,
                    this._chain,
                    options.permissionId,
                    this._apiKey,
                    paymaster.url,
                    paymaster.context,
                    ownerSetup,
                    approvalCall ?? undefined,
                    permissionCall,
                    options.onSigned
                );
            } else {
                // Standard execution (owner setup handled inside sendSmartAccountCalls)
                const approvalCall = await this.createErc20ApprovalCall(
                    paymaster.url,
                    paymaster.context,
                    formattedCalls,
                    smartAccount,
                    ownerSetup
                );
                const finalCalls = approvalCall ? [approvalCall, ...formattedCalls] : formattedCalls;
                result = await sendSmartAccountCalls(
                    smartAccount,
                    finalCalls,
                    this._chain,
                    paymaster.url,
                    paymaster.context,
                    ownerSetup,
                    options?.onSigned
                );
            }
        } catch (error) {
            const typed = await Account.typedFeeRefusal(error, paymaster.context);
            throw typed === error ? await this.typedSignerRefusal(error, smartAccount.address) : typed;
        }

        // Store call status as pending and start background receipt waiting
        storeCallStatus(result.id, result.chainId, this._apiKey);
        waitForReceiptInBackground(result.id, result.chainId, this._apiKey);

        return result;
    }

    /**
     * Get the status of a previously submitted call batch
     *
     * Resolves the in-memory store first (populated by `sendCalls` in the same
     * process). On a miss — typical for short-lived processes like the CLI, or
     * for browsers after a page reload — falls back to querying the bundler
     * directly via `eth_getUserOperationReceipt` so the chain stays the source
     * of truth.
     *
     * @param batchId - The batch ID (userOpHash) returned from sendCalls
     * @returns The call status in EIP-5792 format, or undefined if neither the
     *          in-memory store nor the bundler knows the batch.
     *
     * @example
     * ```typescript
     * const { id } = await account.sendCalls([{ to: '0x...', value: '0.1' }]);
     *
     * // Check status
     * const status = await account.getCallStatus(id);
     * if (status) {
     *   console.log('Status code:', status.status); // 100=pending, 200=completed, 400=failed, 500=reverted
     *   if (status.receipts) {
     *     console.log('Transaction hash:', status.receipts[0].transactionHash);
     *   }
     * }
     * ```
     */
    async getCallStatus(batchId: Hash): Promise<CallStatusResponse | undefined> {
        const cached = getCallStatusEIP5792(batchId);
        if (cached) {
            return cached;
        }

        let receipt;
        try {
            const bundlerClient = getBundlerClient(this._chain);
            receipt = await bundlerClient.getUserOperationReceipt({ hash: batchId });
        } catch {
            return undefined;
        }

        if (!receipt) {
            return undefined;
        }

        const success = receipt.success === true;
        return {
            version: '2.0.0',
            id: batchId,
            chainId: numberToHex(this._chain.id) as `0x${string}`,
            status: success ? 200 : 500,
            atomic: true,
            receipts: transformReceiptsToEIP5792([receipt]),
        };
    }

    /**
     * Estimate gas for a transaction
     *
     * @param calls - Array of transaction calls
     * @param options - Optional settings including permissionId for permission-based execution
     * @returns Promise resolving to the estimated gas amount
     *
     * @example
     * ```typescript
     * import { parseEther } from 'viem';
     *
     * const gas = await account.estimateGas([
     *   { to: '0x...', value: parseEther('0.1') }
     * ]);
     * console.log('Estimated gas:', gas.toString());
     * ```
     */
    async estimateGas(calls: TransactionCall[], options?: { permissionId?: Hex; address?: Address }): Promise<bigint> {
        const smartAccount = await this.resolveSmartAccount(options?.address);

        const formattedCalls = calls.map((call) => ({
            to: call.to,
            value: Account.parseValue(call.value),
            data: call.data,
        }));

        if (options?.permissionId) {
            // Estimate gas for permission-based execution through the permission manager
            return await estimateUserOpGasWithPermission(
                smartAccount,
                formattedCalls,
                this._chain,
                options.permissionId,
                this._apiKey
            );
        }

        return await estimateUserOpGas(smartAccount, formattedCalls, this._chain);
    }

    /**
     * Calculate gas cost in ETH
     *
     * @param calls - Array of transaction calls
     * @param options - Optional settings including permissionId for permission-based execution
     * @returns Promise resolving to the gas cost in ETH as a string
     *
     * @example
     * ```typescript
     * import { parseEther } from 'viem';
     *
     * const cost = await account.calculateGasCost([
     *   { to: '0x...', value: parseEther('0.1') }
     * ]);
     * console.log('Gas cost:', cost, 'ETH');
     * ```
     */
    async calculateGasCost(
        calls: TransactionCall[],
        options?: { permissionId?: Hex; address?: Address }
    ): Promise<string> {
        const gas = await this.estimateGas(calls, options);
        return await calculateGas(this._chain, gas);
    }

    // ============================================
    // Instance Methods - Permissions
    // ============================================

    /**
     * Grant permissions to a spender
     *
     * @param expiry - Timestamp when the permission expires (unix seconds)
     * @param spender - Address that can use the permission
     * @param permissions - Permissions to grant (calls and/or spends)
     * @param paymasterUrlOverride - Optional paymaster URL for ERC-20 payment
     * @param paymasterContextOverride - Optional paymaster context (e.g., token address for ERC-20 payment)
     * @returns Promise resolving to the grant permissions response
     *
     * @example
     * ```typescript
     * const response = await account.grantPermissions(
     *   Math.floor(Date.now() / 1000) + 3600, // 1 hour
     *   '0xSpenderAddress...',
     *   {
     *     calls: [{ target: '0x...', selector: '0xa9059cbb' }],
     *     spends: [{ token: '0xEee...', limit: '1000000000000000000', period: 'day' }]
     *   }
     * );
     * console.log('Permission ID:', response.permissionId);
     * ```
     */
    async grantPermissions(
        expiry: number,
        spender: Address,
        permissions: PermissionsDetail,
        paymasterUrlOverride?: string,
        paymasterContextOverride?: Record<string, unknown>,
        address?: Address,
        options?: GrantPermissionsOptions
    ): Promise<WalletGrantPermissionsResponse> {
        const smartAccount = await this.resolveSmartAccount(address);

        // Build the permission call for gas estimation
        const permissionCall = buildGrantPermissionCall(smartAccount.address, spender, expiry, permissions);

        const paymaster = this.resolveEffectivePaymaster(paymasterUrlOverride, paymasterContextOverride);

        // Ahead of the approval sizing, so the ceiling covers the transfer too.
        // Checked rather than priced: the amount is the one the screen showed,
        // and a grant that cannot send exactly that fails here, before signing.
        const prefundCall = options?.prefund
            ? await checkSpenderPrefund({
                  prefund: options.prefund,
                  account: smartAccount.address,
                  spender,
                  permissions,
                  paymasterContext: paymaster.context,
                  read: this.prefundReader(),
              })
            : null;

        const calls = prefundCall ? [prefundCall, permissionCall] : [permissionCall];

        // Check if we need an ERC-20 approval for the paymaster. A `gas` in the
        // context was sized by the caller over this same batch, transfer
        // included, since the transfer was known before the screen rendered.
        try {
            const approvalCall = await this.createErc20ApprovalCall(
                paymaster.url,
                paymaster.context,
                calls,
                smartAccount
            );

            return await grantSmartAccountPermissions(
                smartAccount,
                expiry,
                spender,
                permissions,
                this._chain,
                this._apiKey,
                paymaster.url,
                paymaster.context,
                [approvalCall, prefundCall].filter((call) => call !== null),
                { note: options?.note }
            );
        } catch (error) {
            throw await Account.typedFeeRefusal(error, paymaster.context);
        }
    }

    /**
     * The transfer that would leave the spender able to pay for its own first
     * userOp, sized for the grant screen to show before the user confirms. Pass
     * a `transfer` result to `grantPermissions` as `options.prefund`, and
     * include `spenderPrefundCall(quote)` in the batch the fee is estimated
     * over. See `spenderPrefund.ts` for the rules.
     *
     * @returns The transfer, the reason there cannot be one the user could act
     * on, or null when none is needed or it could not be priced.
     */
    async quoteSpenderPrefund(
        spender: Address,
        permissions: PermissionsDetail,
        address?: Address
    ): Promise<SpenderPrefundQuote | null> {
        const smartAccount = await this.resolveSmartAccount(address);
        return await quoteSpenderPrefund({
            account: smartAccount.address,
            spender,
            permissions,
            read: this.prefundReader(),
        });
    }

    /**
     * The reads that size a prefund, all of them from JAW. They decide how much
     * leaves the account, to a spender the requester chose. `chain.rpcUrl` is
     * JAW's (`buildChainConfig`), but `chain.paymaster` is the requester's: it
     * rides in on the request from the dapp's own `paymasters` config, and keys
     * builds the account from it. An inflated rate trims the transfer to the
     * whole allowance and lands it outside the permission.
     */
    private prefundReader(): PrefundReader {
        const publicClient = createPublicClient({
            chain: { id: this._chain.id } as Parameters<typeof createPublicClient>[0]['chain'],
            transport: jawHttp(this._chain.rpcUrl),
        });

        return {
            balanceOf: (token: Address, owner: Address) =>
                token.toLowerCase() === NATIVE_TOKEN.toLowerCase()
                    ? publicClient.getBalance({ address: owner })
                    : publicClient.readContract({
                          address: token,
                          abi: erc20Abi,
                          functionName: 'balanceOf',
                          args: [owner],
                      }),
            gasPrice: () => publicClient.getGasPrice(),
            exchangeRate: async (token: Address) => {
                const url = jawPaymasterUrl(this._chain.id, this._apiKey);
                try {
                    const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
                    const quotes = await fetchTokenQuotes(url, this._chain.id, [token]);
                    const rate = quotes.find(
                        (q) => q.tokenAddress?.toLowerCase() === token.toLowerCase()
                    )?.exchangeRate;
                    // A paymaster that answers but does not take this token.
                    // Said out loud: otherwise it is a grant screen with no
                    // prefund on it and a session that cannot pay, with nothing
                    // connecting the two.
                    if (rate === undefined) {
                        console.warn(`The paymaster does not quote ${token}, so the spender will not be funded.`);
                        return null;
                    }
                    return rate;
                } catch (error) {
                    // The grant is what the user came to do; a paymaster that
                    // will not quote is not a reason to fail it. It is a reason
                    // to say so, for the same reason as above.
                    console.warn('Could not price the spender prefund, granting without it:', withoutApiKey(error));
                    return null;
                }
            },
        };
    }

    /**
     * Revoke a previously granted permission
     *
     * @param permissionId - The permission ID (hash) to revoke
     * @param paymasterUrlOverride - Optional paymaster URL for ERC-20 payment
     * @param paymasterContextOverride - Optional paymaster context (e.g., token address for ERC-20 payment)
     * @returns Promise resolving to the revoke response
     *
     * @example
     * ```typescript
     * const response = await account.revokePermission('0x...');
     * console.log('Revoked:', response.success);
     * ```
     */
    async revokePermission(
        permissionId: Hex,
        paymasterUrlOverride?: string,
        paymasterContextOverride?: Record<string, unknown>,
        address?: Address
    ): Promise<RevokePermissionApiResponse> {
        const smartAccount = await this.resolveSmartAccount(address);

        const paymaster = this.resolveEffectivePaymaster(paymasterUrlOverride, paymasterContextOverride);

        // Build the revoke call for gas estimation (requires fetching permission from relay)
        let revokeCalls: Array<{ to: Address; data: Hex }> = [];
        try {
            const relayPermission = await getPermissionFromRelay(permissionId, this._apiKey);
            const revokeCall = buildRevokePermissionCall(relayPermission);
            revokeCalls = [revokeCall];
        } catch (error) {
            // With no call there is nothing to size the approval over, and an
            // empty list walks past the estimation instead of failing it. Under
            // the ERC-20 paymaster that means the revoke reaches it with no
            // allowance behind it, which it cannot settle. Anywhere else the
            // estimation is one the send can do without.
            if (Account.isJawErc20Paymaster(paymaster.url)) {
                throw new Error(
                    `Could not fetch permission ${permissionId} to size the ERC-20 paymaster approval: ` +
                        `${error instanceof Error ? error.message : String(error)}. ` +
                        'Retry, or revoke without the ERC-20 paymaster.',
                    { cause: error }
                );
            }
            console.warn('Could not fetch permission for gas estimation:', withoutApiKey(error));
        }

        try {
            // Check if we need an ERC-20 approval for the paymaster
            const approvalCall = await this.createErc20ApprovalCall(
                paymaster.url,
                paymaster.context,
                revokeCalls,
                smartAccount
            );

            return await revokeSmartAccountPermission(
                smartAccount,
                permissionId,
                this._chain,
                this._apiKey,
                paymaster.url,
                paymaster.context,
                approvalCall || undefined
            );
        } catch (error) {
            throw await Account.typedFeeRefusal(error, paymaster.context);
        }
    }

    /**
     * Get details of a previously granted permission from the relay
     *
     * @param permissionId - The permission ID (hash) to fetch
     * @returns Promise resolving to the permission details in the same format as grantPermissions response
     *
     * @example
     * ```typescript
     * const details = await account.getPermission('0x...');
     * console.log('Spender:', details.spender);
     * console.log('Expires:', new Date(details.end * 1000));
     * console.log('Calls:', details.calls);
     * console.log('Spends:', details.spends);
     * ```
     */
    async getPermission(permissionId: Hex): Promise<WalletGrantPermissionsResponse> {
        const relayResponse = await getPermissionFromRelay(permissionId, this._apiKey);

        // Transform relay response to WalletGrantPermissionsResponse format
        // Every call carries its checker, as on the grant response, so the hash can be rebuilt.
        const calls: CallPermissionDetail[] = relayResponse.calls.map(relayCallToCallPermission);

        const spends: SpendPermissionDetail[] = relayResponse.spends.map((spend) => ({
            token: spend.token as Address,
            allowance: spend.allowance,
            unit: spend.unit,
            multiplier: spend.multiplier,
        }));

        return {
            account: relayResponse.account as Address,
            spender: relayResponse.spender as Address,
            start: relayResponse.start,
            end: relayResponse.end,
            salt: relayResponse.salt as Hex,
            calls,
            spends,
            permissionId: relayResponse.permissionId as Hex,
            chainId: relayResponse.chainId as Hex,
        };
    }

    // ============================================
    // Recovery
    // ============================================

    /**
     * Start the recovery of an account whose passkey is lost: create a new
     * passkey and open a request for the account's guardians to approve. The
     * new passkey becomes an owner once enough guardians approve and the delay
     * passes; until then signing in with it throws RecoveryNotFinishedError.
     *
     * The passkey is linked to the account on the backend, so signing in with
     * it later finds the account. It is not added to this device's stored
     * accounts: with no record of its own, it would open the wrong address.
     *
     * Reads `apiKey`, `storage`, `serverUrl` and the passkey options of
     * `config`; no chain is involved.
     *
     * Every check that needs no passkey runs before the passkey prompt: the
     * username, and whether recovery is set up for the account.
     *
     * @param config - Account configuration
     * @param options - The account to recover and the new passkey's username, used trimmed for the passkey and its link
     * @returns The request to share with the guardians, and the new passkey
     * @throws -32602 when the username is empty or longer than 100 characters once trimmed, recovery is not set up for the account on any network, or no network that answered has it set up and another did not answer; no passkey is created
     * @throws {RecoveryPasskeyNotLinkedError} when the request is open but the backend refused the link; it carries the request id and the new passkey
     * @throws {RecoveryBackendError} when the recovery config cannot be read (before any passkey prompt) or the request cannot be opened; its `stored` says whether a request is open anyway
     *
     * @example
     * ```typescript
     * const started = await Account.startRecovery(
     *   { chainId: 1, apiKey: 'your-api-key' },
     *   { account: '0x…', username: 'alice' }
     * );
     * // Share started.requestId with the guardians, then follow it with getCeremony
     * ```
     */
    static async startRecovery(config: AccountConfig, options: StartRecoveryOptions): Promise<StartedRecovery> {
        const { apiKey } = config;
        const { account, username } = options;

        // One name for the new passkey and its link, trimmed and held to 1 to 100 characters, as
        // account creation registers a passkey's name.
        const displayName = typeof username === 'string' ? username.trim() : '';
        if (!displayName || displayName.length > 100) {
            throw standardErrors.rpc.invalidParams({
                message: 'The username for the new passkey must be between 1 and 100 characters',
            });
        }

        const { chains } = await getRecoveryConfig(account, apiKey);
        const setUp = chains.some(
            (chain) => chain.status === 'OK' && chain.deployed && chain.enrolled && chain.recoveries.length > 0
        );
        if (!setUp) {
            const unanswered = chains.filter((chain) => chain.status !== 'OK').map((chain) => chain.chainId);
            throw standardErrors.rpc.invalidParams({
                message:
                    unanswered.length > 0
                        ? `Could not tell whether recovery is set up for this account: chain ${unanswered.join(', ')} did not answer; try again`
                        : 'Recovery is not set up for this account',
            });
        }

        const resolved = resolvePasskeyOptions({
            nativeGetFn: config.nativeGetFn,
            nativeCreateFn: config.nativeCreateFn,
        });
        const { credentialId, publicKey } = await createPasskeyUtils(
            displayName,
            resolveRpId(config.rpId),
            config.rpName ?? 'JAW',
            undefined, // createFn: the browser default, or internalNativeCreateFn on native
            resolved.internalNativeCreateFn,
            resolved.getFn
        );

        const ceremony = await createCeremony({ account, subject: publicKey, salt: randomSalt() }, apiKey);
        try {
            await Account.passkeyManager(config).addPasskeyToAccount(account, credentialId, publicKey, displayName);
        } catch (error) {
            throw new RecoveryPasskeyNotLinkedError(
                { requestId: ceremony.requestId, account, credentialId, publicKey },
                error
            );
        }

        return { ...ceremony, credentialId, publicKey };
    }

    /**
     * Approve a recovery request as one of its guardians, with this account's
     * own key. One signature, posted to the backend.
     *
     * What is signed is the ceremony the guardian was shown when the caller
     * passes it, else the one the backend holds for `requestId`; never a tuple
     * the caller assembles. Before any signing prompt, the ceremony's id must
     * hash from its own account, subject and salt, its expiry must lie between
     * now and `MAX_RECOVERY_APPROVAL_EXPIRY_SECONDS` ahead, and this account's
     * key must be one of its guardians.
     *
     * @param requestId - The ceremony's request id, from the link the recovering user shared
     * @param ceremony - The ceremony the guardian was shown, signed without a second read; read from the backend when omitted
     * @returns The approvals collected so far, and whether this one queued the request
     * @throws -32602 when the ceremony's id does not match it, its expiry has passed or is too far ahead, or this key is not one of its guardians; nothing is signed
     * @throws {RecoveryBackendError} when the ceremony cannot be read or the backend refuses the approval; its `stored` says whether the approval was recorded anyway
     *
     * @example
     * ```typescript
     * const approval = await account.approveRecovery('0x…');
     * console.log(`${approval.collected} of ${approval.threshold} approvals`);
     * ```
     */
    async approveRecovery(requestId: Hex, ceremony?: Ceremony): Promise<CeremonyApproval> {
        return await approveCeremonyAs(
            requestId,
            this.recoveryOwnerBytes(),
            async (typedData) => (await this.signRecoveryDigest(hashTypedData(typedData))).proof,
            this._apiKey,
            ceremony
        );
    }

    /**
     * Set up or edit recovery. The caller passes the desired end state, not the
     * edits: the methods that may get the account back and how many of them must
     * agree.
     *
     * Always one owner signature over a chain-free digest, relayed by JAW to
     * every network where the change can land (see `getRecoveryNetworks`): the
     * account is deployed, the recovery manager and this key are owners, and the
     * config matches the network the change is planned from. A first setup is
     * relayed like an edit. The result carries a batch id to poll with
     * `getAdminBatch` until no network is in flight. `getRecoverySetupPlan`
     * returns the same plan without signing, for a screen to show.
     *
     * A network that did not answer the config read, or whose owner read
     * failed, is not relayed to; it shows as `unreachable` in
     * `getRecoveryNetworks`. The result lists, in `skipped`, every network left
     * as it is that a screen should name: one `behind` or `out-of-sync`, which
     * `syncRecovery` brings into line once the owner agrees, one where this key
     * is `not-owner`, and one `unreachable`. This never repairs them itself.
     *
     * Before the signing prompt:
     * - the guardians and threshold the recovery manager holds on every network
     *   the change goes to are read on chain and must be the ones the backend
     *   answered, which the change was planned from;
     * - with `options.expected`, the change planned now must be the one shown;
     * - a request whose approvals have not expired, open somewhere or closed
     *   everywhere, must not be openable on a network the change writes to
     *   (`openableRequests` in the plan) unless its id is in
     *   `options.acknowledgeOpenableRequests`; and when some requests could
     *   not be read, in full or at all, while the change adds a guardian or
     *   lowers a threshold (`unreadRequests` in the plan), that list must hold
     *   `'unread-requests'`. A change that neither adds a guardian nor lowers
     *   a threshold on any network (removing guardians, raising a threshold,
     *   changing a wait) opens no request, so the account's requests are not
     *   read for it;
     * - every method uses `SIGNATURE_RECOVERY_PROVIDER_ADDRESS`, which verifies
     *   an address guardian with plain ecrecover, so each address guardian
     *   being added is read on every network the change goes to, and refused
     *   when it is a contract there or is this account itself: a smart account
     *   can never sign for itself that way. An EIP-7702 delegated address is
     *   still a key, and is accepted.
     *
     * The config is held to the same rules as a wallet_setupRecovery request
     * before anything is read or signed. A guardian may be given as a 20-byte
     * address; it is padded to 32 bytes.
     *
     * @param config - The desired methods and threshold
     * @param options.expected - The plan a screen showed; refused when the one planned now differs
     * @param options.acknowledgeOpenableRequests - The ids of the openable requests the screen showed, and `'unread-requests'` when it said some could not be read
     * @param options.baseChainId - The network to plan from instead of the one most networks share
     * @returns The status per network; a change that changes nothing sends nothing
     * @throws -32602 before anything is read when the config has no methods, a method listed twice, a commitment the provider cannot verify, a wait that is not a whole number of seconds from 0 to 4294967295, another provider, or a threshold that is not a whole number from 1 to the number of methods; nothing is signed
     * @throws -32602 when an address guardian being added is a contract or this account, no network can take the change (for example the account is deployed nowhere), `baseChainId` names a network that cannot take a change or holds no guardians, the change exceeds `MAX_RECOVERY_ADMIN_OPS` ops or `MAX_RECOVERY_ADMIN_CHAINS` networks, the plan changed since it was shown, or it would let a request be opened while its approvals are valid and the request, or `'unread-requests'`, is not acknowledged (`data.openableRequests` names each request and its expiry, `data.unreadRequests` says whether some could not be read); nothing is signed
     * @throws -32603 when the guardians on chain, or the code at a guardian's address, cannot be read; nothing is signed
     * @throws {RecoveryConfigMismatchError} when a network's manager holds other guardians than the backend answered; nothing is signed
     * @throws {RecoveryBackendError} when the config cannot be read (nothing is signed), or the backend refuses or does not answer the signed batch
     *
     * @example
     * ```typescript
     * const result = await account.setupRecovery({
     *   recoveries: [
     *     { commitment: toOwnerBytes('0xguardian…'), delay: 48 * 3600 },
     *     { commitment: toOwnerBytes('0xbackup…'), delay: 48 * 3600 },
     *   ],
     *   threshold: 2,
     * });
     * ```
     */
    async setupRecovery(config: RecoveryConfig, options?: RecoverySetupOptions): Promise<RecoverySetupResult> {
        const desired = normalizeRecoveryConfig(config?.recoveries, config?.threshold, 'Account.setupRecovery');
        const { networks, plan } = await this.planSetup(desired, options?.baseChainId);
        const { base } = plan;
        if (!base) {
            const unanswered = networks.networks
                .filter((network) => network.status === 'unreachable')
                .map((network) => network.chainId);
            throw standardErrors.rpc.invalidParams({
                message: `No network can take this recovery change: the account must be deployed on a network where recovery is available and this key is an owner${
                    unanswered.length > 0 ? `; chain ${unanswered.join(', ')} did not answer, try again` : ''
                }`,
            });
        }
        if (options?.expected && !sameRecoveryBatch(options.expected, plan)) throw Account.planChanged();
        Account.assertNoOpenableRequests(plan, options?.acknowledgeOpenableRequests);
        if (plan.ops.length === 0) return { door: 'relay', chains: [], skipped: plan.skipped };

        await this.assertManagersHold(Account.configsOf(networks, plan.chainIds));
        await this.assertAddressGuardiansAreKeys(plan.changes, plan.chainIds);
        return { ...(await this.relayRecoveryOps(plan.ops, plan.chainIds)), skipped: plan.skipped };
    }

    /**
     * What `setupRecovery` would sign for `config`, and where, without signing:
     * the changes and ops from the base network's config, the networks the
     * change is relayed to, the networks it leaves as they are, in
     * `openableRequests` the requests whose approvals, still valid, the change
     * would let be opened on a network it writes to, and in `unreadRequests`
     * whether requests that could not be read could be. Pass it back as
     * `setupRecovery`'s `options.expected`, so what is signed is what the
     * screen showed, with the ids of the requests it listed as
     * `options.acknowledgeOpenableRequests`.
     *
     * @param config - The desired methods and threshold, held to `setupRecovery`'s rules
     * @param options.baseChainId - The network to plan from instead of the one most networks share
     * @throws -32602 when the config breaks one of `setupRecovery`'s rules, or `baseChainId` names a network that cannot take a change or holds no guardians
     * @throws {RecoveryBackendError} when the config cannot be read
     */
    async getRecoverySetupPlan(config: RecoveryConfig, options?: { baseChainId?: number }): Promise<RecoverySetupPlan> {
        const desired = normalizeRecoveryConfig(config?.recoveries, config?.threshold, 'Account.getRecoverySetupPlan');
        return (await this.planSetup(desired, options?.baseChainId)).plan;
    }

    /**
     * The networks read and the setup planned from them, with the approvals in
     * force when the change adds a guardian or lowers a threshold somewhere:
     * any other change opens no request, so the requests are not read for it.
     */
    private async planSetup(
        desired: RecoveryConfig,
        baseChainId?: number
    ): Promise<{ networks: RecoveryNetworksPlan; plan: RecoverySetupPlan }> {
        const networks = await this.getRecoveryNetworks({ baseChainId });
        const bare = planRecoverySetup(networks, desired);
        const writes = Account.configsOf(networks, bare.chainIds).map((current) => ({ current, written: desired }));
        if (!bare.base || bare.ops.length === 0 || !recoveryChangeCanOpenRequests(writes)) {
            return { networks, plan: { ...bare, openableRequests: [], unreadRequests: false } };
        }
        const { approvals, incomplete } = await this.recoveryApprovalsInForce(
            networks.networks.map((network) => network.config)
        );
        return { networks, plan: planRecoverySetup(networks, desired, approvals, incomplete) };
    }

    /**
     * Bring the networks that are `behind` or `out-of-sync` into line with the
     * base network (see `getRecoveryNetworks`): copy its guardians and
     * threshold there, and nothing else. Only the owner starts it;
     * `setupRecovery` never does.
     *
     * One batch only carries one op list, and each network needs the ops that
     * take its own config to the base's, so networks are grouped by those ops:
     * one owner signature and one relayed batch per group, signed in turn. If
     * a later signature is refused or fails, the groups before it are already
     * relayed, and the error is a `RecoverySyncIncompleteError` listing them.
     * `getRecoverySyncPlan` returns the same groups without signing, for a
     * screen to show what each signature does and how many it takes.
     *
     * Every rule of `setupRecovery` holds: the guardians and threshold on chain
     * at the base and every network repaired must be the ones the backend
     * answered, the base's methods must use the signature provider with
     * commitments it can verify, an address guardian added is read for code on
     * every network it goes to, no batch exceeds `MAX_RECOVERY_ADMIN_OPS` ops
     * or `MAX_RECOVERY_ADMIN_CHAINS` networks, `options.expected` must match,
     * and a request whose valid approvals the repair would let be opened
     * refuses it unless its id is acknowledged, as is `'unread-requests'` when
     * the plan's `unreadRequests` is set. A repair that neither adds a
     * guardian nor lowers a threshold on any network opens no request, so the
     * account's requests are not read for it. The base is the config most
     * networks share unless `options.baseChainId` names another. A network where this
     * key is not an owner, or that did not answer, is left as it is and listed
     * in `skipped`.
     *
     * @param options.chainIds - The networks to repair; every one that differs from the base when omitted
     * @param options.expected - The repair a screen showed; refused when the groups planned now differ
     * @param options.acknowledgeOpenableRequests - The ids of the openable requests the screen showed, and `'unread-requests'` when it said some could not be read
     * @param options.baseChainId - The network whose guardians and threshold the repair copies, instead of the one most networks share
     * @returns One entry per signed group, with its batch id and networks, and the networks skipped
     * @throws -32602 when the base's config cannot be copied, `baseChainId` names a network that cannot take a change or holds no guardians, a network needs more than `MAX_RECOVERY_ADMIN_OPS` ops, an address guardian added is a contract or this account on a network it goes to, the plan changed since it was shown, or it would let a request be opened while its approvals are valid and it is not acknowledged; nothing is signed
     * @throws -32603 when the guardians on chain, or the code at a guardian's address, cannot be read; nothing is signed
     * @throws {RecoveryConfigMismatchError} when a network's manager holds other guardians than the backend answered; nothing is signed
     * @throws {RecoverySyncIncompleteError} when a group after the first is refused or fails; `sent` lists the batches already relayed
     * @throws {RecoveryBackendError} when the config cannot be read (nothing is signed), or the backend refuses or does not answer the first signed batch
     *
     * @example
     * ```typescript
     * const plan = await account.getRecoverySyncPlan();
     * if (plan.groups.length > 0) {
     *   const { batches } = await account.syncRecovery({ expected: plan });
     * }
     * ```
     */
    async syncRecovery(options?: RecoverySyncOptions): Promise<RecoverySyncResult> {
        const { networks, plan } = await this.planSync(options?.chainIds, options?.baseChainId);
        const { base, groups, skipped } = plan;
        if (options?.expected && !Account.sameGroups(options.expected.groups, groups)) throw Account.planChanged();
        Account.assertNoOpenableRequests(plan, options?.acknowledgeOpenableRequests);
        if (!base || groups.length === 0) return { batches: [], skipped };

        await this.assertManagersHold([
            base,
            ...Account.configsOf(
                networks,
                groups.flatMap((group) => group.chainIds)
            ),
        ]);
        for (const group of groups) {
            await this.assertAddressGuardiansAreKeys(group.changes, group.chainIds);
        }

        const batches: RecoverySyncResult['batches'] = [];
        for (const group of groups) {
            try {
                const { batchId, chains } = await this.relayRecoveryOps(group.ops, group.chainIds);
                batches.push({ batchId: batchId as Hex, chainIds: group.chainIds, chains });
            } catch (error) {
                if (batches.length === 0) throw error;
                throw new RecoverySyncIncompleteError(batches, error);
            }
        }
        return { batches, skipped };
    }

    /**
     * What `syncRecovery` would sign, group by group, without signing: the
     * base it copies, one group per signature, the networks it leaves as they
     * are, in `openableRequests` the requests whose approvals, still valid,
     * the repair would let be opened on a network it writes to, and in
     * `unreadRequests` whether requests that could not be read could be. Pass
     * it back as `syncRecovery`'s `options.expected`, with the same
     * `baseChainId`.
     *
     * @param options.chainIds - The networks to repair; every one that differs from the base when omitted
     * @param options.baseChainId - The network whose guardians and threshold the repair copies, instead of the one most networks share
     * @throws -32602 when the base's config cannot be copied, `baseChainId` names a network that cannot take a change or holds no guardians, or a network needs more than `MAX_RECOVERY_ADMIN_OPS` ops
     * @throws {RecoveryBackendError} when the config cannot be read
     */
    async getRecoverySyncPlan(options?: { chainIds?: number[]; baseChainId?: number }): Promise<RecoverySyncPlan> {
        return (await this.planSync(options?.chainIds, options?.baseChainId)).plan;
    }

    /**
     * The networks read and the repair planned from them, with the approvals
     * in force when the repair adds a guardian or lowers a threshold somewhere:
     * any other repair opens no request, so the requests are not read for it.
     */
    private async planSync(
        chainIds?: number[],
        baseChainId?: number
    ): Promise<{ networks: RecoveryNetworksPlan; plan: RecoverySyncPlan }> {
        const networks = await this.getRecoveryNetworks({ baseChainId });
        const bare = planRecoverySync(networks, chainIds);
        const written = bare.base && {
            recoveries: bare.base.recoveries.map(({ provider, commitment, delay }) => ({
                provider,
                commitment,
                delay,
            })),
            threshold: bare.base.threshold,
        };
        const writes = written
            ? Account.configsOf(
                  networks,
                  bare.groups.flatMap((group) => group.chainIds)
              ).map((current) => ({ current, written }))
            : [];
        if (bare.groups.length === 0 || !recoveryChangeCanOpenRequests(writes)) {
            return { networks, plan: { ...bare, openableRequests: [], unreadRequests: false } };
        }
        const { approvals, incomplete } = await this.recoveryApprovalsInForce(
            networks.networks.map((network) => network.config)
        );
        return { networks, plan: planRecoverySync(networks, chainIds, approvals, incomplete) };
    }

    /** The -32602 for a plan that differs from the one a screen showed. */
    private static planChanged() {
        return standardErrors.rpc.invalidParams({
            message:
                'The recovery change changed since it was shown: read it again and show the new one before signing',
        });
    }

    /** Whether the groups a screen showed are the groups planned now, in the same order. */
    private static sameGroups(shown: readonly RecoveryShownBatch[], planned: readonly RecoveryShownBatch[]): boolean {
        return shown.length === planned.length && shown.every((group, i) => sameRecoveryBatch(group, planned[i]));
    }

    /**
     * Refuses a change that would let a request be opened while its approvals
     * are valid, unless the caller acknowledged that request by its id, and a
     * change that could let a request that was not read be opened, unless the
     * caller acknowledged `'unread-requests'`. An acknowledgement that is not
     * a list acknowledges nothing.
     * @throws -32602 naming each request not acknowledged and when its approvals expire, with `data.openableRequests` and `data.unreadRequests`
     */
    private static assertNoOpenableRequests(
        plan: { openableRequests?: readonly RecoveryOpenableRequest[]; unreadRequests?: boolean },
        acknowledged: readonly RecoveryAcknowledgement[] | undefined
    ): void {
        const openable = plan.openableRequests ?? [];
        const unread = plan.unreadRequests === true;
        const given = new Set(
            (Array.isArray(acknowledged) ? acknowledged : [])
                .filter((value): value is string => typeof value === 'string')
                .map((value) => value.toLowerCase())
        );
        const missing = openable.filter((request) => !given.has(request.requestId.toLowerCase()));
        const unreadMissing = unread && !given.has('unread-requests');
        if (missing.length === 0 && !unreadMissing) return;
        const named = missing
            .map((request) => `${request.requestId} on chain ${request.chainIds.join(', ')} until ${request.expiry}`)
            .join('; ');
        const reasons = [
            ...(missing.length > 0
                ? [
                      `This change would let recovery requests whose guardian approvals are still valid be opened: ${named}.`,
                  ]
                : []),
            ...(unreadMissing
                ? [
                      'Some of the account’s recent recovery requests could not be read, and this change adds a guardian or lowers a threshold, so one of them could be opened.',
                  ]
                : []),
        ];
        throw standardErrors.rpc.invalidParams({
            message: `${reasons.join(' ')} Wait until their approvals expire or change the guardians, or show this to the owner and pass what was shown as acknowledgeOpenableRequests: each request id${
                unreadMissing ? ", and 'unread-requests'" : ''
            }`,
            data: { openableRequests: openable, unreadRequests: unread },
        });
    }

    /** The configs the backend answered for `chainIds`, in that order. */
    private static configsOf(
        networks: RecoveryNetworksPlan,
        chainIds: readonly number[]
    ): ReachableRecoveryChainConfig[] {
        return chainIds.flatMap((chainId) => {
            const config = networks.networks.find((network) => network.chainId === chainId)?.config;
            return config?.status === 'OK' ? [config] : [];
        });
    }

    /**
     * Every request of the account whose guardian approvals may be valid, open
     * somewhere or closed everywhere, with the guardians that gave them and
     * where each was opened. A request whose approvers cannot be read is kept
     * with `approvedBy` null (see `recoveryOpenableRequests`).
     *
     * The approvers are read one ceremony per request, a few at a time, for at
     * most `MAX_RECOVERY_APPROVER_READS` requests: the open ones first, then
     * the closed ones, each newest first. `incomplete` is true when the rest
     * were not read, or the account's requests could not be read in full or
     * at all: requests with valid approvals may then be missing, and the
     * change asks for `'unread-requests'` rather than fail.
     */
    private async recoveryApprovalsInForce(
        chains: RecoveryChainConfig[]
    ): Promise<{ approvals: RecoveryApprovalsInForce[]; incomplete: boolean }> {
        const now = Date.now();
        let requests: Awaited<ReturnType<typeof readRecoveryRequests>>;
        try {
            requests = await readRecoveryRequests(this.address, chains, this._apiKey, now);
        } catch {
            return { approvals: [], incomplete: true };
        }
        const { pending, closedWithValidApprovals, pendingIncomplete, recentIncomplete } = requests;
        const valid = [...pending, ...closedWithValidApprovals].filter(
            (request) => recoveryApprovalsValid(request, now) !== false
        );
        const read = valid.slice(0, MAX_RECOVERY_APPROVER_READS);
        const approvedBy = await mapWithConcurrency(read, RECOVERY_APPROVER_READ_CONCURRENCY, (request) =>
            this.approversOf(request.requestId)
        );
        return {
            approvals: read.map((request, i) => ({
                requestId: request.requestId,
                expiry: request.expiry,
                approvedBy: approvedBy[i],
                openedOn: [
                    ...new Set([
                        ...request.chains.filter((chain) => chain.requestTxHash !== null).map((chain) => chain.chainId),
                        ...(request.onChain ?? []).filter((held) => held.pending === true).map((held) => held.chainId),
                    ]),
                ],
            })),
            incomplete: pendingIncomplete || recentIncomplete || valid.length > read.length,
        };
    }

    /** The guardians whose approval of a request is recorded; null when they cannot be read. */
    private async approversOf(requestId: Hex): Promise<RecoveryApprovalsInForce['approvedBy']> {
        try {
            const ceremony = await getCeremony(requestId, this._apiKey);
            assertCeremonyForRequest(ceremony, requestId);
            if (ceremony.account.toLowerCase() !== this.address.toLowerCase() || !Array.isArray(ceremony.guardians)) {
                return null;
            }
            return ceremony.guardians
                .filter((guardian) => guardian.approvedAt !== null)
                .map(({ provider, commitment }) => ({ provider, commitment }));
        } catch {
            return null;
        }
    }

    /**
     * Refuses, before anything is signed, a change planned from a config the
     * recovery manager on one of those networks does not hold: its guardians
     * and threshold are read on chain and compared with the backend's answer.
     * @throws {RecoveryConfigMismatchError} naming the first network that differs
     * @throws -32603 when a network's guardians cannot be read
     * @internal
     */
    private async assertManagersHold(configs: readonly ReachableRecoveryChainConfig[]): Promise<void> {
        const unique = configs.filter(
            (config, i) => configs.findIndex((other) => other.chainId === config.chainId) === i
        );
        await Promise.all(
            unique.map(async (config) => {
                const publicClient = createPublicClient({
                    chain: { id: config.chainId } as Parameters<typeof createPublicClient>[0]['chain'],
                    transport: jawHttp(Account.rpcUrl(config.chainId, this._apiKey)),
                });
                let held: Parameters<typeof isRecoveryConfigHeld>[1];
                try {
                    const [recoveries, threshold] = await Promise.all([
                        publicClient.readContract({
                            address: RECOVERY_MANAGER_ADDRESS,
                            abi: RECOVERY_MANAGER_ABI,
                            functionName: 'getRecoveries',
                            args: [this.address],
                        }),
                        publicClient.readContract({
                            address: RECOVERY_MANAGER_ADDRESS,
                            abi: RECOVERY_MANAGER_ABI,
                            functionName: 'recoveryThreshold',
                            args: [this.address],
                        }),
                    ]);
                    held = { recoveries, threshold };
                } catch (error) {
                    throw standardErrors.rpc.internal({
                        message: `Could not read the guardians on chain ${config.chainId}; try again`,
                        data: { cause: error instanceof Error ? error.message : String(error) },
                    });
                }
                if (!isRecoveryConfigHeld(config, held)) {
                    throw new RecoveryConfigMismatchError(this.address, config.chainId, 'chain');
                }
            })
        );
    }

    /**
     * Veto a recovery request on every network where it is pending or may
     * still land, and report every network of the request. One owner
     * signature, relayed, that stays submittable for a day less ten minutes
     * (`DEFAULT_RECOVERY_CANCEL_EXPIRY_SECONDS`).
     *
     * The ceremony is checked against `requestId` before anything is read on
     * chain or signed. A network takes the cancel when the backend says the
     * request is queued, waiting out its delay, or has a cancel that did not
     * land there, or when the manager there holds the request whatever the
     * backend says. Each other network is listed as skipped, with why:
     * `not-owner` (this key is not an owner there), `switched-off` (recovery is
     * off there, so the backend refuses a batch naming it; the request there
     * can still execute), `nothing-to-cancel`, or `unreachable` (a read needed
     * to decide failed; a failed read never counts as nothing to cancel).
     *
     * @param requestId - The ceremony's request id
     * @returns The batch, and what was done on each network of the request
     * @throws -32602 when the ceremony does not match `requestId` or is not for this account, the request is pending on no network, or no network where it is can take the cancel (the error's `data.networks` says why for each); nothing is signed
     * @throws {RecoveryBackendError} when the ceremony or the config cannot be read (nothing is signed), or the backend refuses or does not answer the signed cancel
     */
    async cancelRecovery(requestId: Hex): Promise<RecoveryCancelResult> {
        const [ceremony, { chains: configs }] = await Promise.all([
            getCeremony(requestId, this._apiKey),
            getRecoveryConfig(this.address, this._apiKey),
        ]);
        assertCeremonyForRequest(ceremony, requestId);
        if (ceremony.account.toLowerCase() !== this.address.toLowerCase()) {
            throw standardErrors.rpc.invalidParams({
                message: `Recovery request ${requestId} is not for this account`,
            });
        }

        const onChain = await readRecoveryRequestNetworks(ceremony, this._apiKey);
        const owned = await Account.readOwnershipSettled(
            this.address,
            this.recoveryOwnerBytes(),
            recoveryCancelOwnershipChainIds(ceremony, onChain, configs),
            this._apiKey
        );
        const networks = recoveryCancelNetworks(ceremony, onChain, configs, owned);

        const chainIds = networks
            .filter((network) => network.status === 'cancel-requested')
            .map((network) => network.chainId);
        if (chainIds.length === 0) {
            const reasons = networks.flatMap((network) =>
                network.status === 'skipped' && network.reason !== 'nothing-to-cancel'
                    ? [`chain ${network.chainId} ${network.reason}`]
                    : []
            );
            throw standardErrors.rpc.invalidParams({
                message:
                    reasons.length === 0
                        ? `Recovery request ${requestId} is not pending on any chain`
                        : `Recovery request ${requestId} cannot be cancelled on any network where it may be pending: ${reasons.join(', ')}`,
                data: { networks },
            });
        }

        return { ...(await this.relayRecoveryOps([cancelRequestOp(requestId)], chainIds)), networks };
    }

    /**
     * Where a recovery change would be relayed, and why each other network
     * would not take it: what the recovery screen shows before the owner signs.
     * A network one ordinary transaction would fix is marked
     * `enabledByTransaction`. A network whose owner read fails is
     * `unreachable`; the others are still read and planned. `baseChoice` and
     * `baseOptions` say how the base was picked and what else it could be.
     *
     * @param options.baseChainId - The network to plan from instead of the one most networks share
     * @throws -32602 when `baseChainId` names a network that cannot take a change or holds no guardians
     * @throws {RecoveryBackendError} when the config cannot be read
     * @throws {RecoveryConfigMismatchError} when a guardian's id in the config does not hash from its own fields
     */
    async getRecoveryNetworks(options?: { baseChainId?: number }): Promise<RecoveryNetworksPlan> {
        const { chains } = await getRecoveryConfig(this.address, this._apiKey);
        const readable = chains
            .filter((chain) => chain.status === 'OK' && chain.deployed && chain.enrolled)
            .map((chain) => chain.chainId);
        const [owned, clearable] = await Promise.all([
            Account.readOwnershipSettled(this.address, this.recoveryOwnerBytes(), readable, this._apiKey),
            this.recoveryStatusesATransactionClears(),
        ]);
        const plan = planRecoveryNetworks(chains, owned, this._chain.id, options?.baseChainId);
        return {
            ...plan,
            networks: plan.networks.map((network) =>
                clearable.has(network.status) ? { ...network, enabledByTransaction: true } : network
            ),
        };
    }

    /**
     * The account's recovery config on every supported chain, and its
     * requests in two groups: what the owner's warning needs. Two lists are
     * read (see `RecoveryRequests`): the requests the backend lists as open,
     * whatever their age, and the requests opened within
     * `RECOVERY_APPROVAL_LIFETIME_SECONDS` (30 days), whatever their status.
     * A request the backend lists as closed is read only while it is recent.
     *
     * `pending` holds the requests read that are open somewhere: a manager
     * holds them on a network whatever the backend says, the backend lists
     * them as open on a network whose manager does not answer that it holds
     * none there (or where the request is still to be sent), or a network
     * where one may could not be read (`uncheckedChainIds`). `closedWithValidApprovals` holds the recent
     * requests held nowhere whose guardian approvals have not expired, which
     * could still be opened where the same guardians are set up.
     * `pendingIncomplete` is true when the backend's list of open requests
     * was still paging after `MAX_CEREMONY_LIST_PAGES` pages: `pending` holds
     * the ones read, and there may be more. `recentIncomplete` is true when
     * the recent requests could not be read in full. Neither rejects.
     *
     * Each request also carries `onChain`: the manager's own answer on every
     * network of the request and of the account's recovery config, folded
     * into one call per network where it has Multicall3, else one call per
     * request. A network that could not be read says `pending: null`, as
     * does one where the backend says the request landed and the manager
     * holds none while the read is not shown to be from after it landed; one
     * where the request's new key is already an owner is marked `executed`
     * (see `RecoveryRequestOnChain`).
     *
     * @throws {RecoveryBackendError} when the config or a page of the open requests cannot be read
     * @throws {RecoveryConfigMismatchError} when a guardian's id in the config does not hash from its own fields
     */
    async getRecovery(): Promise<RecoveryState> {
        return await readRecoveryState(this.address, this._apiKey);
    }

    /**
     * Cancel a recovery request on the connected network only, from the
     * account itself: an ordinary transaction, paid like any other (by the
     * account's paymaster when it has one), that calls the recovery manager's
     * `cancelRecoveryRequest`. For a request the relayed cancel
     * (`cancelRecovery`) cannot reach: recovery is paused on this network, or
     * the request was never listed for it.
     *
     * The manager on this network is read first and must hold the request,
     * for this account. The method then waits for the transaction's result: a
     * transaction that reverted is a `RecoveryNetworkCancelError`. Once it
     * succeeded, the manager is read again at the block the transaction
     * landed in, and the result says whether it still holds the request.
     * `estimateGas` and `calculateGasCost` with
     * `buildCancelRecoveryRequestCall(requestId)` give the fee beforehand.
     *
     * @param requestId - The request id, the same on every network
     * @returns The network, the transaction, and whether the request is gone there
     * @throws -32602 when `requestId` is not 32 bytes of hex, or the manager on this network holds no request by this id for this account; nothing is sent
     * @throws -32603 when the request cannot be read on this network before sending; nothing is sent
     * @throws {RecoveryNetworkCancelError} (-32003) when the transaction reverted; the request is as it was
     * @throws what `sendTransaction` throws when the transaction cannot be sent, or was sent and no result came back; read the request again before trying again
     *
     * @example
     * ```typescript
     * const { gone } = await account.cancelRecoveryOnNetwork('0x…');
     * ```
     */
    async cancelRecoveryOnNetwork(requestId: Hex): Promise<RecoveryNetworkCancelResult> {
        if (typeof requestId !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(requestId)) {
            throw standardErrors.rpc.invalidParams({ message: 'A recovery request id is 32 bytes of hex' });
        }
        const chainId = this._chain.id;
        const publicClient = createPublicClient({
            chain: { id: chainId } as Parameters<typeof createPublicClient>[0]['chain'],
            transport: jawHttp(this._chain.rpcUrl),
        });
        const readHeld = (blockNumber?: bigint) =>
            publicClient.readContract({
                address: RECOVERY_MANAGER_ADDRESS,
                abi: RECOVERY_MANAGER_ABI,
                functionName: 'recoveryRequest',
                args: [requestId],
                ...(blockNumber === undefined ? {} : { blockNumber }),
            });
        let held: { account: Address };
        try {
            held = await readHeld();
        } catch (error) {
            throw standardErrors.rpc.internal({
                message: `Could not read recovery request ${requestId} on chain ${chainId}; try again`,
                data: { cause: error instanceof Error ? error.message : String(error) },
            });
        }
        if (held.account === zeroAddress) {
            throw standardErrors.rpc.invalidParams({
                message: `Recovery request ${requestId} is not pending on chain ${chainId}: the recovery manager there holds no request by this id`,
            });
        }
        if (held.account.toLowerCase() !== this.address.toLowerCase()) {
            throw standardErrors.rpc.invalidParams({
                message: `Recovery request ${requestId} on chain ${chainId} is not for this account`,
            });
        }

        const { transactionHash, success, blockNumber } = await this.sendCallsForResult([
            buildCancelRecoveryRequestCall(requestId),
        ]);
        if (!success) throw new RecoveryNetworkCancelError(requestId, chainId, transactionHash);
        let gone: boolean | null;
        try {
            // At the receipt's block: a node behind it fails the read rather than answer the state before.
            gone = (await readHeld(blockNumber)).account === zeroAddress;
        } catch {
            gone = null;
        }
        return { chainId, transactionHash, gone };
    }

    // ============================================
    // Owners
    // ============================================

    /**
     * The account's owners on the connected network, read from the chain:
     * every slot from 0 to `nextOwnerIndex`, leaving out the ones removed.
     * Each is marked as this Account's own signing key, the permissions
     * manager, the recovery manager, or another owner. After a recovery, the
     * lost passkey is one of the others until `removeOwner` removes it.
     *
     * @returns The owners in slot order
     * @throws -32603 when the owners cannot be read, as on a network where the account has no code
     *
     * @example
     * ```typescript
     * const others = (await account.listOwners()).filter((owner) => owner.kind === 'other');
     * ```
     */
    async listOwners(): Promise<AccountOwner[]> {
        const publicClient = createPublicClient({
            chain: { id: this._chain.id } as Parameters<typeof createPublicClient>[0]['chain'],
            transport: jawHttp(this._chain.rpcUrl),
        });
        let slots: Hex[];
        try {
            const next = await publicClient.readContract({
                address: this.address,
                abi: justanAccountAbi,
                functionName: 'nextOwnerIndex',
            });
            slots = await Promise.all(
                Array.from({ length: Number(next) }, (_, index) =>
                    publicClient.readContract({
                        address: this.address,
                        abi: justanAccountAbi,
                        functionName: 'ownerAtIndex',
                        args: [BigInt(index)],
                    })
                )
            );
        } catch (error) {
            throw standardErrors.rpc.internal({
                message: `Could not read the account's owners on chain ${this._chain.id}; try again`,
                data: { cause: error instanceof Error ? error.message : String(error) },
            });
        }

        return slots.flatMap((ownerBytes, index): AccountOwner[] =>
            ownerBytes === '0x' ? [] : [{ index, ownerBytes, kind: this.ownerKind(ownerBytes) }]
        );
    }

    /**
     * Remove an owner on the connected network, such as the passkey a
     * recovery replaced. An ordinary transaction from the account on this one
     * network, paid like any other (by the account's paymaster when it has
     * one): the account calls its own `removeOwnerAtIndex` with the owner's
     * slot. Other networks keep the owner until it is removed there too.
     *
     * The method waits for the operation's own result, not only the
     * transaction it landed in: an operation that failed inside it is an
     * `OwnerNotRemovedError`. Once it succeeded, the owner is read again at
     * the block it landed in, a few times about a second apart while the node
     * does not answer for that block yet, then at the latest block once the
     * node has reached it. The method resolves only when a read finds the
     * owner gone. The call is sent with more call gas than the bundler
     * estimates, since clearing the owner's storage is refunded only after the
     * call.
     *
     * @param ownerBytes - The owner to remove: a 20-byte address, a 32-byte padded address or a 64-byte passkey public key, as `listOwners` returns it
     * @returns The transaction hash, once the owner is gone on this network
     * @throws {OwnerNotListedError} (-32602) when the owner is not an owner on this network: removed already, or never added; nothing is sent
     * @throws -32602 when the owner is the key this Account signs with, the permissions manager, the recovery manager, or the last owner; nothing is sent
     * @throws -32603 when the owners cannot be read before sending; nothing is sent
     * @throws {OwnerRemovalUnconfirmedError} (-32603) when the operation succeeded but no read afterwards answered; read the owners again before sending another
     * @throws {OwnerNotRemovedError} (-32003) when the operation failed, or the owner is still there at the block it landed in or a later one
     * @throws what `sendTransaction` throws when the transaction cannot be sent, or was sent and no result came back; read the owners again before trying again
     *
     * @example
     * ```typescript
     * const [lost] = (await account.listOwners()).filter((owner) => owner.kind === 'other');
     * const hash = await account.removeOwner(lost.ownerBytes);
     * ```
     */
    async removeOwner(ownerBytes: Hex): Promise<Hash> {
        const target = (
            isHex(ownerBytes, { strict: true }) && size(ownerBytes) === 32 ? ownerBytes : toOwnerBytes(ownerBytes)
        ).toLowerCase();
        const refusals: Record<Exclude<AccountOwner['kind'], 'other'>, string> = {
            signer: 'the key this account signs with',
            'permissions-manager': 'the permissions manager',
            'recovery-manager': 'the recovery manager',
        };
        const kind = this.ownerKind(target as Hex);
        if (kind !== 'other') {
            throw standardErrors.rpc.invalidParams({ message: `Cannot remove ${refusals[kind]} as an owner` });
        }

        const owners = await this.listOwners();
        const owner = owners.find((candidate) => candidate.ownerBytes.toLowerCase() === target);
        if (!owner) throw new OwnerNotListedError(ownerBytes, this._chain.id);
        if (owners.length === 1) {
            throw standardErrors.rpc.invalidParams({ message: 'Cannot remove the last owner of this account' });
        }

        const chainId = this._chain.id;
        const { transactionHash, success, blockNumber } = await this.sendCallsForResult(
            [
                {
                    to: this.address,
                    data: encodeFunctionData({
                        abi: justanAccountAbi,
                        functionName: 'removeOwnerAtIndex',
                        args: [BigInt(owner.index), owner.ownerBytes],
                    }),
                },
            ],
            REMOVE_OWNER_CALL_GAS_HEADROOM
        );
        if (!success) throw new OwnerNotRemovedError(owner.ownerBytes, chainId, transactionHash);

        // Each read is made once: `ownerStillListed` is what reads again.
        const publicClient = createPublicClient({
            chain: { id: chainId } as Parameters<typeof createPublicClient>[0]['chain'],
            transport: jawHttp(this._chain.rpcUrl, { retryCount: 0 }),
        });
        // At a block the node names: a node behind it fails the read rather than answer the state before.
        const isOwnerAt = (block: bigint) =>
            publicClient.readContract({
                address: this.address,
                abi: justanAccountAbi,
                functionName: 'isOwnerBytes',
                args: [owner.ownerBytes],
                blockNumber: block,
            });
        if (await this.ownerStillListed(isOwnerAt, publicClient, blockNumber, owner.ownerBytes, transactionHash)) {
            throw new OwnerNotRemovedError(owner.ownerBytes, chainId, transactionHash);
        }
        return transactionHash;
    }

    /**
     * Whether the owner is still listed after its removal landed in
     * `landedIn`: read at that block, `REMOVAL_CONFIRM_READS` times at most
     * with `REMOVAL_CONFIRM_WAIT_MS` between them while the read fails, then at
     * the latest block when the node has reached `landedIn`.
     * @throws {OwnerRemovalUnconfirmedError} when no read answered
     * @internal
     */
    private async ownerStillListed(
        isOwnerAt: (block: bigint) => Promise<boolean>,
        publicClient: { getBlockNumber: (args?: { cacheTime?: number }) => Promise<bigint> },
        landedIn: bigint,
        ownerBytes: Hex,
        transactionHash: Hex
    ): Promise<boolean> {
        let failure: unknown;
        for (let read = 0; read < REMOVAL_CONFIRM_READS; read++) {
            if (read > 0) await new Promise((resolve) => setTimeout(resolve, REMOVAL_CONFIRM_WAIT_MS));
            try {
                return await isOwnerAt(landedIn);
            } catch (error) {
                failure = error;
            }
        }
        try {
            const latest = await publicClient.getBlockNumber({ cacheTime: 0 });
            if (latest >= landedIn) return await isOwnerAt(latest);
            failure = new Error(`The node is at block ${latest}, before block ${landedIn} the removal landed in`);
        } catch (error) {
            failure = error;
        }
        throw new OwnerRemovalUnconfirmedError(ownerBytes, this._chain.id, transactionHash, failure);
    }

    /** What an owner is to this Account, by its owner bytes. @internal */
    private ownerKind(ownerBytes: Hex): AccountOwner['kind'] {
        const bytes = ownerBytes.toLowerCase();
        if (bytes === this.recoveryOwnerBytes().toLowerCase()) return 'signer';
        if (bytes === toOwnerBytes(PERMISSIONS_MANAGER_ADDRESS).toLowerCase()) return 'permissions-manager';
        if (bytes === toOwnerBytes(RECOVERY_MANAGER_ADDRESS).toLowerCase()) return 'recovery-manager';
        return 'other';
    }

    /**
     * The admin door: sign the ops once, chain-free, and hand them to the
     * relayer. A batch above the backend's size limits is refused before the
     * signing prompt; the expiry is the one the backend allows for its kind.
     * @internal
     */
    private async relayRecoveryOps(ops: AdminOp[], chainIds: number[]): Promise<RecoverySetupResult> {
        assertRecoveryAdminBatchLimits(ops, chainIds);
        const account = this.address;
        const salt = randomSalt();
        const expiry = Math.floor(Date.now() / 1000) + recoveryAdminExpirySeconds(ops);
        const { ownerBytes, proof } = await this.signRecoveryDigest(
            hashTypedData(recoveryAdminTypedData({ account, ops, salt, expiry }))
        );
        const batch = await submitAdminBatch({ account, ops, salt, expiry, ownerBytes, proof, chainIds }, this._apiKey);
        return { door: 'relay', batchId: batch.id, chains: batch.chains };
    }

    /**
     * Whether `ownerBytes` is a current owner of `address` on each of
     * `chainIds`, read from the chains in parallel. A read that fails throws.
     * @internal
     */
    private static async readOwnership(
        address: Address,
        ownerBytes: Hex,
        chainIds: number[],
        apiKey?: string
    ): Promise<Map<number, boolean>> {
        const owned = await Promise.all(
            chainIds.map(async (chainId) => {
                const publicClient = createPublicClient({
                    chain: { id: chainId } as Parameters<typeof createPublicClient>[0]['chain'],
                    transport: jawHttp(Account.rpcUrl(chainId, apiKey)),
                });
                try {
                    return await publicClient.readContract({
                        address,
                        abi: justanAccountAbi,
                        functionName: 'isOwnerBytes',
                        args: [ownerBytes],
                    });
                } catch (error) {
                    throw standardErrors.rpc.internal({
                        message: `Could not read the account's owners on chain ${chainId}; try again`,
                        data: { cause: error instanceof Error ? error.message : String(error) },
                    });
                }
            })
        );
        return new Map(chainIds.map((chainId, i) => [chainId, owned[i]]));
    }

    /**
     * `readOwnership`, with a read that fails answering null for its network
     * instead of failing them all.
     * @internal
     */
    private static async readOwnershipSettled(
        address: Address,
        ownerBytes: Hex,
        chainIds: number[],
        apiKey?: string
    ): Promise<Map<number, boolean | null>> {
        const owned = await Promise.all(
            chainIds.map(async (chainId) => {
                try {
                    return (await Account.readOwnership(address, ownerBytes, [chainId], apiKey)).get(chainId) ?? null;
                } catch {
                    return null;
                }
            })
        );
        return new Map(chainIds.map((chainId, i) => [chainId, owned[i]]));
    }

    /**
     * The code at `address` on `chainId`, or undefined when it has none.
     * A read that fails throws: it says nothing about the code.
     * @internal
     */
    private static async readCode(address: Address, chainId: number, apiKey?: string): Promise<Hex | undefined> {
        const publicClient = createPublicClient({
            chain: { id: chainId } as Parameters<typeof createPublicClient>[0]['chain'],
            transport: jawHttp(Account.rpcUrl(chainId, apiKey)),
        });
        const code = await publicClient.getCode({ address });
        return code === undefined || code === '0x' ? undefined : code;
    }

    /**
     * Refuses, before anything is signed, an address guardian the change adds
     * that is a contract on one of `chainIds`, or that is this account itself.
     * The signature provider checks an address guardian's approval with plain
     * ecrecover, which a contract can never produce. This account is a smart
     * account even on a network where it has no code yet, so its own address
     * is refused without a read, unless it is an EIP-7702 account, whose
     * address is a key. An EIP-7702 delegated address keeps its key, so its
     * code is accepted.
     * @throws -32602 naming the guardian and the network
     * @throws -32603 when the code at a guardian's address cannot be read
     * @internal
     */
    private async assertAddressGuardiansAreKeys(changes: RecoveryChange[], chainIds: number[]): Promise<void> {
        const guardians = [
            ...new Set(
                changes.flatMap((change) =>
                    change.kind === 'add' && size(change.method.commitment) === 32
                        ? [getAddress(slice(change.method.commitment, 12))]
                        : []
                )
            ),
        ];
        if (this._ownerSetup?.kind !== 'eip7702' && guardians.includes(getAddress(this.address))) {
            throw standardErrors.rpc.invalidParams({
                message: `Guardian ${getAddress(this.address)} is this account, a smart account: it cannot be its own guardian by address, because an approval is checked with plain ecrecover`,
            });
        }
        const apiKey = this._apiKey;
        await Promise.all(
            guardians.flatMap((guardian) =>
                chainIds.map(async (chainId) => {
                    let code: Hex | undefined;
                    try {
                        code = await Account.readCode(guardian, chainId, apiKey);
                    } catch (error) {
                        throw standardErrors.rpc.internal({
                            message: `Could not check whether guardian ${guardian} is a contract on chain ${chainId}; try again`,
                            data: { cause: error instanceof Error ? error.message : String(error) },
                        });
                    }
                    if (code !== undefined && !code.toLowerCase().startsWith(EIP7702_CODE_PREFIX)) {
                        throw standardErrors.rpc.invalidParams({
                            message: `Guardian ${guardian} is a contract on chain ${chainId}: a smart account cannot be a guardian by address, because an approval is checked with plain ecrecover`,
                        });
                    }
                })
            )
        );
    }

    /**
     * The network statuses one ordinary transaction from this account clears.
     * A 7702 account's sends delegate it and add the recovery manager and its
     * own address; a local-key account's add the manager; a passkey account's
     * first send deploys it, with the manager only when its starting owners
     * hold it (recipe v2).
     * @internal
     */
    private async recoveryStatusesATransactionClears(): Promise<Set<RecoveryNetworkStatus>> {
        if (this._ownerSetup?.kind === 'eip7702') return new Set(['not-deployed', 'not-available', 'not-owner']);
        if (this._ownerSetup?.kind === 'localKey') return new Set(['not-deployed', 'not-available']);

        const { factoryData } = await this._smartAccount.getFactoryArgs();
        if (!factoryData) return new Set();
        const { functionName, args } = decodeFunctionData({ abi: factoryAbi, data: factoryData });
        if (functionName !== 'createAccount') return new Set();
        const manager = toOwnerBytes(RECOVERY_MANAGER_ADDRESS).toLowerCase();
        return args[0].some((owner) => owner.toLowerCase() === manager) ? new Set(['not-deployed']) : new Set();
    }

    /** The owner bytes the recovery manager knows this account's signing key by. @internal */
    private recoveryOwnerBytes(): Hex {
        return this._owner.type === 'webAuthn' ? this._owner.publicKey : toOwnerBytes(this._owner.address);
    }

    /**
     * The owner proof the recovery manager verifies: the account's own key over a
     * raw digest, in the bytes the account itself accepts for that key, without
     * the owner-index wrapper. A passkey yields the WebAuthn assertion with the
     * digest as challenge; a local key yields a 65-byte ECDSA signature.
     * @internal
     */
    private async signRecoveryDigest(hash: Hash): Promise<{ ownerBytes: Hex; proof: Hex }> {
        const proof = await signWithOwner({ hash, owner: this._owner });
        return { ownerBytes: this.recoveryOwnerBytes(), proof };
    }

    // ============================================
    // Private Instance Helpers
    // ============================================

    /**
     * Resolves which SmartAccount to use for an operation.
     * If overrideAddress is provided and differs from the default, creates a temporary
     * SmartAccount for the target address using the current signer.
     * @internal
     */
    private async resolveSmartAccount(overrideAddress?: Address): Promise<SmartAccount> {
        if (!overrideAddress || overrideAddress.toLowerCase() === this._smartAccount.address.toLowerCase()) {
            return this._smartAccount;
        }

        const bundlerClient = getBundlerClient(this._chain);

        if (this._passkeyAccount) {
            const webAuthnAccount = toWebAuthnAccount({
                credential: {
                    id: this._passkeyAccount.credentialId,
                    publicKey: this._passkeyAccount.publicKey,
                },
            });

            return await createSmartAccountForAddress(
                overrideAddress,
                webAuthnAccount,
                bundlerClient as JustanAccountImplementation['client']
            );
        }

        if (this._localAccount) {
            return await createSmartAccountForAddress(
                overrideAddress,
                this._localAccount,
                bundlerClient as JustanAccountImplementation['client']
            );
        }

        throw new Error('Address override requires a passkey or local account signer');
    }

    /**
     * Returns true if the given address is a valid override (different from the default account).
     * @internal
     */
    private isAddressOverride(address?: Address): boolean {
        return !!address && address.toLowerCase() !== this._smartAccount.address.toLowerCase();
    }

    // ============================================
    // Private Static Helpers
    // ============================================

    /** The JAW RPC endpoint for a chain. @internal */
    private static rpcUrl(chainId: number, apiKey?: string): string {
        return apiKey ? `${JAW_RPC_URL}?chainId=${chainId}&api-key=${apiKey}` : `${JAW_RPC_URL}?chainId=${chainId}`;
    }

    /**
     * Build chain configuration with RPC URL and register it in the global
     * chain store. Registration is required so background ops (e.g. receipt
     * polling in waitForReceiptInBackground) can resolve a bundler client by
     * chainId without needing the original Account instance.
     * @internal
     */
    private static buildChainConfig(
        chainId: number,
        apiKey?: string,
        paymasterUrl?: string,
        paymasterContext?: Record<string, unknown>
    ): Chain {
        const chain: Chain = {
            id: chainId,
            rpcUrl: Account.rpcUrl(chainId, apiKey),
            // The context has to ride on the chain alongside the url, the same
            // way `createInitialChains` carries a whole `PaymasterConfig`.
            // Keeping only the url is what stranded `AccountConfig.paymasterContext`:
            // the field was accepted, documented and then silently dropped, so an
            // ERC-20 paymaster was handed a userOp naming no token.
            ...(paymasterUrl && {
                paymaster: { url: paymasterUrl, ...(paymasterContext && { context: paymasterContext }) },
            }),
        };

        const existingChains = chainStore.get() ?? [];
        const stored = existingChains.find((c) => c.id === chain.id);

        // Last write wins. `chains` is persisted, and on keys.jaw.id that one origin is
        // shared by every dApp the user opens, so first-write-wins let an entry outlive
        // the session that wrote it and serve every later one. With the api key optional
        // that entry can carry a url with no key in it, which turns the old
        // mis-attribution into an outright refusal on the next keyed session.
        if (!stored) {
            chainStore.set([...existingChains, chain]);
        } else if (JSON.stringify(stored) !== JSON.stringify(chain)) {
            chainStore.set(existingChains.map((c) => (c.id === chain.id ? chain : c)));
            // Every field of the entry is baked into the clients, url and paymaster and
            // native currency alike, so any difference means the cached pair is wrong.
            // Compared whole rather than field by field so a new field cannot be
            // forgotten here; two entries that differ only in key order cost one rebuild.
            dropChainClients(chain.id);
        }

        return chain;
    }

    /**
     * Parse value from bigint or hex string to bigint (wei)
     * @internal
     */
    private static parseValue(value: bigint | string | undefined): bigint | undefined {
        if (value === undefined) {
            return undefined;
        }

        if (typeof value === 'bigint') {
            return value;
        }

        // Hex string for wei (e.g., "0x0de0b6b3a7640000")
        if (isHex(value)) {
            return BigInt(value);
        }

        throw new Error(`Invalid value format: ${value}. Use bigint or hex string (wei).`);
    }

    /**
     * Check if the paymaster URL is the JAW ERC-20 paymaster
     * @internal
     */
    private static isJawErc20Paymaster(paymasterUrl?: string): boolean {
        if (!paymasterUrl) return false;
        // Remove query params and compare base URL
        const baseUrl = paymasterUrl.split('?')[0];
        return baseUrl === JAW_PAYMASTER_URL;
    }

    /**
     * Resolve the paymaster a userOp will actually be sent to: an explicit
     * override first, then the chain config this Account was built with.
     *
     * Mirrors `getBundlerClient`'s own precedence, because the two must never
     * disagree. They did: the approval decision read only the override while the
     * userOp's paymaster was resolved from the chain, so a caller that configured
     * the ERC-20 paymaster through `AccountConfig` got a userOp sent to it with
     * no token in context and no approval behind it — which the paymaster cannot
     * settle, since it has no allowance to draw its fee from.
     *
     * The url decides for the pair, rather than each falling back on its own. A
     * caller passing only a url override, on an account configured with a
     * `paymasterContext`, would otherwise send that context to the other
     * paymaster; a context belongs to the paymaster it was written for. The same
     * pairing is applied in `getBundlerClient`, since leaving it here alone would
     * let a `context: undefined` passed downstream fall back to the chain again.
     *
     * `gas` is deliberately left on the returned context: it caps the approval.
     * `createPaymasterFunctions` strips it before anything goes on the wire.
     * @internal
     */
    private resolveEffectivePaymaster(
        paymasterUrlOverride?: string,
        paymasterContextOverride?: Record<string, unknown>
    ): { url?: string; context?: Record<string, unknown> } {
        const fromOverride = paymasterUrlOverride !== undefined;
        const url = fromOverride ? paymasterUrlOverride : this._chain.paymaster?.url;
        const context = fromOverride ? paymasterContextOverride : this._chain.paymaster?.context;
        return {
            url,
            // An empty context is the same as none; normalising here keeps the
            // downstream `context && …` spreads from emitting an empty object.
            context: context && Object.keys(context).length > 0 ? context : undefined,
        };
    }

    /**
     * The paymaster refusing to sign because the fee would not be payable once
     * the calls ran, as an Erc20EstimationError naming the context's token.
     * Any other error comes back as it was.
     */
    private static async typedFeeRefusal(error: unknown, paymasterContext?: Record<string, unknown>) {
        const { Erc20EstimationError, isFeeRefusal } = await import('./erc20Paymaster.js');
        if (!isFeeRefusal(error)) return error;
        return new Erc20EstimationError('userOp', error, paymasterContext?.token as Address | undefined);
    }

    /**
     * The bundler refusing the operation for the account's signature while the
     * network says the key this Account signs with is not an owner of
     * `account`, as a SignerNotOwnerError. The owner read is made once and
     * waits at most `SIGNER_OWNER_READ_TIMEOUT_MS`. Any other error, a read
     * that fails or does not answer in time, a read that finds the key an
     * owner, and an EIP-7702 account (whose key is the account itself) come
     * back as they were.
     */
    private async typedSignerRefusal(error: unknown, account: Address): Promise<unknown> {
        if (this._localAccount || !isSignatureRefusal(error)) return error;
        const publicClient = createPublicClient({
            chain: { id: this._chain.id } as Parameters<typeof createPublicClient>[0]['chain'],
            transport: jawHttp(this._chain.rpcUrl, { timeout: SIGNER_OWNER_READ_TIMEOUT_MS, retryCount: 0 }),
        });
        let owner: boolean;
        try {
            owner = await publicClient.readContract({
                address: account,
                abi: justanAccountAbi,
                functionName: 'isOwnerBytes',
                args: [this.recoveryOwnerBytes()],
            });
        } catch {
            return error;
        }
        if (owner !== false) return error;
        return new SignerNotOwnerError(
            { account, chainId: this._chain.id, passkey: this._owner.type === 'webAuthn' },
            error
        );
    }

    /**
     * Create ERC-20 approval call for the paymaster if using JAW ERC-20 paymaster,
     * only if the current allowance is insufficient.
     * @internal
     */
    private async createErc20ApprovalCall(
        paymasterUrl?: string,
        paymasterContext?: Record<string, unknown>,
        calls?: Array<{ to: Address; value?: bigint; data?: Hex }>,
        smartAccount?: SmartAccount,
        ownerSetup?: OwnerSetup,
        callGasHeadroom?: bigint
    ): Promise<{ to: Address; value?: bigint; data: Hex } | null> {
        const account = smartAccount ?? this._smartAccount;
        // Only add approval if using JAW ERC-20 paymaster
        if (!paymasterUrl || !Account.isJawErc20Paymaster(paymasterUrl)) {
            return null;
        }

        const tokenAddress = paymasterContext?.token as Address | undefined;
        const callerGas = paymasterContext?.gas as string | bigint | undefined;
        const batch = calls ?? [];
        if (!tokenAddress || batch.length === 0) {
            return null;
        }

        // Both the spender and the ceiling come from a quote and an estimate
        // made here, even when the context brings `gas`: the context is written
        // by the caller. Approving one address while another one charges leaves
        // the paymaster unable to settle.
        let spender: Address;
        let requiredAmount: bigint;
        try {
            const { fetchTokenQuotes, calculateTokenCostFromGas, withApprovalMargin } = await import(
                './erc20Paymaster.js'
            );
            const quotes = await fetchTokenQuotes(paymasterUrl, this._chain.id, [tokenAddress]);
            if (quotes.length === 0) {
                throw new Error('the paymaster returned no quote for it');
            }
            spender = quotes[0].paymasterAddress;

            const { getBundlerClient, prepareCallsForExecution } = await import('./smartAccount.js');

            // Approval amount does not change the gas an approve costs.
            const dummyApprovalCall = {
                to: tokenAddress,
                value: 0n,
                data: encodeFunctionData({
                    abi: erc20Abi,
                    functionName: 'approve',
                    args: [spender, maxUint256],
                }),
            };

            // Let the send's own preparation add what it would add: on an
            // account lacking an owner its setup adds (7702 or local key), the
            // owner-setup calls, whose gas the ceiling has to cover too.
            const { calls: callsWithApproval, authorization } = await prepareCallsForExecution(
                account,
                [dummyApprovalCall, ...batch],
                this._chain,
                ownerSetup
            );

            const bundlerClient = getBundlerClient(this._chain, paymasterUrl, { token: tokenAddress });
            const userOp = await bundlerClient.prepareUserOperation({
                account,
                calls: callsWithApproval,
                ...(authorization ? { authorization } : {}),
            });

            const gas = {
                preVerificationGas: userOp.preVerificationGas,
                verificationGasLimit: userOp.verificationGasLimit,
                // The send asks for the same headroom, so the approval covers the limit it sends.
                callGasLimit: userOp.callGasLimit + (callGasHeadroom ?? 0n),
                paymasterVerificationGasLimit:
                    'paymasterVerificationGasLimit' in userOp
                        ? (userOp as { paymasterVerificationGasLimit?: bigint }).paymasterVerificationGasLimit
                        : undefined,
                paymasterPostOpGasLimit:
                    'paymasterPostOpGasLimit' in userOp
                        ? (userOp as { paymasterPostOpGasLimit?: bigint }).paymasterPostOpGasLimit
                        : undefined,
                maxFeePerGas: userOp.maxFeePerGas,
                maxPriorityFeePerGas: userOp.maxPriorityFeePerGas,
            };
            const ceiling = calculateTokenCostFromGas(gas, quotes[0]);

            // A context `gas` is the ceiling the caller quoted. The approve is
            // capped at it and at this estimate; with no `gas`, only the
            // estimate caps it. The approval margin is added after this cap.
            const shown = callerGas === undefined ? ceiling : BigInt(callerGas);
            requiredAmount = withApprovalMargin(shown < ceiling ? shown : ceiling);
        } catch (error) {
            // Only the JAW ERC-20 paymaster reaches here, and it cannot settle
            // without an allowance, so there is no send worth attempting.
            throw new Error(
                `Could not size the ERC-20 paymaster approval for token ${tokenAddress} on chain ${this._chain.id}: ` +
                    `${error instanceof Error ? error.message : String(error)}. ` +
                    'Retry, or send without the ERC-20 paymaster.',
                { cause: error }
            );
        }

        // Check current allowance
        const publicClient = createPublicClient({
            chain: { id: this._chain.id } as Parameters<typeof createPublicClient>[0]['chain'],
            transport: jawHttp(this._chain.rpcUrl),
        });

        const currentAllowance = await publicClient.readContract({
            address: tokenAddress as Address,
            abi: erc20Abi,
            functionName: 'allowance',
            args: [account.address, spender],
        });

        // If current allowance is sufficient, no approval needed
        if (currentAllowance >= requiredAmount) {
            return null;
        }
        // Encode ERC-20 approve call for the required amount
        const approveData = encodeFunctionData({
            abi: erc20Abi,
            functionName: 'approve',
            args: [spender, requiredAmount],
        });

        return {
            to: tokenAddress as Address,
            value: 0n,
            data: approveData,
        };
    }
}

// Re-export for convenience
export { type BundledTransactionResult } from './smartAccount.js';
