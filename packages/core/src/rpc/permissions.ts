import {
    encodeFunctionData,
    type Address,
    type Hex,
    getAddress,
    hashTypedData,
    parseEventLogs,
    parseAbiItem,
    toFunctionSelector,
    toFunctionSignature,
    type AbiFunction,
    type TransactionReceipt,
    withRetry,
    withTimeout,
    zeroAddress as ZERO_ADDRESS,
} from 'viem';
import { getTransactionReceipt, readContract } from 'viem/actions';
import { isAxiosError } from 'axios';
import { PERMISSIONS_MANAGER_ADDRESS, JAW_RPC_URL, JAW_PROXY_URL } from '../constants.js';
import { ACCOUNT_RECIPE_V3, isV2Account, type JawSmartAccount } from '../account/contracts.js';
import { jawAccountAbi } from '../account/abi/jawAccount.js';
import { permissionModuleAbi } from '../account/abi/permissionModule.js';
import {
    isModuleInstalled,
    MODULE_TYPE_EXECUTOR,
    permissionInstalls,
    REVOKE_ALL,
    type ModuleCall,
} from '../account/modules.js';
import { getBundlerClient, sendForReceipt, sendTransaction, type OperationReceipt } from '../account/smartAccount.js';
import {
    buildGrantCall,
    buildRevokeCall,
    checkAccountGrant,
    findGrantId,
    findGrantNonce,
    hashGrant,
    operationReceipt,
    permissionIdV2,
    staleInstallOfError,
    staleInstallOfReceipt,
    type StaleInstall,
    toAccountGrant,
    wasRevoked,
    type Grant,
} from './grants.js';
import { SmartAccount } from 'viem/account-abstraction';
import { Chain } from '../store/index.js';
import { standardErrors } from '../errors/errors.js';
import { restCall } from '../api/index.js';
import { buildHandleJawRpcUrl, fetchRPCRequest } from '../utils/index.js';
import { withoutApiKey } from '../utils/redact.js';
import type { RequestArguments } from '../provider/index.js';
import {
    describeValue,
    isRecord,
    optionalChainId,
    optionalHexAddress,
    requireHexBytes32,
    requireParamsObject,
} from './paramUtils.js';
import { optionalCallRule } from '../callRules/grant.js';

/**
 * ERC-7528 native token address convention
 * @see https://eips.ethereum.org/EIPS/eip-7528
 */
export const NATIVE_TOKEN: Address = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

/**
 * Wildcard constants for call permissions (from JustaPermissionManager contract)
 * @see JustaPermissionManager.sol for detailed usage
 */
export const ANY_TARGET: Address = '0x3232323232323232323232323232323232323232';
export const ANY_FN_SEL: Hex = '0x32323232';
export const EMPTY_CALLDATA_FN_SEL: Hex = '0xe0e0e0e0';

/**
 * Period type for spend limits - matches the SpendPeriod enum in the contract
 */
export type SpendPeriod = 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year' | 'forever';

/**
 * Compute function selector from function signature
 * @param signature - Function signature (e.g., "transfer(address,uint256)")
 * @returns 4-byte function selector (e.g., "0xa9059cbb")
 *
 * @example
 * ```typescript
 * const selector = computeFunctionSelector("transfer(address,uint256)");
 * // Returns: "0xa9059cbb"
 * ```
 */
export function computeFunctionSelector(signature: string): Hex {
    return toFunctionSelector(signature);
}

/**
 * Call permission for executing specific functions
 */
export type CallPermission = {
    /** Target contract address */
    target: Address;
    /** Function selector (4 bytes) */
    selector: Hex;
    /** Contract that must approve each matching call (`canExecute`), or the zero address for none */
    checker: Address;
};

/**
 * Spend limit with recurring periods
 */
export type SpendLimit = {
    /** Token address (ERC-7528 native token or ERC-20 contract) */
    token: Address;
    /** Maximum allowed value to spend within each period */
    allowance: bigint;
    /** Period unit (minute, hour, day, week, month, year, forever) */
    unit: SpendPeriod;
    /** Multiplier for the period unit (1-65535, uint16) */
    multiplier: number;
};

/**
 * Permission struct matching the Solidity contract
 */
export type Permission = {
    /** Smart account this permission is valid for */
    account: Address;
    /** Entity that can use this permission */
    spender: Address;
    /** Timestamp this permission is valid starting at (inclusive, unix seconds) */
    start: number;
    /** Timestamp this permission is valid until (exclusive, unix seconds) */
    end: number;
    /** Arbitrary data to differentiate unique permissions with otherwise identical fields */
    salt: bigint;
    /** Array of call permissions */
    calls: CallPermission[];
    /** Array of spend limits */
    spends: SpendLimit[];
};

/**
 * Spend permission detail for API request/response
 */
export type SpendPermissionDetail = {
    /** Token address */
    token: Address;
    /** Spending allowance in wei (decimal or hex string) */
    allowance: string;
    /** Period unit of the spend limit */
    unit: SpendPeriod;
    /** Multiplier for the period (1-255), defaults to 1 */
    multiplier?: number;
};

/**
 * Call permission detail for API request/response
 */
export type CallPermissionDetail = {
    /** Target contract address */
    target: Address;
    /** Function selector (4 bytes, hex format) - computed from functionSignature if not provided. If both are sent, they must name the same function. */
    selector?: Hex;
    /** Human-readable function signature (e.g., "transfer(address,uint256)") */
    functionSignature?: string;
    /**
     * Contract the permission manager asks to approve each matching call, via
     * `canExecute`. Part of the permission hash. Defaults to the zero address,
     * which means no checker. Always present on a grant response. With a `rule`, it may be left out:
     * it is worked out from the rule, and if sent it must be that address.
     */
    checker?: Address;
    /**
     * A CallRules rule (see `encodeRule`) the call must pass. The grant makes its checker with
     * `CallRules.create(rule)` in the same batch, ahead of the approval, so the user still signs
     * once, and the permission names `predictRuleChecker(rule)` as its checker. Refused before any
     * popup when CallRules would refuse it. Not part of the permission or the response.
     */
    rule?: Hex;
};

/**
 * Permissions detail structure
 */
export type PermissionsDetail = {
    /** Optional array of call permissions */
    calls?: CallPermissionDetail[];
    /** Optional array of spend permissions */
    spends?: SpendPermissionDetail[];
};

/**
 * EIP-5792 Paymaster Service capability
 * Allows dApps to specify a paymaster URL for sponsored transactions
 * @see https://eips.ethereum.org/EIPS/eip-5792
 * @see https://www.eip5792.xyz/capabilities/paymasterService
 */
export type PaymasterServiceCapability = {
    /** URL of the paymaster service (ERC-7677 compliant) */
    url: string;
    /** Context of the paymaster service */
    context?: Record<string, unknown>;
    /** Optional flag indicating if paymaster is optional (transaction can proceed without it) */
    optional?: boolean;
};

/**
 * Permissions capability for wallet_sendCalls
 */
export type PermissionsCapability = {
    /** ID of the permission to use for execution */
    id: `0x${string}`;
};

/**
 * Request capabilities for wallet methods
 * Used in wallet_sendCalls, wallet_grantPermissions, wallet_revokePermissions
 */
export type RequestCapabilities = {
    /** Paymaster service for sponsored transactions */
    paymasterService?: PaymasterServiceCapability;
    /** Permissions capability for wallet_sendCalls */
    permissions?: PermissionsCapability;
    /**
     * On `wallet_grantPermissions`, send a small amount of the permission's own
     * spend token to the spender in the same transaction, so its first userOp
     * can pay its own fee. The wallet decides the amount and shows it on the
     * grant screen before the user confirms; the request only asks.
     */
    prefundSpender?: boolean;
    /** Additional capabilities can be added here */
    [key: string]: unknown;
};

/**
 * Request parameters for wallet_grantPermissions
 */
