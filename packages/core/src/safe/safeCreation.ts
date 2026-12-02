import { decodeFunctionData, getAddress, isHex, keccak256, parseAbi, size, slice, type Address, type Hex } from 'viem';

/**
 * Creating a Safe, read from the call that creates it: which Safe implementation,
 * which owners, how many approvals, and anything else the setup does. Pure, like safeTx.ts.
 */

/**
 * Safe's v1.5.0 deployments, from safe-global/safe-deployments: the only Safe version supported.
 * A Safe of any other version is read as an unknown contract.
 */

/** Safe's v1.5.0 proxy factory. */
export const SAFE_PROXY_FACTORIES: readonly Address[] = ['0x14F2982D601c9458F93bd70B218933A6f8165e7b'];

/** Safe's v1.5.0 implementations (the `singleton` a Safe proxies to), by lowercase address. */
export const SAFE_SINGLETONS: Readonly<Record<string, { version: string; l2: boolean }>> = {
    '0xff51a5898e281db6dfc7855790607438df2ca44b': { version: '1.5.0', l2: false },
    '0xedd160febbd92e350d4d398fb636302fccd67c7e': { version: '1.5.0', l2: true },
};

/**
 * The keccak256 of the runtime code of the proxies Safe's v1.3.0, v1.4.1 and v1.5.0 factories
 * create, the same on every chain. Each only runs the implementation in its storage slot 0, so
 * the code says the address is a Safe proxy, and slot 0 says which version it runs. A v1.3.0 or
 * v1.4.1 Safe moved to v1.5.0 with Safe's SafeMigration contract keeps its old proxy code and
 * runs v1.5.0, so it is a Safe v1.5.0 too. Proxies older than v1.3.0 are not recognized.
 * Read from proxies on Base and Base Sepolia (see vectors/README.md, "Safe proxy code").
 */
export const SAFE_PROXY_CODE_HASHES: readonly Hex[] = [
    // v1.3.0 (its canonical and eip155 factories)
    '0xb89c1b3bdf2cf8827818646bce9a8f6e372885f8c55e5c07acbd307cb133b000',
    // v1.4.1
    '0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c',
    // v1.5.0
    '0x4e381985ca68b3e5d27b4425fa581c19cf33146d3f887a3cfca96f55528ea46f',
];

/** What an address's code and storage say it is, as `readSafeProxy` reads them. */
export interface SafeProxyIdentity {
    /** Its code is a Safe proxy's (v1.3.0, v1.4.1 or v1.5.0). */
    proxy: boolean;
    /** The implementation it runs, from storage slot 0; null when it is not a Safe proxy. */
    implementation: Address | null;
    /** A Safe proxy running a Safe v1.5.0 implementation: a Safe this screen supports. */
    known: boolean;
}

/**
 * Whether an address is a Safe v1.5.0, from its runtime code (`eth_getCode`) and its storage
 * slot 0 (`eth_getStorageAt`). Neither can be answered by the contract's own code, unlike a
 * call such as `masterCopy()`, which any contract can implement to return Safe's
 * implementation address. A Safe proxy keeps its implementation in slot 0.
 */
export function readSafeProxy(code: Hex | undefined, slot0: Hex | undefined): SafeProxyIdentity {
    const proxy =
        !!code &&
        isHex(code) &&
        size(code) > 0 &&
        SAFE_PROXY_CODE_HASHES.includes(keccak256(code).toLowerCase() as Hex);
    if (!proxy || !slot0 || !isHex(slot0) || size(slot0) !== 32) return { proxy, implementation: null, known: false };
    const implementation = getAddress(slice(slot0, 12));
    return {
        proxy,
        implementation,
        known: Object.prototype.hasOwnProperty.call(SAFE_SINGLETONS, implementation.toLowerCase()),
    };
}

/** Safe's v1.5.0 CompatibilityFallbackHandler. */
export const SAFE_FALLBACK_HANDLERS: readonly Address[] = ['0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4'];

const FACTORY_ABI = parseAbi([
    'function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
    'function createChainSpecificProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
    'function createProxyWithNonceL2(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
    'function createChainSpecificProxyWithNonceL2(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
]);

const SETUP_ABI = parseAbi([
    'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
]);

const ZERO = /^0x0{40}$/i;
const known = (list: readonly string[], address: string) => list.some((a) => a.toLowerCase() === address.toLowerCase());

