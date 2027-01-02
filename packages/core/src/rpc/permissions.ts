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
import { getTransactionReceipt } from 'viem/actions';
import { isAxiosError } from 'axios';
import { PERMISSIONS_MANAGER_ADDRESS, JAW_RPC_URL, JAW_PROXY_URL } from '../constants.js';
import { getBundlerClient, sendForReceipt, sendTransaction } from '../account/smartAccount.js';
import { isOperationPending } from '../account/userOperationReceipt.js';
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
    requireHexAddress,
    requireHexBytes32,
    requireParamsObject,
} from './paramUtils.js';
import { encodeRule } from '../callRules/encode.js';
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

/** What `wallet_grantPermissions` takes to also grant a permission for the spender's network fees. */
export type FeeRefillCapability = {
    /**
     * The most the spender may take in a month, in the token's smallest unit: a whole number above 0,
     * as a decimal or hex string.
     */
    monthlyLimit: string;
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
    /**
     * On `wallet_grantPermissions`, also grant the spender a second permission in the same
     * transaction, which can only send it up to this much a month for its network fees. The token,
     * the recipient and the end come from the permission asked for. The grant is refused with -32602
     * when the paymaster has no quote for that token, which can be temporary: it also leaves out a
     * token it takes while it has no usable price for it. See `feeRefillPermissions`. An answer
     * without `feeRefill` comes from a wallet that does not know this and granted only the
     * permission asked for.
     */
    feeRefill?: FeeRefillCapability;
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
    /** The permission for network fees. Only on a grant that asked for it with `capabilities.feeRefill`. */
    feeRefill?: GrantedFeeRefill;
};

/**
 * The permission for network fees granted next to the one asked for. Each is revoked on its own:
 * revoking the one asked for leaves this one active. When the grant fails after it was sent,
 * or the answer to the send is lost, and this one may be active, the error carries it in
 * `data.feeRefill`.
 */