export type WalletGrantPermissionsRequest = {
    method: 'wallet_grantPermissions';
    params: [
        {
            /** Timestamp this permission is valid until (exclusive, unix seconds) */
            expiry: number;
            /** Spender address */
            spender: Address;
            /** Permissions details */
            permissions: PermissionsDetail;
            /** Override account address — grant permission on a different account this passkey owns */
            address?: Address;
            /** Target chain ID. Defaults to the connected chain. */
            chainId?: string;
            /**
             * What the permission is for, in the app's own words, so the user and an agent can
             * tell later why it exists. Plain text on one line, at most 200 characters once
             * trimmed. Not signed and not part of the permission hash: it is stored next to it.
             */
            note?: string;
            /** Optional capabilities including paymaster service */
            capabilities?: RequestCapabilities;
        },
    ];
};

/**
 * Request to store a permission in the relay
 */
export type StorePermissionApiRequest = {
    /** Permission ID (hash from the contract) */
    permissionId: string;
    /** Account address */
    account: string;
    /** Spender address */
    spender: string;
    /** Start timestamp (unix seconds as number) */
    start: number;
    /** End timestamp (unix seconds as number) */
    end: number;
    /** Salt for uniqueness (hex format) */
    salt: Hex;
    /** Array of call permissions */
    calls: Array<{
        target: string;
        selector: string;
        checker?: string;
    }>;
    /** Array of spend limits */
    spends: Array<{
        token: string;
        allowance: string;
        unit: SpendPeriod;
        multiplier: number;
    }>;
    /** Chain ID (hex format) */
    chainId: string;
    /** What the app that asked for the permission said it is for. Left out when there is none. */
    note?: string;
};

/**
 * Response from the JAW RPC relay when storing a permission
 */
export type StorePermissionApiResponse = StorePermissionApiRequest;

/**
 * Response from wallet_getPermissions
 * Returns an array of stored permissions
 */
export type WalletGetPermissionsResponse = StorePermissionApiResponse[];

/**
 * Response from wallet_grantPermissions (returned to dApp)
 * Contains the full Permission struct matching the JustaPermissionManager contract,
 * plus additional metadata (permissionId, chainId).
 * Uses JSON-serializable types (strings instead of bigint).
 */
export type WalletGrantPermissionsResponse = {
    /** Smart account this permission is valid for */
    account: Address;
    /** Entity that can use this permission */
    spender: Address;
    /** Timestamp (in seconds) that specifies when this permission becomes valid */
    start: number;
    /** Timestamp (in seconds) that specifies the time by which this permission expires */
    end: number;
    /** Salt used for permission uniqueness (as hex string) */
    salt: Hex;
    /** Array of call permissions */
    calls: CallPermissionDetail[];
    /** Array of spend permissions */
    spends: SpendPermissionDetail[];
    /** Permission identifier - the permission hash from the contract */
    permissionId: Hex;
    /** Chain ID in hex format */
    chainId: Hex;
    /** The note as the relay stored it. Left out when there is none, or the relay did not keep it. */
    note?: string;
};

/**
 * Response when revoking a permission
 */
export type RevokePermissionApiResponse = {
    /** Indicates if the permission was revoked successfully */
    success: boolean;
    /** True when the relay does not see the on-chain revoke yet; it removes the permission once it does */
    pending?: boolean;
};

/**
 * Request parameters for wallet_revokePermissions
 */
export type WalletRevokePermissionsRequest = {
    method: 'wallet_revokePermissions';
    params: [
        {
            /** Address of the account to revoke a permission on */
            address?: Address;
            /** ID of the permission to revoke (permission hash from contract) */
            id: Hex;
            /** Optional capabilities including paymaster service */
            capabilities?: RequestCapabilities;
        },
    ];
};

const REVOKE_METHOD = 'wallet_revokePermissions';

/** A wallet_revokePermissions request after validation: the id is guaranteed present. */
export interface NormalizedRevokePermissionsParams {
    /** The permission hash to revoke. */
    id: `0x${string}`;
    /** Account to revoke on; the signer's own when the dapp leaves it out. */
    address?: Address;
    capabilities?: RequestCapabilities;
}

const GRANT_METHOD = 'wallet_grantPermissions';

/** Selectors the manager reads as any function or as an empty call, not as the one function named. */
const WILDCARD_SELECTORS: ReadonlySet<string> = new Set([ANY_FN_SEL, EMPTY_CALLDATA_FN_SEL]);

/** Whether anything but whitespace follows the parenthesis that closes a signature's parameters. */
function hasTextAfterParameters(signature: string): boolean {
    let depth = 0;
    for (let i = 0; i < signature.length; i++) {
        if (signature[i] === '(') depth++;
        else if (signature[i] === ')' && --depth === 0) return signature.slice(i + 1).trim() !== '';
    }
    return false;
}

/**
 * The function a signature shows, as its name and parameter types with no parameter names, so a
 * character the screen does not show (a zero-width space, a look-alike letter, a tab) or a type
 * written short (uint for uint256) does not count. Undefined when it does not parse as one function.
 */
function canonicalSignature(signature: string): string | undefined {
    try {
        const item = parseAbiItem(`function ${signature.trim().replace(/^function\s+/, '')}`) as AbiFunction;
        return item.type === 'function' ? toFunctionSignature(item) : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The token functions worth faking, by selector. A dapp can search names offline (about 2^32
 * hashes) for an innocent-looking one that hashes to one of these, and the grant screen shows the
 * name as sent, so a signature that hashes to one of them must be that function.
 */
export const TOKEN_FUNCTIONS: ReadonlyMap<Hex, string> = new Map(
    [
        'setApprovalForAll(address,bool)',
        'approve(address,uint256)',
        'transfer(address,uint256)',
        'transferFrom(address,address,uint256)',
        'safeTransferFrom(address,address,uint256)',
        'safeTransferFrom(address,address,uint256,bytes)',
        'safeTransferFrom(address,address,uint256,uint256,bytes)',
        'safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)',
        'increaseAllowance(address,uint256)',
        'increaseApproval(address,uint256)',
        'approveAndCall(address,uint256)',
        'approveAndCall(address,uint256,bytes)',
        // Permit2
        'approve(address,address,uint160,uint48)',
        'transferFrom(address,address,uint160,address)',
    ].map((signature) => [toFunctionSelector(signature), signature])
);

/**
 * The selector a call permission grants, from its selector, its functionSignature or both.
 *
 * The grant screen names a call by its functionSignature while the permission grants the
 * selector, so anything the screen could misname is refused with -32602: a signature that is not
 * a string or does not parse, one with text after its parameters (the hash stops there, the screen
 * does not), one that hashes differently from the function it shows, one that disagrees with the
 * selector, one that hashes to a wildcard selector, which the screen would show as a single
 * function, and one that hashes to a well-known token function under another name.
 */
function resolveCallSelector(call: unknown, index: number): Hex {
    const field = `permissions.calls[${index}]`;
    const { selector, functionSignature } = (isRecord(call) ? call : {}) as {
        selector?: unknown;
        functionSignature?: unknown;
    };
    const hasSelector = selector !== undefined && selector !== null && selector !== '';
    const hasSignature = functionSignature !== undefined && functionSignature !== null && functionSignature !== '';

    if (hasSelector && (typeof selector !== 'string' || !/^0x[0-9a-fA-F]{8}$/.test(selector))) {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: ${field}.selector must be 4 bytes of 0x-prefixed hex, got ${describeValue(selector)}`
        );
    }
    if (!hasSignature) {
        if (!hasSelector) {
            throw standardErrors.rpc.invalidParams(
                `${GRANT_METHOD}: ${field} must have a selector or a functionSignature`
            );
        }
        return selector as Hex;
    }
    if (typeof functionSignature !== 'string') {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: ${field}.functionSignature must be a string, got ${describeValue(functionSignature)}`
        );
    }
    if (hasTextAfterParameters(functionSignature)) {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: ${field}.functionSignature must end at its closing parenthesis, got ${describeValue(functionSignature)}`
        );
    }

    let computed: Hex;
    try {
        computed = computeFunctionSelector(functionSignature);
    } catch {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: ${field}.functionSignature must be a function signature such as transfer(address,uint256), got ${describeValue(functionSignature)}`
        );
    }
    const canonical = canonicalSignature(functionSignature);
    if (!canonical || toFunctionSelector(canonical) !== computed) {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: ${field}.functionSignature ${describeValue(functionSignature)} hashes to ${computed}, not to the function it shows; write it as it is hashed, such as transfer(address,uint256)`
        );
    }
    if (WILDCARD_SELECTORS.has(computed)) {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: ${field}.functionSignature ${describeValue(functionSignature)} hashes to ${computed}, which the permission manager reads as more than one function`
        );
    }
    const token = TOKEN_FUNCTIONS.get(computed);
    if (token && canonical !== token) {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: ${field}.functionSignature ${describeValue(functionSignature)} hashes to ${computed}, the selector of ${token}; name that function as ${token}`
        );
    }
    if (hasSelector && computed !== (selector as string).toLowerCase()) {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: ${field}.selector must be the selector of functionSignature ${describeValue(functionSignature)}, got ${describeValue(selector)}`
        );
    }
    return hasSelector ? (selector as Hex) : computed;
}