/** A Safe the call creates, with the settings its `setup` gives it. */
export interface SafeCreation {
    factory: Address;
    /** The factory function: a chain-specific one gives the Safe a different address on each chain. */
    createFunction:
        | 'createProxyWithNonce'
        | 'createChainSpecificProxyWithNonce'
        | 'createProxyWithNonceL2'
        | 'createChainSpecificProxyWithNonceL2';
    singleton: Address;
    /** The Safe version, when the implementation is one of Safe's own. */
    version?: string;
    saltNonce: bigint;
    /** The Safe's settings, or null when the initializer is not a `setup` call. */
    setup: {
        owners: Address[];
        threshold: bigint;
        /** A contract the new Safe delegatecalls once during setup, or null. */
        setupCall: { to: Address; data: Hex } | null;
        /** Null when the Safe gets no fallback handler. */
        fallbackHandler: Address | null;
        /** A payment from the new Safe's own funds at creation, or null. */
        payment: { token: Address | 'native'; amount: bigint; receiver: Address | 'executor' } | null;
    } | null;
}

/** Something about a Safe creation the person creating it must be told. */
export type SafeCreationWarning =
    /** The implementation is not one of Safe's own deployments. */
    | { kind: 'unknownSingleton'; singleton: Address }
    /** The initializer is not a `setup` call, so the Safe's settings can't be read. */
    | { kind: 'unreadableSetup' }
    /** The new Safe delegatecalls a contract during setup: it runs as the Safe, for example to add a module. */
    | { kind: 'setupDelegatecall'; to: Address }
    /** The fallback handler is not one of Safe's own. */
    | { kind: 'unknownFallbackHandler'; handler: Address }
    /** The new Safe pays from its own funds at creation. */
    | { kind: 'creationPayment'; payment: NonNullable<NonNullable<SafeCreation['setup']>['payment']> }
    /** The threshold is 0 or above the number of owners, so creation reverts. */
    | { kind: 'invalidThreshold' };

/**
 * The Safe a call creates, and the warnings that go with it, or null when the call is not one
 * of Safe's proxy factories creating a Safe. When `paymentReceiver` is the zero address the
 * setup pays `tx.origin`: for a JAW wallet, the bundler, so it reads as `'executor'`.
 */
export function decodeSafeCreation(
    to: string,
    data: Hex
): { creation: SafeCreation; warnings: SafeCreationWarning[] } | null {
    if (!known(SAFE_PROXY_FACTORIES, to)) return null;
    let functionName: SafeCreation['createFunction'];
    let singleton: Address;
    let initializer: Hex;
    let saltNonce: bigint;
    try {
        const decoded = decodeFunctionData({ abi: FACTORY_ABI, data });
        functionName = decoded.functionName;
        [singleton, initializer, saltNonce] = decoded.args;
    } catch {
        return null;
    }

    const warnings: SafeCreationWarning[] = [];
    const implementation = SAFE_SINGLETONS[singleton.toLowerCase()];
    if (!implementation) warnings.push({ kind: 'unknownSingleton', singleton: getAddress(singleton) });

    let setup: SafeCreation['setup'] = null;
    try {
        const { args } = decodeFunctionData({ abi: SETUP_ABI, data: initializer });
        const [owners, threshold, setupTo, setupData, fallbackHandler, paymentToken, payment, paymentReceiver] = args;
        setup = {
            owners: owners.map((o) => getAddress(o)),
            threshold,
            setupCall: ZERO.test(setupTo) ? null : { to: getAddress(setupTo), data: setupData },
            fallbackHandler: ZERO.test(fallbackHandler) ? null : getAddress(fallbackHandler),
            payment:
                payment === 0n
                    ? null
                    : {
                          token: ZERO.test(paymentToken) ? 'native' : getAddress(paymentToken),
                          amount: payment,
                          receiver: ZERO.test(paymentReceiver) ? 'executor' : getAddress(paymentReceiver),
                      },
        };
    } catch {
        warnings.push({ kind: 'unreadableSetup' });
    }

    if (setup) {
        if (setup.threshold === 0n || setup.threshold > BigInt(setup.owners.length)) {
            warnings.push({ kind: 'invalidThreshold' });
        }
        if (setup.setupCall) warnings.push({ kind: 'setupDelegatecall', to: setup.setupCall.to });
        if (setup.fallbackHandler && !known(SAFE_FALLBACK_HANDLERS, setup.fallbackHandler)) {
            warnings.push({ kind: 'unknownFallbackHandler', handler: setup.fallbackHandler });
        }
        if (setup.payment) warnings.push({ kind: 'creationPayment', payment: setup.payment });
    }

    return {
        creation: {
            factory: getAddress(to),
            createFunction: functionName,
            singleton: getAddress(singleton),
            version: implementation?.version,
            saltNonce,
            setup,
        },
        warnings,
    };
}
