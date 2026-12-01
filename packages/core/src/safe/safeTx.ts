import {
    decodeFunctionData,
    getAddress,
    getTypesForEIP712Domain,
    hashDomain,
    hashTypedData,
    hexToBigInt,
    isAddress,
    isHex,
    parseAbi,
    size,
    slice,
    type Address,
    type Hex,
    type TypedDataDomain,
} from 'viem';

/**
 * Safe (multisig) transactions, read from the Safe's point of view.
 *
 * Everything here is pure: no network, no store. A screen that asks an owner to sign a
 * SafeTx, or to send `execTransaction` to a Safe, uses these to say which Safe it is and
 * what the Safe will do, from the typed data or calldata being signed and nothing else.
 *
 * Covers Safe 1.5.0, whose EIP-712 domain is `{ chainId, verifyingContract }`.
 */

const UINT256_MAX = 2n ** 256n - 1n;

const isZeroAddress = (address: string) => /^0x0{40}$/i.test(address);

/** `CALL` or `DELEGATECALL`, Safe's `Enum.Operation`. */
export type SafeOperation = 0 | 1;

/** The ten fields of a Safe transaction, the struct the owners sign. */
export interface SafeTx {
    to: Address;
    value: bigint;
    data: Hex;
    operation: SafeOperation;
    safeTxGas: bigint;
    baseGas: bigint;
    gasPrice: bigint;
    gasToken: Address;
    refundReceiver: Address;
    nonce: bigint;
}

/** A SafeTx with the Safe it belongs to and its chain: what a signature over it covers. */
export interface SafeTxRequest {
    chainId: number;
    safe: Address;
    tx: SafeTx;
}

/** EIP-712 types of a SafeTx, field for field as `SafeStorage`/`Safe.sol` declares `SAFE_TX_TYPEHASH`. */
export const SAFE_TX_TYPES = {
    EIP712Domain: [
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
    ],
    SafeTx: [
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'data', type: 'bytes' },
        { name: 'operation', type: 'uint8' },
        { name: 'safeTxGas', type: 'uint256' },
        { name: 'baseGas', type: 'uint256' },
        { name: 'gasPrice', type: 'uint256' },
        { name: 'gasToken', type: 'address' },
        { name: 'refundReceiver', type: 'address' },
        { name: 'nonce', type: 'uint256' },
    ],
} as const;

/** Safe's v1.5.0 MultiSendCallOnly, from safe-global/safe-deployments: the only Safe version supported. */
export const SAFE_MULTI_SEND_CALL_ONLY: readonly Address[] = ['0xA83c336B20401Af773B6219BA5027174338D1836'];

const SAFE_ABI = parseAbi([
    'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
    'function approveHash(bytes32 hashToApprove)',
    'function addOwnerWithThreshold(address owner, uint256 _threshold)',
    'function removeOwner(address prevOwner, address owner, uint256 _threshold)',
    'function swapOwner(address prevOwner, address oldOwner, address newOwner)',
    'function changeThreshold(uint256 _threshold)',
    'function enableModule(address module)',
    'function disableModule(address prevModule, address module)',
    'function setGuard(address guard)',
    'function setModuleGuard(address moduleGuard)',
    'function setFallbackHandler(address handler)',
]);

const MULTI_SEND_ABI = parseAbi(['function multiSend(bytes transactions) payable']);

function sameAddress(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase();
}

/** A whole number in range, from the forms typed data carries it in, or null. */
function readUint(value: unknown, max = UINT256_MAX): bigint | null {
    let n: bigint;
    try {
        if (typeof value === 'bigint') n = value;
        else if (typeof value === 'number') {
            if (!Number.isSafeInteger(value)) return null;
            n = BigInt(value);
        } else if (typeof value === 'string' && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) n = BigInt(value);
        else return null;
    } catch {
        return null;
    }
    return n >= 0n && n <= max ? n : null;
}

function readAddress(value: unknown): Address | null {
    return typeof value === 'string' && isAddress(value, { strict: false }) ? getAddress(value) : null;
}

/**
 * A hex string, `0x` included. A missing or null value is not read as empty bytes: the signer
 * refuses it, so reading it as `0x` would describe something that cannot be signed.
 */
function readBytes(value: unknown): Hex | null {
    return typeof value === 'string' && isHex(value, { strict: true }) && value.length % 2 === 0
        ? (value.toLowerCase() as Hex)
        : null;
}