/** The longest note a permission can carry, in UTF-16 code units, once trimmed. */
const PERMISSION_NOTE_MAX_LENGTH = 200;

/**
 * Characters a note may not hold. Each hides, reorders or breaks text on a screen, or carries data a
 * person cannot see while an agent reading the note still gets it. A note is refused rather than
 * stripped, so what is stored is what the app sent. The relay applies the same rule, and the two
 * change together. Built on a Unicode property rather than a list, so a new ignorable character is
 * covered without naming it. The `u` flag reads a surrogate pair as one character, which leaves
 * `[\uD800-\uDFFF]` matching only half of one. No lookbehind, which older Safari cannot parse.
 */
const NOTE_HIDDEN_CHARACTERS = new RegExp(
    [
        // Controls (newlines and tabs included) and the line and paragraph separators: one line only.
        '\\p{Cc}|[\\u2028\\u2029]',
        // Every default ignorable code point (zero-width and bidi marks, fillers, variation and tag
        // characters, the byte order mark, ...) except the text and emoji selectors, which are how
        // an emoji like a red heart is written.
        '(?![\\uFE0E\\uFE0F])\\p{Default_Ignorable_Code_Point}',
        // Those two selectors twice in a row carry data; once is the emoji.
        '[\\uFE0E\\uFE0F]{2,}',
        // Blank or invisible on screen, but not default ignorable: the blank Braille pattern and the
        // interlinear annotation marks.
        '[\\u2800\\uFFF9-\\uFFFB]',
        // Half of a character, as `.slice(0, 200)` leaves when it cuts an emoji. The relay cannot store
        // it, and the grant has landed on chain by then.
        '[\\uD800-\\uDFFF]',
    ].join('|'),
    'u'
);

/** Ordinary spaces (U+0020) around a note dropped, in one pass: a regex retries a long run. */
function trimSpaces(value: string): string {
    let start = 0;
    let end = value.length;
    while (start < end && value.charCodeAt(start) === 0x20) start++;
    while (end > start && value.charCodeAt(end - 1) === 0x20) end--;
    return value.slice(start, end);
}

/**
 * The note a grant carries, as hosts show it and the relay stores it: ordinary spaces around it
 * dropped, and undefined when nothing is left or none was sent. Only U+0020 is trimmed, since
 * `trim()` would also drop a byte order mark, which the rule refuses.
 *
 * Throws -32602 for a note that is not a string, is longer than 200 characters once trimmed, or
 * holds a character in NOTE_HIDDEN_CHARACTERS.
 */
export function normalizePermissionNote(note: unknown): string | undefined {
    if (note === undefined || note === null) return undefined;
    if (typeof note !== 'string') {
        throw standardErrors.rpc.invalidParams(`${GRANT_METHOD}: note must be a string, got ${describeValue(note)}`);
    }
    const trimmed = trimSpaces(note);
    if (trimmed === '') return undefined;
    if (trimmed.length > PERMISSION_NOTE_MAX_LENGTH) {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: note must be at most ${PERMISSION_NOTE_MAX_LENGTH} characters, got ${trimmed.length}`
        );
    }
    if (NOTE_HIDDEN_CHARACTERS.test(trimmed)) {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: note must be one line of text with no control, zero-width or bidi characters`
        );
    }
    return trimmed;
}

/**
 * Refuses a grant whose call checker is not a 20-byte address, whose rule CallRules would refuse or
 * would make a different checker from the one named, or whose call the grant screen could misname
 * (see resolveCallSelector), before any popup or dialog opens. A checker is part of
 * the permission the user signs, and a malformed one used to reach the grant screen, which drew
 * it, estimated a fee without it and failed only on Confirm.
 */
export function checkGrantPermissionsParams(params: unknown): void {
    const request = (params as Array<{ note?: unknown; permissions?: { calls?: unknown } }> | undefined)?.[0];
    normalizePermissionNote(request?.note);
    const calls = request?.permissions?.calls;
    if (!Array.isArray(calls)) return;
    calls.forEach((call, index) => {
        optionalHexAddress(
            (call as { checker?: unknown } | null)?.checker,
            GRANT_METHOD,
            `permissions.calls[${index}].checker`
        );
        const ruled = optionalCallRule(call, index);
        assertRuleForSelector(ruled?.rule, resolveCallSelector(call, index), index);
    });
}

/**
 * Refuses, with -32602, a rule for a different function than its call. CallRules' checker passes
 * only calls to the rule's own function (its first 4 bytes), so such a permission could never be
 * used: it is a mistake in the request, better reported to the app than drawn on the grant screen.
 * An entry for any function is left alone: there a rule is how the entry is narrowed to one.
 */
function assertRuleForSelector(rule: Hex | undefined, selector: Hex, index: number): void {
    if (!rule || selector.toLowerCase() === ANY_FN_SEL) return;
    const ruleSelector = rule.slice(0, 10).toLowerCase();
    if (ruleSelector !== selector.toLowerCase()) {
        throw standardErrors.rpc.invalidParams(
            `${GRANT_METHOD}: permissions.calls[${index}].rule is for the function ${ruleSelector}, but the call is for ${selector.toLowerCase()}, so no call could pass it`
        );
    }
}

/** A grant request after `normalizeGrantPermissionsParams`: each call with a rule names its checker. */
export type NormalizedGrantPermissionsParams = WalletGrantPermissionsRequest['params'][0];

/**
 * `checkGrantPermissionsParams`, then the grant request with the checker of every call that has a
 * rule written in, so the request that leaves the SDK already names what the batch will make. A
 * wallet that does not know `rule` then signs the rule's checker, and its grant reverts instead
 * of passing as an unchecked call; and the grant screen shows the checker it signs. Undefined
 * when no call has a rule, so every other grant is forwarded exactly as the dapp sent it.
 *
 * Its `chainId` is hex, as wallet_sendCalls' is. The signer checks the rule's chain from this
 * request and forwards the same one, and the popup reads a `chainId` only as a string: a number
 * would pass the check on Base Sepolia and open the screen on the connected chain.
 */
export function normalizeGrantPermissionsParams(params: unknown): NormalizedGrantPermissionsParams | undefined {
    checkGrantPermissionsParams(params);
    const request = (params as NormalizedGrantPermissionsParams[] | undefined)?.[0];
    const calls = request?.permissions?.calls;
    if (!request || !Array.isArray(calls) || !calls.some((call) => isRecord(call) && call.rule != null)) {
        return undefined;
    }
    const chainId = optionalChainId(request.chainId, GRANT_METHOD);
    return {
        ...request,
        ...(chainId !== undefined && { chainId }),
        permissions: {
            ...request.permissions,
            calls: calls.map((call, index) => {
                const ruled = optionalCallRule(call, index);
                return ruled && call.checker == null ? { ...call, checker: ruled.checker } : call;
            }),
        },
    };
}

/**
 * Validates wallet_revokePermissions params.
 *
 * The revocation is built entirely from the stored permission, so without a
 * usable id there is nothing to sign. Both signers used to guard this with
 * `if (permissionId)`, which skipped the check for the one input that most
 * needs it — an empty id then reached the UI, which rendered an empty
 * permission and offered to sign it. Refusing here means the dapp gets
 * `-32602` before any popup or dialog opens.
 */
