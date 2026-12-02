import { describe, expect, it } from 'vitest';
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';

import { decodeSafeCreation, readSafeProxy } from './safeCreation.js';

const A: Address = '0xaf75c93ec87616FcF06C13baE41DFF436C49740A';
const B: Address = '0xE1d7702e1Da78D3B9970539F84a541b6eD8d96bE';
const ZERO: Address = '0x0000000000000000000000000000000000000000';
const USDC: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const FACTORY_1_4_1: Address = '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67';
const FACTORY_1_5_0: Address = '0x14F2982D601c9458F93bd70B218933A6f8165e7b';
const SAFE_L2_1_5_0: Address = '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e';
const SAFE_L2_1_4_1: Address = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762';
const HANDLER_1_5_0: Address = '0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4';

// The calls that created the test Safes on Base Sepolia, from `cast calldata`: owners A and B,
// 2 of 2, no setup call, no payment, salt 0.
const CREATE_1_4_1: Hex =
    '0x1688f0b900000000000000000000000029fcb43b46531bca003ddc8fcb67ffe91900c762000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000184b63e800d0000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000160000000000000000000000000fd0732dc9e303f09fcef3a7388ad10a83459ec990000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000af75c93ec87616fcf06c13bae41dff436c49740a000000000000000000000000e1d7702e1da78d3b9970539f84a541b6ed8d96be000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';
const CREATE_1_5_0: Hex =
    '0x1688f0b9000000000000000000000000edd160febbd92e350d4d398fb636302fccd67c7e000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000184b63e800d00000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001600000000000000000000000003efcbb83a4a7afcb4f68d501e2c2203a38be77f40000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000000000000000000000000af75c93ec87616fcf06c13bae41dff436c49740a000000000000000000000000e1d7702e1da78d3b9970539f84a541b6ed8d96be000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000';

const FACTORY_ABI = parseAbi([
    'function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce)',
    'function createChainSpecificProxyWithNonceL2(address _singleton, bytes initializer, uint256 saltNonce)',
    'function createProxy(address singleton, bytes data)',
]);
const SETUP_ABI = parseAbi([
    'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
]);

function create(
    setup: Partial<{
        owners: Address[];
        threshold: bigint;
        to: Address;
        data: Hex;
        handler: Address;
        token: Address;
        payment: bigint;
        receiver: Address;
    }> = {},
    {
        singleton = SAFE_L2_1_5_0,
        functionName = 'createProxyWithNonce',
        salt = 7n,
    }: {
        singleton?: Address;
        functionName?: 'createProxyWithNonce' | 'createChainSpecificProxyWithNonceL2';
        salt?: bigint;
    } = {}
): Hex {
    const initializer = encodeFunctionData({
        abi: SETUP_ABI,
        args: [
            setup.owners ?? [A, B],
            setup.threshold ?? 2n,
            setup.to ?? ZERO,
            setup.data ?? '0x',
            setup.handler ?? HANDLER_1_5_0,
            setup.token ?? ZERO,
            setup.payment ?? 0n,
            setup.receiver ?? ZERO,
        ],
    });
    return encodeFunctionData({ abi: FACTORY_ABI, functionName, args: [singleton, initializer, salt] });
}

describe('decodeSafeCreation', () => {
    it('reads the 1.5.0 Safe creation: version, owners, approvals, handler, salt', () => {
        expect(decodeSafeCreation(FACTORY_1_5_0, CREATE_1_5_0)).toEqual({
            creation: {
                factory: FACTORY_1_5_0,
                createFunction: 'createProxyWithNonce',
                singleton: SAFE_L2_1_5_0,
                version: '1.5.0',
                saltNonce: 0n,
                setup: {
                    owners: [A, B],
                    threshold: 2n,
                    setupCall: null,
                    fallbackHandler: HANDLER_1_5_0,
                    payment: null,
                },
            },
            warnings: [],
        });
    });

    it('does not read a creation from the 1.4.1 factory: only Safe 1.5.0 is supported', () => {
        expect(decodeSafeCreation(FACTORY_1_4_1, CREATE_1_4_1)).toBeNull();
    });

    it('warns about the 1.4.1 implementation, created through the 1.5.0 factory', () => {
        expect(decodeSafeCreation(FACTORY_1_5_0, create({}, { singleton: SAFE_L2_1_4_1 }))?.warnings).toEqual([
            { kind: 'unknownSingleton', singleton: SAFE_L2_1_4_1 },
        ]);
    });

    it('reads the chain-specific L2 factory function', () => {
        expect(
            decodeSafeCreation(FACTORY_1_5_0, create({}, { functionName: 'createChainSpecificProxyWithNonceL2' }))
                ?.creation.createFunction
        ).toBe('createChainSpecificProxyWithNonceL2');
    });

    it('is null for a call to any other contract, or another factory function', () => {
        expect(decodeSafeCreation(USDC, CREATE_1_5_0)).toBeNull();
        expect(
            decodeSafeCreation(
                FACTORY_1_5_0,
                encodeFunctionData({ abi: FACTORY_ABI, functionName: 'createProxy', args: [SAFE_L2_1_5_0, '0x'] })
            )
        ).toBeNull();
    });

    it('warns when the initializer is not a setup call', () => {
        const data = encodeFunctionData({
            abi: FACTORY_ABI,
            functionName: 'createProxyWithNonce',
            args: [SAFE_L2_1_5_0, '0x12345678', 0n],
        });
        const result = decodeSafeCreation(FACTORY_1_5_0, data);
        expect(result?.creation.setup).toBeNull();
        expect(result?.warnings).toEqual([{ kind: 'unreadableSetup' }]);
    });

    it('warns about a delegatecall during setup', () => {
        expect(decodeSafeCreation(FACTORY_1_5_0, create({ to: USDC, data: '0x1234' }))?.warnings).toEqual([
            { kind: 'setupDelegatecall', to: USDC },
        ]);
    });

    it("warns about a fallback handler that is not one of Safe's own, and accepts none", () => {
        expect(decodeSafeCreation(FACTORY_1_5_0, create({ handler: USDC }))?.warnings).toEqual([
            { kind: 'unknownFallbackHandler', handler: USDC },
        ]);
        const none = decodeSafeCreation(FACTORY_1_5_0, create({ handler: ZERO }));
        expect(none?.creation.setup?.fallbackHandler).toBeNull();
        expect(none?.warnings).toEqual([]);
    });

    it('warns about a payment at creation, to whoever submits it when no receiver is set', () => {
        expect(decodeSafeCreation(FACTORY_1_5_0, create({ token: USDC, payment: 5n }))?.warnings).toEqual([
            { kind: 'creationPayment', payment: { token: USDC, amount: 5n, receiver: 'executor' } },
        ]);
        expect(decodeSafeCreation(FACTORY_1_5_0, create({ payment: 5n, receiver: B }))?.warnings).toEqual([
            { kind: 'creationPayment', payment: { token: 'native', amount: 5n, receiver: B } },
        ]);
    });

    it.each([0n, 3n])('warns that threshold %s makes creation revert with two owners', (threshold) => {
        expect(decodeSafeCreation(FACTORY_1_5_0, create({ threshold }))?.warnings).toEqual([
            { kind: 'invalidThreshold' },
        ]);
    });
});