function readOperation(value: unknown): SafeOperation | null {
    const n = readUint(value, 255n);
    return n === 0n ? 0 : n === 1n ? 1 : null;
}

function fieldsMatch(actual: unknown, expected: readonly { name: string; type: string }[]): boolean {
    return (
        Array.isArray(actual) &&
        actual.length === expected.length &&
        expected.every((field, i) => {
            const a = actual[i] as { name?: unknown; type?: unknown } | null;
            return a?.name === field.name && a?.type === field.type;
        })
    );
}

/**
 * The SafeTx a typed-data request asks to sign, or null when it is not one.
 *
 * It must be exactly what a Safe 1.5.0 verifies: `primaryType` "SafeTx", the SafeTx type
 * field for field, a domain of `chainId` and `verifyingContract` only, and no other types.
 * Anything else hashes differently from what the Safe checks, so it is not read as a Safe
 * transaction: a screen then shows the request as plain typed data rather than a Safe
 * transaction the signature could not approve.
 */
export function readSafeTxTypedData(typedData: unknown): SafeTxRequest | null {
    if (!typedData || typeof typedData !== 'object') return null;
    const { domain, types, primaryType, message } = typedData as Record<string, unknown>;
    if (primaryType !== 'SafeTx' || !types || typeof types !== 'object' || !message || typeof message !== 'object') {
        return null;
    }

    const typeNames = Object.keys(types);
    if (typeNames.some((name) => name !== 'SafeTx' && name !== 'EIP712Domain')) return null;
    const declared = types as Record<string, unknown>;
    if (!fieldsMatch(declared.SafeTx, SAFE_TX_TYPES.SafeTx)) return null;
    if ('EIP712Domain' in declared && !fieldsMatch(declared.EIP712Domain, SAFE_TX_TYPES.EIP712Domain)) return null;

    if (!domain || typeof domain !== 'object') return null;
    const domainKeys = Object.keys(domain).filter((k) => (domain as Record<string, unknown>)[k] !== undefined);
    if (domainKeys.some((k) => k !== 'chainId' && k !== 'verifyingContract')) return null;
    const chainId = readUint((domain as Record<string, unknown>).chainId, BigInt(Number.MAX_SAFE_INTEGER));
    const safe = readAddress((domain as Record<string, unknown>).verifyingContract);
    if (chainId === null || chainId === 0n || safe === null) return null;

    const m = message as Record<string, unknown>;
    const to = readAddress(m.to);
    const value = readUint(m.value);
    const data = readBytes(m.data);
    const operation = readOperation(m.operation);
    const safeTxGas = readUint(m.safeTxGas);
    const baseGas = readUint(m.baseGas);
    const gasPrice = readUint(m.gasPrice);
    const gasToken = readAddress(m.gasToken);
    const refundReceiver = readAddress(m.refundReceiver);
    const nonce = readUint(m.nonce);
    if (
        to === null ||
        value === null ||
        data === null ||
        operation === null ||
        safeTxGas === null ||
        baseGas === null ||
        gasPrice === null ||
        gasToken === null ||
        refundReceiver === null ||
        nonce === null
    ) {
        return null;
    }

    const request: SafeTxRequest = {
        chainId: Number(chainId),
        safe,
        tx: { to, value, data, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, nonce },
    };
    return signsAs(typedData, request) ? request : null;
}

/**
 * Whether signing the typed data exactly as received approves this Safe transaction. Two
 * hashes must match what the Safe checks:
 * - the typed data's own hash, as `hashTypedData` gives it;
 * - the domain separator the account's ERC-7739 wrapper uses, which it derives from the domain's
 *   values (`getTypesForEIP712Domain`) whatever `EIP712Domain` is declared, and which leaves out a
 *   `chainId` given as a string.
 * Either differing means the signature would not approve the Safe transaction read from it.
 */
function signsAs(typedData: unknown, request: SafeTxRequest): boolean {
    try {
        const { domain } = typedData as { domain: TypedDataDomain };
        return (
            hashTypedData(typedData as Parameters<typeof hashTypedData>[0]) === hashSafeTx(request) &&
            wrapperDomainSeparator(domain) ===
                wrapperDomainSeparator({ chainId: request.chainId, verifyingContract: request.safe })
        );
    } catch {
        return false;
    }
}