export function normalizeRevokePermissionsParams(params: unknown): NormalizedRevokePermissionsParams {
    const envelope = requireParamsObject(params, REVOKE_METHOD);
    return {
        id: requireHexBytes32(envelope.id, REVOKE_METHOD, 'id'),
        address: optionalHexAddress(envelope.address, REVOKE_METHOD, 'address'),
        capabilities: envelope.capabilities as RequestCapabilities | undefined,
    };
}

/**
 * Grant permissions by approving on-chain, then storing in relay
 *
 * This function:
 * 1. Converts API permissions to Permission struct
 * 2. Approves the permission on-chain (which returns the hash)
 * 3. Finds the PermissionApproved event of this permission in the receipt of the send, or in the node's
 * 4. Stores the permission in the relay, trying again when the failure can pass
 * 5. Returns the response to the dApp with the hash as permission ID
 *
 * @param smartAccount - Smart account to execute the approve transaction
 * @param expiry - Timestamp when the permission expires
 * @param spender - Address that will be granted the permissions
 * @param permissions - Permissions detail (calls and spends)
 * @param chain - Chain configuration
 * @param apiKey - API key for relay authentication
 * @param paymasterUrlOverride - Optional paymaster URL that overrides chain.paymasterUrl
 * @param prependCalls - Calls to execute ahead of the approval, in the same
 * transaction. The caller decides what belongs there and in what order; this
 * function only puts the approval last. A single call is still accepted, which
 * is the shape this parameter had when it only ever carried the ERC-20 approval.
 * @param options.note - What the app says the permission is for. Checked before anything is sent,
 * stored next to the permission in the relay and returned, but never signed.
 */
export async function grantPermissions(
    smartAccount: SmartAccount,
    expiry: number,
    spender: Address,
    permissions: PermissionsDetail,
    chain: Chain,
    apiKey: string | undefined,
    paymasterUrlOverride?: string,
    paymasterContextOverride?: Record<string, unknown>,
    prependCalls?: { to: Address; value?: bigint; data?: Hex } | Array<{ to: Address; value?: bigint; data?: Hex }>,
    options: { note?: string } = {}
): Promise<WalletGrantPermissionsResponse> {
    // Checked again here, so keys.jaw.id refuses a note from an SDK without the signer's check.
    const storedNote = normalizePermissionNote(options.note);

    // The relay cannot keep a v2 permission yet (ENGR-1918), and one it does not keep can be neither used nor revoked.
    if (isV2Account(smartAccount)) {
        throw standardErrors.provider.unsupportedMethod('This account cannot grant permissions yet.');
    }

    // Derive address and chainId from smart account and chain
    const account = smartAccount.address;
    const chainId = `0x${chain.id.toString(16)}` as Hex;

    const permission = apiPermissionsToPermission(account, spender, expiry, permissions);

    const approveCallData = encodeApprovePermission(permission);
    // Computed before anything is sent, so a permission that cannot be hashed is never granted.
    const permissionId = hashPermission(permission, chain.id);

    const permissionCall = { to: PERMISSIONS_MANAGER_ADDRESS as Address, data: approveCallData };
    const prepend = prependCalls ? (Array.isArray(prependCalls) ? prependCalls : [prependCalls]) : [];
    const calls: Array<{ to: Address; value?: bigint; data?: Hex }> = [...prepend, permissionCall];

    const receipt = await sendForReceipt(
        smartAccount,
        calls,
        chain,
        paymasterUrlOverride,
        paymasterContextOverride,
        apiKey
    );

    await confirmApproval(receipt, permissionId, chain);

    // The note comes back as the relay kept it: a proxy from before notes drops the field, and the
    // dapp must not be told of a note wallet_getPermissions will never return.
    const stored = await savePermission(receipt.transactionHash, permissionId, apiKey, () =>
        storePermissionInRelay(permissionId, permission, chainId, apiKey, storedNote)
    );
    const keptNote = typeof stored?.note === 'string' && stored.note !== '' ? stored.note : undefined;

    // Convert internal Permission to JSON-serializable response format
    const responseCalls: CallPermissionDetail[] = permission.calls.map((call) => ({
        target: call.target,
        selector: call.selector,
        checker: call.checker,
    }));

    const responseSpends: SpendPermissionDetail[] = permission.spends.map((spend) => ({
        token: spend.token,
        allowance: `0x${spend.allowance.toString(16)}`,
        unit: spend.unit,
        multiplier: spend.multiplier,
    }));

    return {
        account,
        spender,
        start: permission.start,
        end: permission.end,
        salt: `0x${permission.salt.toString(16)}` as Hex,
        calls: responseCalls,
        spends: responseSpends,
        permissionId,
        chainId: chainId as Hex,
        ...(keptNote ? { note: keptNote } : {}),
    };
}

/**
 * Revoke a permission by its ID (permission hash)
 *
 * This function:
 * 1. Fetches the permission data from the relay
 * 2. Reconstructs the Permission struct
 * 3. Executes the revoke transaction on-chain
 * 4. Deletes the permission from the relay
 *
 * @param smartAccount - Smart account to execute the revoke transaction
 * @param permissionId - The permission hash/ID to revoke
 * @param chain - Chain configuration
 * @param apiKey - API key for relay authentication
 * @param paymasterUrlOverride - Optional paymaster URL that overrides chain.paymasterUrl
 * @param paymasterContextOverride - Optional paymaster context (e.g., token address for ERC-20 payment)
 * @param erc20ApprovalCall - Optional ERC-20 approval call to prepend for paymaster
 * @returns Response from the relay indicating success
 */
export async function revokePermission(
    smartAccount: SmartAccount,
    permissionId: Hex,
    chain: Chain,
    apiKey: string | undefined,
    paymasterUrlOverride?: string,
    paymasterContextOverride?: Record<string, unknown>,
    erc20ApprovalCall?: { to: Address; value?: bigint; data: Hex }
): Promise<RevokePermissionApiResponse> {
    // As in grantPermissions: there is no relay record of a v2 permission yet.
    if (isV2Account(smartAccount)) {
        throw standardErrors.provider.unsupportedMethod('This account cannot revoke permissions yet.');
    }

    const relayPermission = await getPermissionFromRelay(permissionId, apiKey);

    const permission = relayPermissionToPermission(relayPermission);

    const revokeCallData = encodeRevokePermission(permission);

    // Build calls array - prepend ERC-20 approval if provided
    const revokeCall = { to: PERMISSIONS_MANAGER_ADDRESS as Address, data: revokeCallData };
    const calls: Array<{ to: Address; value?: bigint; data?: Hex }> = erc20ApprovalCall
        ? [erc20ApprovalCall, revokeCall]
        : [revokeCall];

    await sendTransaction(smartAccount, calls, chain, paymasterUrlOverride, paymasterContextOverride, apiKey);

    return await deletePermissionFromRelay(permissionId, apiKey);
}

/** The details of a permission do not hash to its id, so nothing may be built from them. */
export class PermissionMismatchError extends Error {
    constructor(permissionId: Hex) {
        super(
            `The details of permission ${permissionId} do not match its id, ` +
                'so it cannot be used or revoked. Nothing was sent.'
        );
        this.name = 'PermissionMismatchError';
    }
}

/**
 * Get a permission from the relay by its id.
 *
 * The contract knows a permission only by the hash of its struct, so the details are checked
 * against the id here, before anything is shown or built from them.
 *
 * @throws {PermissionMismatchError} When the details do not hash to the id.
 */
export async function getPermissionFromRelay(
    permissionHash: Hex,
    apiKey?: string
): Promise<StorePermissionApiResponse> {
    const permissionsBaseUrl = JAW_PROXY_URL;

    const stored = await restCall(
        'GET_PERMISSION',
        'GET',
        {},
        apiKey ? { 'x-api-key': apiKey } : {},
        { hash: permissionHash },
        undefined,
        permissionsBaseUrl
    );

    if (!matchesId(stored, permissionHash)) throw new PermissionMismatchError(permissionHash);
    return stored;
}