export type GrantedFeeRefill = {
    /**
     * Whether it was approved and saved. When false it may still be active on-chain without a
     * record in the relay, where a revoke by id does not find it. Do not use it, and revoke it by
     * sending `buildRevokePermissionCall(permission)`.
     */
    ready: boolean;
    permission: StorePermissionApiResponse;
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
    const request = (params as NormalizedGrantPermissionsParams[] | undefined)?.[0];
    normalizePermissionNote(request?.note);
    if (request?.capabilities?.feeRefill != null) {
        feeRefillPermissions(request.spender, request.permissions, request.capabilities.feeRefill);
    }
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

const TRANSFER = 'transfer(address,uint256)';
const MAX_ALLOWANCE = 2n ** 160n - 1n;
const NOT_TOKENS: string[] = [NATIVE_TOKEN.toLowerCase(), ANY_TARGET];

/**
 * The permission for network fees that goes with the one asked for: up to `monthlyLimit` a month of
 * the first ERC-20 it spends, and only in transfers to the spender itself. Grant it with the same
 * spender and end. A host shows and estimates from this, so it is what gets signed.
 *
 * @throws -32602 for a limit that is not a whole number from 1 to the most the contract holds, for
 * any other field, and when the permission asked for spends no ERC-20.
 */
export function feeRefillPermissions(
    spender: Address,
    permissions: PermissionsDetail,
    feeRefill: FeeRefillCapability
): PermissionsDetail {
    const field = 'capabilities.feeRefill';
    const refuse = (reason: string) => standardErrors.rpc.invalidParams(`${GRANT_METHOD}: ${reason}`);

    if (!isRecord(feeRefill) || Object.keys(feeRefill).some((key) => key !== 'monthlyLimit')) {
        throw refuse(`${field} takes only monthlyLimit`);
    }
    const { monthlyLimit } = feeRefill;
    // No longer than a uint256 in hex, so a huge string is refused before it is parsed.
    const isShort = typeof monthlyLimit === 'string' && monthlyLimit.length <= 66;
    const isWhole = isShort && /^(\d+|0x[\da-f]+)$/i.test(monthlyLimit);
    if (!isWhole || BigInt(monthlyLimit) === 0n || BigInt(monthlyLimit) > MAX_ALLOWANCE) {
        throw refuse(
            `${field}.monthlyLimit must be a whole number from 1 to ${MAX_ALLOWANCE}, as a decimal or hex string of at most 66 characters, got ${describeValue(monthlyLimit).slice(0, 80)}`
        );
    }

    const spends = Array.isArray(permissions?.spends) ? permissions.spends : [];
    const token = spends
        .map((spend) => spend?.token)
        .map((each) => (typeof each === 'string' ? each.trim() : each))
        .find((each) => each && !NOT_TOKENS.includes(String(each).toLowerCase()));
    if (!token) throw refuse(`${field} needs an ERC-20 in permissions.spends to pay the fees in`);

    const recipient = requireHexAddress(spender, GRANT_METHOD, 'spender').toLowerCase() as Address;
    return {
        calls: [
            {
                target: requireHexAddress(token, GRANT_METHOD, 'the token of permissions.spends'),
                functionSignature: TRANSFER,
                rule: encodeRule({ function: TRANSFER, all: [{ arg: 0, oneOf: [recipient] }] }),
            },
        ],
        spends: [{ token: token as Address, allowance: monthlyLimit, unit: 'month', multiplier: 1 }],
    };
}

/** A grant request after `normalizeGrantPermissionsParams`: each call with a rule names its checker. */
export type NormalizedGrantPermissionsParams = WalletGrantPermissionsRequest['params'][0];

/**
 * `checkGrantPermissionsParams`, then the grant request with the checker of every call that has a
 * rule written in, so the request that leaves the SDK already names what the batch will make. A
 * wallet that does not know `rule` then signs the rule's checker, and its grant reverts instead
 * of passing as an unchecked call; and the grant screen shows the checker it signs. Undefined
 * when no call has a rule and no fee permission is asked for, which has a rule of its own, so every
 * other grant is forwarded exactly as the dapp sent it.
 *
 * Its `chainId` is hex, as wallet_sendCalls' is. The signer checks the rule's chain from this
 * request and forwards the same one, and the popup reads a `chainId` only as a string: a number
 * would pass the check on Base Sepolia and open the screen on the connected chain.
 */
export function normalizeGrantPermissionsParams(params: unknown): NormalizedGrantPermissionsParams | undefined {
    checkGrantPermissionsParams(params);
    const request = (params as NormalizedGrantPermissionsParams[] | undefined)?.[0];
    const calls = request?.permissions?.calls;
    const hasRule = Array.isArray(calls) && calls.some((call) => isRecord(call) && call.rule != null);
    if (!request || (!hasRule && request.capabilities?.feeRefill == null)) return undefined;
    const chainId = optionalChainId(request.chainId, GRANT_METHOD);
    return {
        ...request,
        ...(chainId !== undefined && { chainId }),
        ...(hasRule && {
            permissions: {
                ...request.permissions,
                calls: calls.map((call, index) => {
                    const ruled = optionalCallRule(call, index);
                    return ruled && call.checker == null ? { ...call, checker: ruled.checker } : call;
                }),
            },
        }),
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
 * @param options.feeRefill - The permission from `feeRefillPermissions`, approved right after the one
 * asked for in the same transaction. Its rule's create call belongs in `prependCalls`.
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
    options: { note?: string; feeRefill?: PermissionsDetail } = {}
): Promise<WalletGrantPermissionsResponse> {
    // Checked again here, so keys.jaw.id refuses a note from an SDK without the signer's check.
    const storedNote = normalizePermissionNote(options.note);

    // Derive address and chainId from smart account and chain
    const account = smartAccount.address;
    const chainId = `0x${chain.id.toString(16)}` as Hex;

    // The ids are computed before anything is sent, so a permission that cannot be hashed is never granted.
    const permission = apiPermissionsToPermission(account, spender, expiry, permissions);
    const permissionId = hashPermission(permission, chain.id);
    const refill = options.feeRefill && apiPermissionsToPermission(account, spender, expiry, options.feeRefill);
    const refillId = refill && hashPermission(refill, chain.id);

    const approveCalls = [permission, ...(refill ? [refill] : [])].map((each) => ({
        to: PERMISSIONS_MANAGER_ADDRESS as Address,
        data: encodeApprovePermission(each),
    }));
    const prepend = prependCalls ? (Array.isArray(prependCalls) ? prependCalls : [prependCalls]) : [];
    const calls: Array<{ to: Address; value?: bigint; data?: Hex }> = [...prepend, ...approveCalls];

    const receipt = await sendForReceipt(
        smartAccount,
        calls,
        chain,
        paymasterUrlOverride,
        paymasterContextOverride,
        apiKey
    ).catch((error: unknown) => {
        if (!refill || !refillId || !isOperationPending(error)) throw error;
        throw standardErrors.rpc.internal({
            message: `Permissions ${permissionId} and ${refillId} may still become active. ${withoutApiKey(error)}`,
            data: { feeRefill: { ready: false, permission: grantedDetails(refill, refillId, chainId) } },
        });
    });

    const save = (id: Hex, granted: Permission, note?: string) =>
        savePermission(receipt.transactionHash, id, apiKey, () =>
            storePermissionInRelay(id, granted, chainId, apiKey, note)
        );

    if (!refill || !refillId) {
        await confirmApproval(receipt, permissionId, chain);
        return grantedDetails(permission, permissionId, chainId, await save(permissionId, permission, storedNote));
    }

    // Both settle before this answers, so the page is not closed over a save still on its way.
    const [asked, fees] = await Promise.allSettled([
        confirmApproval(receipt, permissionId, chain).then(() => save(permissionId, permission, storedNote)),
        confirmApproval(receipt, refillId, chain).then(() => save(refillId, refill)),
    ]);
    const feeRefill: GrantedFeeRefill = {
        ready: fees.status === 'fulfilled',
        permission: grantedDetails(refill, refillId, chainId),
    };
    if (asked.status === 'rejected') {
        throw standardErrors.rpc.internal({
            message: `${asked.reason.message} Permission ${refillId}, for network fees, may be active too.`,
            data: { feeRefill },
        });
    }
    if (fees.status === 'rejected') {
        console.warn('The permission for network fees is not ready:', withoutApiKey(fees.reason));
    }
    return { ...grantedDetails(permission, permissionId, chainId, asked.value), feeRefill };
}

/**
 * A granted permission as the dapp gets it, in JSON-serializable types. The note comes back as the
 * relay kept it: a proxy from before notes drops the field, and the dapp must not be told of a note
 * wallet_getPermissions will never return.
 */
function grantedDetails(
    permission: Permission,
    permissionId: Hex,
    chainId: Hex,
    stored?: StorePermissionApiResponse
): WalletGrantPermissionsResponse & StorePermissionApiResponse {
    const keptNote = typeof stored?.note === 'string' && stored.note !== '' ? stored.note : undefined;
    return {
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
        permissionId,
        chainId,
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

/**
 * Convert a Permission to the format expected by the contract ABI
 */
function permissionToContractFormat(permission: Permission) {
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