/** The domain separator the ERC-7739 wrapper uses: the domain's types derived from its values. */
function wrapperDomainSeparator(domain: TypedDataDomain): Hex {
    const types = { EIP712Domain: getTypesForEIP712Domain({ domain }) };
    return hashDomain({ domain, types } as Parameters<typeof hashDomain>[0]);
}

/** The hash the Safe's owners approve: Safe's `getTransactionHash` for these fields. */
export function hashSafeTx({ chainId, safe, tx }: SafeTxRequest): Hex {
    return hashTypedData({
        domain: { chainId, verifyingContract: safe },
        types: { SafeTx: SAFE_TX_TYPES.SafeTx },
        primaryType: 'SafeTx',
        message: tx,
    });
}

/**
 * The SafeTx carried by `execTransaction` calldata, without its nonce: the Safe takes the
 * nonce from its own storage, so a screen reads `nonce()` from the Safe to complete it.
 * Null when the calldata is not an `execTransaction` call.
 */
export function decodeExecTransaction(data: Hex): { tx: Omit<SafeTx, 'nonce'>; signatures: Hex } | null {
    try {
        const decoded = decodeFunctionData({ abi: SAFE_ABI, data });
        if (decoded.functionName !== 'execTransaction') return null;
        const [to, value, txData, operation, safeTxGas, baseGas, gasPrice, gasToken, refundReceiver, signatures] =
            decoded.args;
        if (operation !== 0 && operation !== 1) return null;
        return {
            tx: {
                to: getAddress(to),
                value,
                data: txData.toLowerCase() as Hex,
                operation,
                safeTxGas,
                baseGas,
                gasPrice,
                gasToken: getAddress(gasToken),
                refundReceiver: getAddress(refundReceiver),
            },
            signatures,
        };
    } catch {
        return null;
    }
}

/** The hash an `approveHash` call approves, or null when the calldata is not one. */
export function decodeApproveHash(data: Hex): Hex | null {
    try {
        const decoded = decodeFunctionData({ abi: SAFE_ABI, data });
        return decoded.functionName === 'approveHash' ? decoded.args[0] : null;
    } catch {
        return null;
    }
}

export function isSafeMultiSendCallOnly(address: string): boolean {
    return SAFE_MULTI_SEND_CALL_ONLY.some((known) => sameAddress(known, address));
}

/** One call a Safe makes: the transaction itself, or one call of a MultiSend batch. */
export interface SafeCall {
    to: Address;
    value: bigint;
    data: Hex;
    operation: SafeOperation;
}

/**
 * The calls packed in `multiSend(bytes)` calldata, in order, or null when it is not a
 * `multiSend` call or the packing is malformed. Each call is
 * `uint8 operation ‖ address to ‖ uint256 value ‖ uint256 dataLength ‖ bytes data`, packed.
 * Each `to` is as packed: `analyzeSafeTx` resolves a zero `to` to the Safe.
 */
export function unpackMultiSend(data: Hex): SafeCall[] | null {
    let packed: Hex;
    try {
        const decoded = decodeFunctionData({ abi: MULTI_SEND_ABI, data });
        packed = decoded.args[0];
    } catch {
        return null;
    }

    const calls: SafeCall[] = [];
    const total = size(packed);
    let at = 0;
    while (at < total) {
        if (total - at < 85) return null;
        const op = Number(hexToBigInt(slice(packed, at, at + 1)));
        if (op !== 0 && op !== 1) return null;
        const to = getAddress(slice(packed, at + 1, at + 21));
        const value = hexToBigInt(slice(packed, at + 21, at + 53));
        const length = hexToBigInt(slice(packed, at + 53, at + 85));
        if (length > BigInt(total - at - 85)) return null;
        const end = at + 85 + Number(length);
        const callData = length === 0n ? '0x' : (slice(packed, at + 85, end).toLowerCase() as Hex);
        calls.push({ to, value, data: callData, operation: op });
        at = end;
    }
    return calls;
}