/**
 * One call as the relay stored it. A call stored without a checker has none, which the contract
 * reads as zero, and a checker comes back checksummed, as on the grant response, so reading a
 * permission back and rebuilding its hash agree with what was granted.
 */
export function relayCallToCallPermission(call: StorePermissionApiResponse['calls'][number]): CallPermission {
    return {
        target: call.target as Address,
        selector: call.selector as Hex,
        checker: call.checker ? getAddress(call.checker) : ZERO_ADDRESS,
    };
}

/**
 * Convert relay permission data to Permission struct
 */
export function relayPermissionToPermission(relayPermission: StorePermissionApiResponse): Permission {
    const calls: CallPermission[] = relayPermission.calls.map(relayCallToCallPermission);

    const spends: SpendLimit[] = relayPermission.spends.map((spend) => ({
        token: spend.token as Address,
        allowance: BigInt(spend.allowance),
        unit: spend.unit,
        multiplier: spend.multiplier,
    }));

    return {
        account: relayPermission.account as Address,
        spender: relayPermission.spender as Address,
        start: relayPermission.start,
        end: relayPermission.end,
        salt: BigInt(relayPermission.salt),
        calls,
        spends,
    };
}

/**
 * Handle wallet_getPermissions request
 *
 * This function:
 * 1. Validates that an address is provided in params (or injects one if connectedAddress is provided)
 * 2. Calls the relay API to fetch permissions for that address
 *
 * @param request - The wallet_getPermissions request
 * @param apiKey - API key for relay authentication, if the caller has one
 * @param connectedAddress - Optional connected account address to inject if no address in params
 * @returns Permissions for the specified address
 */
export async function handleGetPermissionsRequest(
    request: RequestArguments,
    apiKey: string | undefined,
    connectedAddress?: Address
): Promise<unknown> {
    const params = request.params as Array<{ address?: Address; chainId?: string }> | undefined;

    // Determine which address to use
    let modifiedRequest = request;
    if (!params || params.length === 0 || !params[0]?.address) {
        if (connectedAddress) {
            // Inject the connected account's address
            modifiedRequest = {
                ...request,
                params: [
                    {
                        address: connectedAddress,
                        // Keep a caller-provided chain filter when injecting the address.
                        ...(params?.[0]?.chainId ? { chainId: params[0].chainId } : {}),
                    },
                ],
            };
        } else {
            // No address provided and no connected address - throw error
            throw standardErrors.rpc.invalidParams({
                message: 'wallet_getPermissions requires an address parameter',
            });
        }
    }

    const rpcUrl = buildHandleJawRpcUrl(JAW_RPC_URL, apiKey);
    return await fetchRPCRequest(modifiedRequest, rpcUrl);
}

/**
 * Convert API permissions detail to Permission struct
 */
function apiPermissionsToPermission(
    account: Address,
    spender: Address,
    expiry: number,
    permissions: PermissionsDetail
): Permission {
    const start = Math.floor(Date.now() / 1000);

    // Generate a random salt for uniqueness
    const salt = BigInt('0x' + Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join(''));

    const calls: CallPermission[] = (permissions.calls || []).map((call, index) => {
        // Resolved again here, so keys.jaw.id refuses a request from an SDK without the signer's check.
        const selector = resolveCallSelector(call, index);

        // The checker is part of the permission hash, so a malformed one would
        // grant a permission no caller can rebuild.
        const named = optionalHexAddress(call.checker, GRANT_METHOD, `permissions.calls[${index}].checker`);
        // Checked here too, so keys.jaw.id refuses a rule from an SDK without the signer's check. A
        // call with a rule and no checker names the rule's checker, which the batch makes.
        const ruled = optionalCallRule(call, index);
        assertRuleForSelector(ruled?.rule, selector, index);
        const checker = named ?? ruled?.checker;

        return {
            target: call.target,
            selector,
            // Checksummed here, so a mixed-case checker with a bad checksum, which the guard above
            // accepts like any other address a dapp sends, cannot fail inside the encoder.
            checker: checker ? getAddress(checker) : ZERO_ADDRESS,
        };
    });

    // Convert spend permissions
    const spends: SpendLimit[] = (permissions.spends || []).map((spend) => {
        // Use native token address if token is empty or undefined
        const token = spend.token && spend.token.trim() !== '' ? (spend.token as Address) : NATIVE_TOKEN;

        return {
            token,
            allowance: BigInt(spend.allowance),
            unit: spend.unit,
            multiplier: spend.multiplier ?? 1,
        };
    });

    return {
        account,
        spender,
        start,
        end: expiry,
        salt,
        calls,
        spends,
    };
}

/**
 * Store permission in the relay using typed REST API call
 */
async function storePermissionInRelay(
    permissionHash: Hex,
    permission: Permission,
    chainId: string,
    apiKey?: string,
    note?: string
): Promise<StorePermissionApiResponse> {
    const requestData: StorePermissionApiRequest = {
        permissionId: permissionHash,
        account: permission.account,
        spender: permission.spender,
        start: permission.start,
        end: permission.end,
        salt: `0x${permission.salt.toString(16)}` as Hex,
        calls: permission.calls.map((call) => ({
            target: call.target,
            selector: call.selector,
            checker: call.checker,
        })),
        spends: permission.spends.map((spend) => ({
            token: spend.token,
            allowance: `0x${spend.allowance.toString(16)}`,
            unit: spend.unit,
            multiplier: spend.multiplier,
        })),
        chainId,
        ...(note ? { note } : {}),
    };

    const permissionsBaseUrl = JAW_PROXY_URL;

    return await restCall(
        'STORE_PERMISSION',
        'POST',
        requestData,
        apiKey ? { 'x-api-key': apiKey } : {},
        undefined,
        undefined,
        permissionsBaseUrl
    );
}

/** Once the transaction is sent, each request of a grant gets 3 attempts of 5 seconds at most. */
const RETRY = { delay: 1_000, retryCount: 2 };
const TIMEOUT_MS = 5_000;
const TIMED_OUT = new Error('No answer in time');
const NO_RECORD = new Error('The relay answered without the permission');

const inTime = <T>(call: () => Promise<T>) => withTimeout(call, { errorInstance: TIMED_OUT, timeout: TIMEOUT_MS });

/** A network error, a timeout, an answer without the record, a 429 or a 5xx. */
function canPass(error: unknown): boolean {
    if (error === TIMED_OUT || error === NO_RECORD) return true;
    const { status, response } = error as { status?: number; response?: { status: number } };
    const code = status ?? response?.status;
    return code === undefined ? isAxiosError(error) : code === 429 || code >= 500;
}

/**
 * Save a permission whose transaction was already sent, a fixed number of times at most.
 *
 * The relay keeps one record per id and refuses a repeat. So after a failure the record is read by
 * its id: when it is there, a save did go through.
 */
async function savePermission(
    txHash: Hex,
    permissionId: Hex,
    apiKey: string | undefined,
    store: () => Promise<StorePermissionApiResponse>
): Promise<StorePermissionApiResponse> {
    const saveOnce = async () => {
        try {
            const saved = await inTime(store);
            if (saved?.permissionId === permissionId) return saved;
            throw NO_RECORD;
        } catch (error) {
            try {
                const saved = await inTime(() => getPermissionFromRelay(permissionId, apiKey));
                if (saved?.permissionId === permissionId) return saved;
            } catch (readError) {
                console.warn(`Permission ${permissionId} could not be read back:`, withoutApiKey(readError));
            }
            throw error;
        }
    };

    try {
        return await withRetry(saveOnce, { ...RETRY, shouldRetry: ({ error }) => canPass(error) });
    } catch (error) {
        console.warn(`Saving permission ${permissionId} failed:`, withoutApiKey(error));
        throw standardErrors.rpc.internal(
            `Transaction ${txHash} was sent, but permission ${permissionId} could not be saved. ` +
                'The permission may be active, so check the transaction before granting again.'
        );
    }
}