// Runtime code read with `cast code` from Safes on Base Sepolia: a Safe 1.5.0 proxy (the same
// code on Base, see vectors/README.md) and a Safe 1.4.1 proxy.
const PROXY_1_5_0: Hex =
    '0x608060405260005463a619486e60003560e01c14156024578060601b606c5260206060f35b3660008037600080366000845af43d6000803e806040573d6000fd5b3d6000f3fea2646970667358221220e61834ebd2d8cd909d362bf67c47ef58fd665df38e6dd036ce65611101d072e964736f6c63430007060033';
const PROXY_1_4_1: Hex =
    '0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e60008114156070573d6000fd5b3d6000f3fea264697066735822122003d1488ee65e08fa41e58e888a9865554c535f2c77126a82cb4c0f917f31441364736f6c63430007060033';
const slot = (address: Address): Hex => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
const SAFE_1_4_1: Address = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762';
const SAFE_L2_1_3_0: Address = '0x3E5c63644E683549055b9Be8653de26E0B4CD36E';
// A Safe 1.3.0 proxy's runtime code: what both 1.3.0 factories' proxyRuntimeCode() return, and
// the code of a proxy created through them on a Base Sepolia fork.
const PROXY_1_3_0: Hex =
    '0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e60008114156070573d6000fd5b3d6000f3fea2646970667358221220d1429297349653a4918076d650332de1a1068c5f3e07c5c82360c277770b955264736f6c63430007060033';

describe('readSafeProxy', () => {
    it('knows a Safe 1.5.0 proxy running a Safe 1.5.0 implementation', () => {
        expect(readSafeProxy(PROXY_1_5_0, slot(SAFE_L2_1_5_0))).toEqual({
            proxy: true,
            implementation: SAFE_L2_1_5_0,
            known: true,
        });
    });

    it('does not know a Safe 1.5.0 proxy pointed at another implementation', () => {
        expect(readSafeProxy(PROXY_1_5_0, slot(SAFE_1_4_1))).toEqual({
            proxy: true,
            implementation: SAFE_1_4_1,
            known: false,
        });
    });

    it('knows a 1.3.0 or 1.4.1 Safe moved to 1.5.0, which keeps its old proxy code', () => {
        // SafeMigration rewrites slot 0 only: the proxy is the old one, the Safe runs 1.5.0.
        const migrated = { proxy: true, implementation: SAFE_L2_1_5_0, known: true };
        expect(readSafeProxy(PROXY_1_4_1, slot(SAFE_L2_1_5_0))).toEqual(migrated);
        expect(readSafeProxy(PROXY_1_3_0, slot(SAFE_L2_1_5_0))).toEqual(migrated);
    });

    it('does not know a 1.3.0 or 1.4.1 Safe that still runs its old version', () => {
        expect(readSafeProxy(PROXY_1_4_1, slot(SAFE_1_4_1))).toEqual({
            proxy: true,
            implementation: SAFE_1_4_1,
            known: false,
        });
        expect(readSafeProxy(PROXY_1_3_0, slot(SAFE_L2_1_3_0))).toMatchObject({ proxy: true, known: false });
    });

    it('does not take any other code for a Safe proxy, whatever its slot 0 holds', () => {
        // A contract can store Safe's implementation address in its own slot 0, and answer
        // masterCopy() with it, but it can't have the proxy's code.
        const notProxy = { proxy: false, implementation: null, known: false };
        expect(readSafeProxy('0x6080604052', slot(SAFE_L2_1_5_0))).toEqual(notProxy);
        expect(readSafeProxy('0x', slot(SAFE_L2_1_5_0))).toEqual(notProxy);
        expect(readSafeProxy(undefined, undefined)).toEqual(notProxy);
    });

    it('does not know a proxy whose slot 0 could not be read', () => {
        expect(readSafeProxy(PROXY_1_5_0, undefined)).toEqual({ proxy: true, implementation: null, known: false });
    });
});