/** A call from the Safe to itself, which changes the Safe's own settings. */
export type SafeSettingsChange =
    | { kind: 'addOwner'; owner: Address; threshold: bigint }
    | { kind: 'removeOwner'; prevOwner: Address; owner: Address; threshold: bigint }
    | { kind: 'swapOwner'; prevOwner: Address; oldOwner: Address; newOwner: Address }
    | { kind: 'changeThreshold'; threshold: bigint }
    | { kind: 'enableModule'; module: Address }
    | { kind: 'disableModule'; prevModule: Address; module: Address }
    | { kind: 'setGuard'; guard: Address }
    | { kind: 'setModuleGuard'; moduleGuard: Address }
    | { kind: 'setFallbackHandler'; handler: Address }
    /** The whole transaction is an empty call to the Safe: it uses up its nonce, cancelling the other transaction at it. */
    | { kind: 'rejection' }
    /** An empty, zero-value call to the Safe inside a batch: it does nothing. */
    | { kind: 'empty' }
    /**
     * A call this module does not know: `selector` is its first four bytes, or all of it when
     * shorter. Null only for a value-only call, which sends the Safe its own coin and nothing else.
     */
    | { kind: 'unknown'; selector: Hex | null };

/**
 * What a call from the Safe to itself does. As the whole transaction, empty calldata with no
 * value is a rejection: it uses up its nonce, so the other transaction at that nonce can never
 * run. As one call of a batch (`inBatch`), the same call does nothing.
 */
export function describeSafeSelfCall(
    call: Pick<SafeCall, 'data' | 'value'>,
    { inBatch = false }: { inBatch?: boolean } = {}
): SafeSettingsChange {
    if (call.data === '0x') {
        if (call.value !== 0n) return { kind: 'unknown', selector: null };
        return inBatch ? { kind: 'empty' } : { kind: 'rejection' };
    }
    try {
        const { functionName, args } = decodeFunctionData({ abi: SAFE_ABI, data: call.data });
        switch (functionName) {
            case 'addOwnerWithThreshold':
                return { kind: 'addOwner', owner: getAddress(args[0]), threshold: args[1] };
            case 'removeOwner':
                return {
                    kind: 'removeOwner',
                    prevOwner: getAddress(args[0]),
                    owner: getAddress(args[1]),
                    threshold: args[2],
                };
            case 'swapOwner':
                return {
                    kind: 'swapOwner',
                    prevOwner: getAddress(args[0]),
                    oldOwner: getAddress(args[1]),
                    newOwner: getAddress(args[2]),
                };
            case 'changeThreshold':
                return { kind: 'changeThreshold', threshold: args[0] };
            case 'enableModule':
                return { kind: 'enableModule', module: getAddress(args[0]) };
            case 'disableModule':
                return { kind: 'disableModule', prevModule: getAddress(args[0]), module: getAddress(args[1]) };
            case 'setGuard':
                return { kind: 'setGuard', guard: getAddress(args[0]) };
            case 'setModuleGuard':
                return { kind: 'setModuleGuard', moduleGuard: getAddress(args[0]) };
            case 'setFallbackHandler':
                return { kind: 'setFallbackHandler', handler: getAddress(args[0]) };
            default:
                return { kind: 'unknown', selector: slice(call.data, 0, 4) };
        }
    } catch {
        // Calldata shorter than a selector still reaches the Safe's fallback: it is named by all of it.
        return { kind: 'unknown', selector: size(call.data) >= 4 ? slice(call.data, 0, 4) : call.data };
    }
}

/** What the Safe pays whoever runs a transaction, when `gasPrice` is above 0. */
export interface SafeRefund {
    /** `gasToken`: a token, or the native coin when it is the zero address. */
    token: Address | 'native';
    /** The price per unit of gas, in the token's base units. For the native coin, the most per unit. */
    gasPrice: bigint;
    /** Gas paid for on top of the gas the transaction uses. */
    baseGas: bigint;
    receiver: Address | 'executor';
}

/**
 * The refund a Safe transaction pays, or null when it pays none. When `gasPrice` is above 0,
 * Safe 1.5.0 pays `(gasUsed + baseGas) × price` in `gasToken` to `refundReceiver`, where
 * `gasUsed` is the gas measured around the whole execution, not `safeTxGas`. The total has
 * no upper bound the fields can give: with a token, `gasPrice` is paid as is; with the native
 * coin it is capped only at the transaction's own gas price. So this gives the price and the
 * receiver, never a maximum.
 *
 * `receiver: 'executor'` means `refundReceiver` is the zero address, and Safe then pays
 * `tx.origin`: the account that submitted the transaction on chain, not the `msg.sender`
 * that called the Safe. For an owner executing from a JAW wallet (an ERC-4337 account),
 * that is the bundler, not the owner. Show it as whoever submits the transaction, never as
 * the owner who executes it.
 */