/**
 * Delete permission from the relay using typed REST API call with path params
 */
async function deletePermissionFromRelay(permissionHash: Hex, apiKey?: string): Promise<RevokePermissionApiResponse> {
    const permissionsBaseUrl = JAW_PROXY_URL;

    return await restCall(
        'DELETE_PERMISSION',
        'DELETE',
        {},
        apiKey ? { 'x-api-key': apiKey } : {},
        { hash: permissionHash },
        undefined,
        permissionsBaseUrl
    );
}

/**
 * Whether a transaction receipt has the approval of one permission.
 *
 * A receipt can hold approvals of other accounts and of other permissions of this one. The id is
 * a hash over the account and the whole struct, so comparing it is enough to tell them apart.
 */
function hasApproval(receipt: TransactionReceipt, permissionId: Hex): boolean {
    const approvals = parseEventLogs({
        abi: SPEND_PERMISSIONS_MANAGER_ABI,
        eventName: 'PermissionApproved',
        // viem types the logs and topics as always there, but passes on what a bundler leaves out.
        logs: (receipt.logs ?? []).filter((log) => log.topics),
    });
    return approvals.some(
        (log) =>
            log.address.toLowerCase() === PERMISSIONS_MANAGER_ADDRESS.toLowerCase() &&
            log.args.permissionHash.toLowerCase() === permissionId
    );
}

/** Find the approval in the receipt of the send or, when it is not there, in the one the node has. */
async function confirmApproval(sent: TransactionReceipt, permissionId: Hex, chain: Chain): Promise<void> {
    if (hasApproval(sent, permissionId)) return;

    const hash = sent.transactionHash;
    const readReceipt = () => getTransactionReceipt(getBundlerClient(chain), { hash });
    try {
        const read = await withRetry(() => inTime(readReceipt), RETRY);
        if (hasApproval(read, permissionId)) return;
    } catch (error) {
        console.warn(`The receipt of ${hash} could not be read:`, withoutApiKey(error));
    }

    throw standardErrors.rpc.internal(
        `Transaction ${hash} was sent, but its receipt has no approval of permission ${permissionId}. ` +
            'The permission may be active, so check the transaction before granting again.'
    );
}

/** What a v2 account needs to grant `permission`, checked against the contracts' rules. */
async function prepareModuleGrant(account: JawSmartAccount, permission: Permission) {
    const { client, address } = account;
    const module = ACCOUNT_RECIPE_V3.permissionModule;
    const grant = toAccountGrant(permission);
    checkAccountGrant(grant, address, module, permission.start);
    const [installs, nonce] = await Promise.all([
        permissionInstalls(client, address, module),
        readContract(client, {
            address: module,
            abi: permissionModuleAbi,
            functionName: 'grantNonceOf',
            args: [address],
        }),
    ]);
    return { module, grant, nonce, installs, call: buildGrantCall({ account: address, module, grant }) };
}

/**
 * The installs to send a refused grant with, or undefined when the owner has to be asked again. The
 * owner approved the refused ones, so a retry never has more: that would turn permissions back on
 * right after the owner turned them off. So there is no retry when the module is `gone`, and after
 * `installed` only one with no installs. Reads again while the answer is another, or an error,
 * because the node can be a few blocks behind the refusal.
 */
async function installsAfter(why: StaleInstall, refused: ModuleCall[], account: JawSmartAccount, module: Address) {
    if (why === 'gone') return undefined;
    const read = async () => {
        try {
            return await permissionInstalls(account.client, account.address, module);
        } catch (error) {
            console.warn(`The modules of ${account.address} could not be read:`, withoutApiKey(error));
            return undefined;
        }
    };
    let installs = await read();
    for (let i = 0; i < RETRY.retryCount && installs?.length !== 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, RETRY.delay));
        installs = await read();
    }
    const isSame = installs?.map(({ data }) => data).join() === refused.map(({ data }) => data).join();
    return installs?.length === 0 || (why === 'deployed' && isSame) ? installs : undefined;
}

/**
 * Reads again on an error, and on the answer that would mean something went wrong, because a node
 * that is behind can give that too. It can give the other one as well, so mixed answers throw.
 */
async function readAtBlock(read: () => Promise<boolean>, expected: boolean): Promise<boolean> {
    const answer = await withRetry(() => inTime(read), RETRY);
    for (let i = 0; i < RETRY.retryCount && answer !== expected; i++) {
        await new Promise((resolve) => setTimeout(resolve, RETRY.delay));
        const again = await inTime(read).catch(() => answer); // An answer beats a read that failed.
        if (again !== answer) throw new Error('The nodes do not agree');
    }
    return answer;
}

/** Asked at the block of the grant, because the executor can go again after it. */
async function lacksExecutor(account: JawSmartAccount, module: Address, blockNumber?: bigint | null): Promise<boolean> {
    if (typeof blockNumber !== 'bigint') return false; // The bundler left it out, and the latest block can be too old.
    const read = () => isModuleInstalled(account.client, account.address, MODULE_TYPE_EXECUTOR, module, blockNumber);
    try {
        return !(await readAtBlock(read, true));
    } catch (error) {
        console.warn(`The permission module of ${account.address} could not be checked:`, withoutApiKey(error));
        return false;
    }
}

/** A permission granted on a v2 account. */
export type ModuleGrant = {
    permissionId: Hex;
    account: Address;
    module: Address;
    grantId: Hex;
    grantNonce: bigint;
    grant: Grant;
    transactionHash: Hex;
    /** Whether it also ended every other permission of the account (`permissionInstalls`). Their records are out of date then. */
    endedOthers: boolean;
};

/**
 * Grants on a v2 account and reads the id from the receipt. The operation also installs the
 * permission module when the account does not have it: approving a grant approves that, also when
 * the owner had uninstalled it, and no screen mentions it. On chain only: `grantPermissions` uses it
 * once the relay can keep the record (ENGR-1918).
 */
export async function grantOnModule(
    account: JawSmartAccount,
    expiry: number,
    spender: Address,
    permissions: PermissionsDetail,
    chain: Chain,
    options: {
        apiKey?: string;
        paymasterUrl?: string;
        paymasterContext?: Record<string, unknown>;
        prepend?: Array<{ to: Address; value?: bigint; data?: Hex }>;
    } = {}
): Promise<ModuleGrant> {
    const permission = apiPermissionsToPermission(account.address, spender, expiry, permissions);
    const { module, grant, nonce, installs, call } = await prepareModuleGrant(account, permission);
    const grantHash = hashGrant(grant);
    const wanted = { account: account.address, module, grantHash };

    /** A `StaleInstall` when another operation changed the account first. Ours is undone as a whole, so sending it again is safe. */
    const send = async (first: typeof installs) => {
        let receipt: OperationReceipt;
        try {
            receipt = await sendForReceipt(
                account,
                [...(options.prepend ?? []), ...first, call],
                chain,
                options.paymasterUrl,
                options.paymasterContext,
                options.apiKey
            );
        } catch (error) {
            const stale = staleInstallOfError(error);
            if (stale) return stale;
            throw error;
        }
        const stale = (read: TransactionReceipt) => staleInstallOfReceipt(read, account.address);
        const found = await findInReceipt(receipt, chain, (read) => {
            const grantId = findGrantId(read, wanted);
            return grantId ? { grantId } : stale(read);
        });
        return typeof found === 'string' ? found : { receipt, grantId: found?.grantId, first };
    };

    let sent = await send(installs);
    if (typeof sent === 'string') {
        const again = await installsAfter(sent, installs, account, module);
        if (again) sent = await send(again);
    }
    if (typeof sent === 'string') {
        throw standardErrors.rpc.internal(
            'The permission was not granted, because another operation was changing the account at the same time. Try again.'
        );
    }

    const { receipt, grantId, first } = sent;
    const { transactionHash } = receipt;
    const endedOthers = first.some(({ data }) => data === REVOKE_ALL);
    const grantNonce = grantId && findGrantNonce(grantId, grantHash, nonce);
    // A failed operation is undone as a whole, also when it would have ended other permissions.
    if (!grantId && receipt.success === false) {
        throw standardErrors.rpc.internal(
            `Transaction ${transactionHash} is on chain, but the operation failed, so nothing was granted.`
        );
    }
    if (grantNonce === undefined || !grantId) {
        throw standardErrors.rpc.internal(
            `Transaction ${transactionHash} was sent, but its receipt has no grant of this permission. ` +
                'The permission may be active, so check the transaction before granting again.' +
                (endedOthers ? ' If it worked, it also ended the other permissions of the account.' : '')
        );
    }

    const permissionId = permissionIdV2({ chainId: chain.id, module, account: account.address, grantId });
    // The account takes a grant without the executor, and the spender could then never use it.
    if (await lacksExecutor(account, module, receipt.blockNumber)) {
        throw standardErrors.rpc.internal(
            `Transaction ${transactionHash} granted permission ${permissionId} (grant ${grantId}), but permissions were ` +
                'turned off on the account at the same time, so it cannot be used. Grant it again.' +
                (endedOthers ? ' It also ended the other permissions of the account.' : '')
        );
    }

    return { permissionId, account: account.address, module, grantId, grantNonce, grant, transactionHash, endedOthers };
}

/** After an operation in `blockNumber`, or undefined when that cannot be told. A node can be behind, so without the block no answer counts. */
async function isGrantActive(
    account: JawSmartAccount,
    { module, grantId }: { module: Address; grantId: Hex },
    blockNumber?: bigint | null
): Promise<boolean | undefined> {
    if (!blockNumber) return undefined;
    const read = () =>
        readContract(account.client, {
            address: account.address,
            abi: jawAccountAbi,
            functionName: 'isGrantActive',
            args: [module, grantId],
            blockNumber,
        });
    try {
        return await readAtBlock(read, false);
    } catch (error) {
        console.warn(`Grant ${grantId} of ${account.address} could not be read:`, withoutApiKey(error));
        return undefined;
    }
}

/**
 * Revokes on a v2 account, and throws when the account did not. On chain only, like
 * `grantOnModule`: the caller keeps its record of the permission when this throws.
 */
export async function revokeOnModule(
    account: JawSmartAccount,
    permission: { module: Address; grantId: Hex },
    chain: Chain,
    options: {
        apiKey?: string;
        paymasterUrl?: string;
        paymasterContext?: Record<string, unknown>;
        prepend?: Array<{ to: Address; value?: bigint; data?: Hex }>;
    } = {}
): Promise<{ transactionHash: Hex }> {
    const wanted = { ...permission, account: account.address };
    const receipt = await sendForReceipt(
        account,
        [...(options.prepend ?? []), buildRevokeCall(wanted)],
        chain,
        options.paymasterUrl,
        options.paymasterContext,
        options.apiKey
    );
    const { transactionHash } = receipt;
    if (await findInReceipt(receipt, chain, (read) => wasRevoked(read, wanted) || undefined))
        return { transactionHash };

    // The logs can be missing or unreadable. The account itself knows.
    const active = await isGrantActive(account, wanted, receipt.blockNumber);
    if (active === false) return { transactionHash };
    if (receipt.success === false) {
        throw standardErrors.rpc.internal(
            `Transaction ${transactionHash} is on chain, but the operation failed, so it did not revoke the permission. Try again.`
        );
    }
    if (active) {
        throw standardErrors.rpc.internal(
            `Transaction ${transactionHash} did not revoke the permission. It is still active, so try again.`
        );
    }
    throw standardErrors.rpc.internal(
        `Transaction ${transactionHash} was sent, but whether it revoked the permission could not be read. ` +
            'Check the transaction before revoking again.'
    );
}

/** As `confirmApproval`, in the logs of this operation only: looks in the receipt of the send first, then in the node's. */
async function findInReceipt<T>(
    sent: OperationReceipt,
    chain: Chain,
    find: (receipt: TransactionReceipt) => T | undefined
): Promise<T | undefined> {
    const { userOpHash } = sent;
    const found = find(operationReceipt(sent, userOpHash));
    if (found !== undefined) return found;

    const hash = sent.transactionHash;
    const readReceipt = () => getTransactionReceipt(getBundlerClient(chain), { hash });
    try {
        return find(operationReceipt(await withRetry(() => inTime(readReceipt), RETRY), userOpHash));
    } catch (error) {
        console.warn(`The receipt of ${hash} could not be read:`, withoutApiKey(error));
        return undefined;
    }
}

/**
 * Convert a Permission to the format expected by the contract ABI
 */
export function permissionToContractFormat(permission: Permission) {
    return {
        ...permission,
        spends: permission.spends.map((spend) => {
            // Convert 'year' to 'month' with multiplier * 12 (contract has no Year unit)
            const unit = spend.unit === 'year' ? ('month' as const) : spend.unit;
            const multiplier = spend.unit === 'year' ? spend.multiplier * 12 : spend.multiplier;
            return {
                token: spend.token,
                allowance: spend.allowance,
                unit: periodToEnum(unit),
                multiplier,
            };
        }),
    };
}

const PERMISSION_TYPES = {
    CallPermission: [
        { name: 'target', type: 'address' },
        { name: 'selector', type: 'bytes4' },
        { name: 'checker', type: 'address' },
    ],
    SpendLimit: [
        { name: 'token', type: 'address' },
        { name: 'allowance', type: 'uint160' },
        { name: 'unit', type: 'uint8' },
        { name: 'multiplier', type: 'uint16' },
    ],
    Permission: [
        { name: 'account', type: 'address' },
        { name: 'spender', type: 'address' },
        { name: 'start', type: 'uint48' },
        { name: 'end', type: 'uint48' },
        { name: 'salt', type: 'uint256' },
        { name: 'calls', type: 'CallPermission[]' },
        { name: 'spends', type: 'SpendLimit[]' },
    ],
} as const;

/** The id the contract gives a permission on a chain: its `getHash`. */
function hashPermission(permission: Permission, chainId: number): Hex {
    return hashTypedData({
        domain: {
            name: 'JustaPermissionManager',
            version: '1',
            chainId,
            verifyingContract: PERMISSIONS_MANAGER_ADDRESS as Address,
        },
        types: PERMISSION_TYPES,
        primaryType: 'Permission',
        message: permissionToContractFormat(permission),
    });
}

/** Details the contract's types cannot hold have no hash, so they match no id. */
function matchesId(details: StorePermissionApiResponse, id: Hex): boolean {
    try {
        return hashPermission(relayPermissionToPermission(details), Number(details.chainId)) === id.toLowerCase();
    } catch {
        return false;
    }
}

/**
 * Encode the approve function call for JustaPermissionManager
 */
function encodeApprovePermission(permission: Permission): Hex {
    const permissionForEncoding = permissionToContractFormat(permission);

    return encodeFunctionData({
        abi: SPEND_PERMISSIONS_MANAGER_ABI,
        functionName: 'approve',
        args: [permissionForEncoding],
    });
}

/**
 * Encode the revoke function call for JustaPermissionManager
 */
function encodeRevokePermission(permission: Permission): Hex {
    const permissionForEncoding = permissionToContractFormat(permission);

    return encodeFunctionData({
        abi: SPEND_PERMISSIONS_MANAGER_ABI,
        functionName: 'revoke',
        args: [permissionForEncoding],
    });
}

/**
 * Build a transaction call for granting permissions (for gas estimation)
 *
 * This function creates a transaction call that can be used for gas estimation
 * before actually granting the permission. It uses placeholder values for
 * fields that are generated at grant time (salt, start time).
 *
 * @param account - The smart account address
 * @param spender - The spender address to grant permissions to
 * @param expiry - Timestamp when the permission expires
 * @param permissions - Permissions detail (calls and spends)
 * @returns Transaction call object with to and data fields
 */
export function buildGrantPermissionCall(
    account: Address,
    spender: Address,
    expiry: number,
    permissions: PermissionsDetail
): { to: Address; data: Hex } {
    // Create a permission with placeholder salt (gas cost is the same regardless of salt value)
    const permission = apiPermissionsToPermission(account, spender, expiry, permissions);
    const approveCallData = encodeApprovePermission(permission);

    return {
        to: PERMISSIONS_MANAGER_ADDRESS as Address,
        data: approveCallData,
    };
}