export function getSafeRefund(
    tx: Pick<SafeTx, 'baseGas' | 'gasPrice' | 'gasToken' | 'refundReceiver'>
): SafeRefund | null {
    if (tx.gasPrice === 0n) return null;
    return {
        token: isZeroAddress(tx.gasToken) ? 'native' : tx.gasToken,
        gasPrice: tx.gasPrice,
        baseGas: tx.baseGas,
        receiver: isZeroAddress(tx.refundReceiver) ? 'executor' : tx.refundReceiver,
    };
}

/** Whether a call from the Safe to itself can change its settings. */
function changesSettings(change: SafeSettingsChange): boolean {
    if (change.kind === 'rejection' || change.kind === 'empty') return false;
    return !(change.kind === 'unknown' && change.selector === null);
}

/** Something about a Safe transaction an owner must be told before approving it. */
export type SafeTxWarning =
    /** A delegatecall to a contract other than Safe's MultiSendCallOnly: it runs as the Safe and can rewrite it. */
    | { kind: 'delegatecall'; to: Address }
    /** A MultiSendCallOnly batch whose packing could not be read. */
    | { kind: 'unreadableBatch' }
    /** A call inside a batch asks for a delegatecall, which MultiSendCallOnly refuses: the batch would revert. */
    | { kind: 'delegatecallInBatch'; index: number; to: Address }
    /**
     * A call from the Safe to itself that can change its settings: anything but a rejection, an
     * empty call in a batch, or a value-only call, which change nothing.
     */
    | { kind: 'settingsChange'; index: number; change: SafeSettingsChange }
    /** The Safe pays for running the transaction. */
    | { kind: 'refund'; refund: SafeRefund }
    /**
     * `safeTxGas` is 0 while `gasPrice` is above 0, so Safe gives the call no gas: a call with
     * data fails, while the nonce is still used up and the refund still paid.
     */
    | { kind: 'callGetsNoGas' };

/**
 * What a Safe transaction does: the calls the Safe makes (each call of a MultiSendCallOnly
 * batch, or the transaction itself) and the warnings that go with them. `batch` says whether
 * `calls` came from unpacking a batch.
 */
export function analyzeSafeTx(
    safe: Address,
    tx: Omit<SafeTx, 'nonce'>
): { calls: SafeCall[]; batch: boolean; warnings: SafeTxWarning[] } {
    const warnings: SafeTxWarning[] = [];
    let calls: SafeCall[] = [{ to: tx.to, value: tx.value, data: tx.data, operation: tx.operation }];
    let batch = false;

    if (tx.operation === 1) {
        if (isSafeMultiSendCallOnly(tx.to)) {
            const unpacked = unpackMultiSend(tx.data);
            if (unpacked === null) warnings.push({ kind: 'unreadableBatch' });
            else {
                // MultiSendCallOnly sends a call whose `to` is the zero address to `address()`,
                // which is the Safe itself since the Safe delegatecalls the batch. Such a call is
                // a call to the Safe, so it is shown and checked as one.
                calls = unpacked.map((call) => (isZeroAddress(call.to) ? { ...call, to: safe } : call));
                batch = true;
                unpacked.forEach((call, index) => {
                    if (call.operation === 1) warnings.push({ kind: 'delegatecallInBatch', index, to: call.to });
                });
            }
        } else {
            warnings.push({ kind: 'delegatecall', to: tx.to });
        }
    }

    if (!(tx.operation === 1 && !batch)) {
        calls.forEach((call, index) => {
            if (!sameAddress(call.to, safe)) return;
            const change = describeSafeSelfCall(call, { inBatch: batch });
            if (changesSettings(change)) warnings.push({ kind: 'settingsChange', index, change });
        });
    }

    const refund = getSafeRefund(tx);
    if (refund) warnings.push({ kind: 'refund', refund });
    // Safe 1.5.0 forwards `safeTxGas` to the call whenever `gasPrice` is above 0 (and all the gas
    // left when it is 0), so with both at their extremes the call gets none.
    if (tx.gasPrice > 0n && tx.safeTxGas === 0n && tx.data !== '0x') warnings.push({ kind: 'callGetsNoGas' });

    return { calls, batch, warnings };
}