/** The calls of a grant on either version, for sizing its fee. On v2 they include the installs the grant needs. */
export async function buildGrantPermissionCalls(
    smartAccount: SmartAccount,
    spender: Address,
    expiry: number,
    permissions: PermissionsDetail
): Promise<Array<{ to: Address; data: Hex }>> {
    if (!isV2Account(smartAccount)) {
        return [buildGrantPermissionCall(smartAccount.address, spender, expiry, permissions)];
    }
    const permission = apiPermissionsToPermission(smartAccount.address, spender, expiry, permissions);
    const { installs, call } = await prepareModuleGrant(smartAccount, permission);
    return [...installs, call];
}

/**
 * Build a transaction call for revoking permissions (for gas estimation)
 *
 * This function creates a transaction call that can be used for gas estimation
 * before actually revoking the permission.
 *
 * @param relayPermission - The permission data from the relay
 * @returns Transaction call object with to and data fields
 */
export function buildRevokePermissionCall(relayPermission: StorePermissionApiResponse): { to: Address; data: Hex } {
    const permission = relayPermissionToPermission(relayPermission);
    const revokeCallData = encodeRevokePermission(permission);

    return {
        to: PERMISSIONS_MANAGER_ADDRESS as Address,
        data: revokeCallData,
    };
}

/**
 * Encode the executeBatch function call for JustaPermissionManager
 * This is used when executing calls using a permission
 *
 * @param permission - The permission to use for execution
 * @param calls - The calls to execute
 * @returns Encoded function data for executeBatch
 */
export function encodeExecuteBatchWithPermission(
    permission: Permission,
    calls: Array<{ target: Address; value: bigint; data: Hex }>
): Hex {
    const permissionForEncoding = permissionToContractFormat(permission);

    return encodeFunctionData({
        abi: SPEND_PERMISSIONS_MANAGER_ABI,
        functionName: 'executeBatch',
        args: [permissionForEncoding, calls],
    });
}

/**
 * Convert period string to enum value (0-6)
 * Matches the SpendPeriod enum in JustaPermissionManager contract
 */
function periodToEnum(period: Exclude<SpendPeriod, 'year'>): number {
    const periods: Record<Exclude<SpendPeriod, 'year'>, number> = {
        minute: 0,
        hour: 1,
        day: 2,
        week: 3,
        month: 4,
        forever: 5,
    };
    return periods[period];
}

/**
 * ABI for the JustaPermissionManager contract
 */
export const SPEND_PERMISSIONS_MANAGER_ABI = [
    {
        name: 'PermissionApproved',
        type: 'event',
        anonymous: false,
        inputs: [
            { name: 'permissionHash', type: 'bytes32', indexed: true },
            {
                name: 'permission',
                type: 'tuple',
                indexed: false,
                components: [
                    { name: 'account', type: 'address' },
                    { name: 'spender', type: 'address' },
                    { name: 'start', type: 'uint48' },
                    { name: 'end', type: 'uint48' },
                    { name: 'salt', type: 'uint256' },
                    {
                        name: 'calls',
                        type: 'tuple[]',
                        components: [
                            { name: 'target', type: 'address' },
                            { name: 'selector', type: 'bytes4' },
                            { name: 'checker', type: 'address' },
                        ],
                    },
                    {
                        name: 'spends',
                        type: 'tuple[]',
                        components: [
                            { name: 'token', type: 'address' },
                            { name: 'allowance', type: 'uint160' },
                            { name: 'unit', type: 'uint8' },
                            { name: 'multiplier', type: 'uint16' },
                        ],
                    },
                ],
            },
        ],
    },
    {
        name: 'approve',
        type: 'function',
        stateMutability: 'nonpayable',
        inputs: [
            {
                name: 'permission',
                type: 'tuple',
                components: [
                    { name: 'account', type: 'address' },
                    { name: 'spender', type: 'address' },
                    { name: 'start', type: 'uint48' },
                    { name: 'end', type: 'uint48' },
                    { name: 'salt', type: 'uint256' },
                    {
                        name: 'calls',
                        type: 'tuple[]',
                        components: [
                            { name: 'target', type: 'address' },
                            { name: 'selector', type: 'bytes4' },
                            { name: 'checker', type: 'address' },
                        ],
                    },
                    {
                        name: 'spends',
                        type: 'tuple[]',
                        components: [
                            { name: 'token', type: 'address' },
                            { name: 'allowance', type: 'uint160' },
                            { name: 'unit', type: 'uint8' },
                            { name: 'multiplier', type: 'uint16' },
                        ],
                    },
                ],
            },
        ],
        outputs: [{ name: '', type: 'bool' }],
    },
    {
        name: 'revoke',
        type: 'function',
        stateMutability: 'nonpayable',
        inputs: [
            {
                name: 'permission',
                type: 'tuple',
                components: [
                    { name: 'account', type: 'address' },
                    { name: 'spender', type: 'address' },
                    { name: 'start', type: 'uint48' },
                    { name: 'end', type: 'uint48' },
                    { name: 'salt', type: 'uint256' },
                    {
                        name: 'calls',
                        type: 'tuple[]',
                        components: [
                            { name: 'target', type: 'address' },
                            { name: 'selector', type: 'bytes4' },
                            { name: 'checker', type: 'address' },
                        ],
                    },
                    {
                        name: 'spends',
                        type: 'tuple[]',
                        components: [
                            { name: 'token', type: 'address' },
                            { name: 'allowance', type: 'uint160' },
                            { name: 'unit', type: 'uint8' },
                            { name: 'multiplier', type: 'uint16' },
                        ],
                    },
                ],
            },
        ],
        outputs: [],
    },
    {
        name: 'executeBatch',
        type: 'function',
        stateMutability: 'nonpayable',
        inputs: [
            {
                name: 'permission',
                type: 'tuple',
                components: [
                    { name: 'account', type: 'address' },
                    { name: 'spender', type: 'address' },
                    { name: 'start', type: 'uint48' },
                    { name: 'end', type: 'uint48' },
                    { name: 'salt', type: 'uint256' },
                    {
                        name: 'calls',
                        type: 'tuple[]',
                        components: [
                            { name: 'target', type: 'address' },
                            { name: 'selector', type: 'bytes4' },
                            { name: 'checker', type: 'address' },
                        ],
                    },
                    {
                        name: 'spends',
                        type: 'tuple[]',
                        components: [
                            { name: 'token', type: 'address' },
                            { name: 'allowance', type: 'uint160' },
                            { name: 'unit', type: 'uint8' },
                            { name: 'multiplier', type: 'uint16' },
                        ],
                    },
                ],
            },
            {
                name: 'calls',
                type: 'tuple[]',
                components: [
                    { name: 'target', type: 'address' },
                    { name: 'value', type: 'uint256' },
                    { name: 'data', type: 'bytes' },
                ],
            },
        ],
        outputs: [],
    },
    {
        name: 'getHash',
        type: 'function',
        stateMutability: 'view',
        inputs: [
            {
                name: 'permission',
                type: 'tuple',
                components: [
                    { name: 'account', type: 'address' },
                    { name: 'spender', type: 'address' },
                    { name: 'start', type: 'uint48' },
                    { name: 'end', type: 'uint48' },
                    { name: 'salt', type: 'uint256' },
                    {
                        name: 'calls',
                        type: 'tuple[]',
                        components: [
                            { name: 'target', type: 'address' },
                            { name: 'selector', type: 'bytes4' },
                            { name: 'checker', type: 'address' },
                        ],
                    },
                    {
                        name: 'spends',
                        type: 'tuple[]',
                        components: [
                            { name: 'token', type: 'address' },
                            { name: 'allowance', type: 'uint160' },
                            { name: 'unit', type: 'uint8' },
                            { name: 'multiplier', type: 'uint16' },
                        ],
                    },
                ],
            },
        ],
        outputs: [{ name: 'hash', type: 'bytes32' }],
    },
] as const;
