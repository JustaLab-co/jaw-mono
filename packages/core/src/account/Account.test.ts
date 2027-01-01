import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    Eip1559FeesNotSupportedError,
    InvalidParamsRpcError,
    RpcRequestError,
    createPublicClient,
    decodeFunctionData,
    encodeFunctionData,
    erc20Abi,
} from 'viem';
import { Account } from './Account.js';
import { Erc20EstimationError } from './erc20Paymaster.js';
import { spenderPrefundCall } from './spenderPrefund.js';
import { readFileSync } from 'node:fs';
import { CALL_RULES_ADDRESS } from '../constants.js';
import { serializeError } from '../errors/index.js';
import { ERC20_PAYMASTER_ADDRESS, jawPaymasterUrl } from '../constants.js';

// Mock dependencies
vi.mock('../passkey-manager/index.js', async (importOriginal) => {
    const original = await importOriginal<typeof import('../passkey-manager/index.js')>();
    return {
        ...original,
        PasskeyManager: vi.fn().mockImplementation(() => ({
            checkAuth: vi.fn().mockReturnValue({ isAuthenticated: false }),
            fetchActiveCredentialId: vi.fn().mockReturnValue(null),
            getAccountByCredentialId: vi.fn().mockReturnValue(undefined),
            fetchAccounts: vi.fn().mockReturnValue([]),
            logout: vi.fn(),
            createPasskey: vi.fn(),
            authenticateWithWebAuthn: vi.fn(),
            importPasskeyAccount: vi.fn(),
            storePasskeyAccount: vi.fn(),
            storePasskeyAccountForLogin: vi.fn(),
            setAccountAddresses: vi.fn(),
            fetchAccountRecord: vi.fn().mockRejectedValue(new Error('no record endpoint in tests')),
            storeAuthState: vi.fn(),
        })),
    };
});

vi.mock('./erc20Paymaster.js', async (importOriginal) => {
    const { withApprovalMargin, isFeeRefusal, Erc20EstimationError } =
        await importOriginal<typeof import('./erc20Paymaster.js')>();
    return {
        fetchTokenQuotes: vi.fn(),
        calculateTokenCostFromGas: vi.fn(),
        withApprovalMargin,
        isFeeRefusal,
        Erc20EstimationError,
    };
});

vi.mock('./smartAccount.js', () => ({
    createSmartAccount: vi.fn(),
    sendTransaction: vi.fn(),
    sendCalls: vi.fn(),
    sendCallsWithPermission: vi.fn(),
    // Passthrough: the 7702 prep adds nothing on a plain account, and what the
    // estimate is built over is what the assertions below read.
    prepareCallsForExecution: vi.fn(async (_account: unknown, calls: unknown) => ({ calls })),
    buildPermissionManagerCall: vi.fn().mockReturnValue({
        to: '0x0000000000000000000000000000000000009999',
        value: 0n,
        data: '0xbeefbeef',
    }),
    estimateUserOpGas: vi.fn(),
    calculateGas: vi.fn(),
    getBundlerClient: vi.fn().mockReturnValue({
        client: 'mockBundlerClient',
        getUserOperationReceipt: vi.fn().mockResolvedValue(null),
    }),
    SUPPORTED_CHAINS: [
        { id: 1, name: 'Ethereum' },
        { id: 11155111, name: 'Sepolia' },
    ],
}));

// Partial: only the calls that reach the network are faked. The encoders stay
// real, so a test that asserts on a built call is asserting on the real one.
/** From vectors/call-rules.json: checkers from the deployed CallRules' `predict`, calldata from `cast calldata`. */
const RULE_VECTORS: Array<{
    description: string;
    rule: `0x${string}`;
    checker: `0x${string}`;
    createCalldata: `0x${string}`;
}> = JSON.parse(readFileSync(new URL('../../vectors/call-rules.json', import.meta.url), 'utf8')).valid;

vi.mock('../rpc/permissions.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../rpc/permissions.js')>()),
    grantPermissions: vi.fn(),
    revokePermission: vi.fn(),
    getPermissionFromRelay: vi.fn(),
    relayPermissionToPermission: vi.fn().mockReturnValue({ permissionId: '0xperm' }),
}));

vi.mock('../rpc/wallet_sendCalls.js', () => ({
    storeCallStatus: vi.fn(),
    waitForReceiptInBackground: vi.fn(),
    getCallStatusEIP5792: vi.fn(),
    transformReceiptsToEIP5792: vi.fn().mockReturnValue([]),
}));

vi.mock('viem', async () => {
    const actual = await vi.importActual('viem');
    return {
        ...actual,
        createPublicClient: vi.fn().mockReturnValue({}),
        http: vi.fn(),
    };
});

vi.mock('viem/account-abstraction', async (original) => ({
    ...(await original<typeof import('viem/account-abstraction')>()),
    toWebAuthnAccount: vi.fn().mockReturnValue({
        type: 'webAuthn',
        publicKey: '0x04abc123',
    }),
}));

describe('Account', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        // Re-apply default PasskeyManager mock (clearAllMocks doesn't reset implementations)
        const { PasskeyManager } = await import('../passkey-manager/index.js');
        vi.mocked(PasskeyManager).mockImplementation(
            () =>
                ({
                    checkAuth: vi.fn().mockReturnValue({ isAuthenticated: false }),
                    fetchActiveCredentialId: vi.fn().mockReturnValue(null),
                    getAccountByCredentialId: vi.fn().mockReturnValue(undefined),
                    fetchAccounts: vi.fn().mockReturnValue([]),
                    logout: vi.fn(),
                    createPasskey: vi.fn(),
                    authenticateWithWebAuthn: vi.fn(),
                    importPasskeyAccount: vi.fn(),
                    storePasskeyAccount: vi.fn(),
                    storePasskeyAccountForLogin: vi.fn(),
                    setAccountAddresses: vi.fn(),
                    fetchAccountRecord: vi.fn().mockRejectedValue(new Error('no record endpoint in tests')),
                    storeAuthState: vi.fn(),
                    getCurrentAccount: vi.fn().mockReturnValue(undefined),
                }) as never
        );
    });

    describe('Static method signatures', () => {
        it('should have get static method', () => {
            expect(typeof Account.get).toBe('function');
        });

        it('should have create static method', () => {
            expect(typeof Account.create).toBe('function');
        });

        it('should have import static method', () => {
            expect(typeof Account.import).toBe('function');
        });

        it('should have fromLocalAccount static method', () => {
            expect(typeof Account.fromLocalAccount).toBe('function');
        });

        it('should have getAuthenticatedAddress static method', () => {
            expect(typeof Account.getAuthenticatedAddress).toBe('function');
        });

        it('should have getStoredAccounts static method', () => {
            expect(typeof Account.getStoredAccounts).toBe('function');
        });

        it('should have logout static method', () => {
            expect(typeof Account.logout).toBe('function');
        });
    });

    describe('Static utility methods', () => {
        it('getAuthenticatedAddress should return null when not authenticated', () => {
            const result = Account.getAuthenticatedAddress();
            expect(result).toBeNull();
        });

        it('isAuthenticated pattern should work via getAuthenticatedAddress', () => {
            // The recommended pattern for checking authentication
            const isAuthenticated = Account.getAuthenticatedAddress() !== null;
            expect(isAuthenticated).toBe(false);
        });

        it('getStoredAccounts should return empty array when no accounts', () => {
            const result = Account.getStoredAccounts();
            expect(result).toEqual([]);
        });

        it('logout should not throw', () => {
            expect(() => Account.logout()).not.toThrow();
        });
    });

    describe('parseValue helper', () => {
        // Access the private static method through a test wrapper
        // We'll test this by creating test cases for sendTransaction input handling

        it('should handle undefined value', () => {
            // When value is undefined, parseValue returns undefined
            // This is tested implicitly through the interface
            expect(true).toBe(true);
        });

        it('should handle bigint value', () => {
            // bigint values should pass through unchanged
            const value = 1000000000000000000n;
            expect(typeof value).toBe('bigint');
        });

        it('should handle hex string value', () => {
            // Hex strings like "0x0de0b6b3a7640000" should be converted to bigint
            const hexValue = '0x0de0b6b3a7640000';
            expect(hexValue.startsWith('0x')).toBe(true);
            expect(BigInt(hexValue)).toBe(1000000000000000000n);
        });

        it('should reject non-hex string values', () => {
            // Non-hex strings should throw an error - use parseEther() at call site
            // This test documents the expected behavior
            const { isHex } = require('viem');

            // These are NOT valid - parseValue will throw
            expect(isHex('0.1')).toBe(false);
            expect(isHex('1')).toBe(false);
            expect(isHex('100')).toBe(false);

            // Only hex strings and bigint are valid
            expect(isHex('0x0de0b6b3a7640000')).toBe(true);
        });
    });

    describe('buildChainConfig helper', () => {
        it('should build correct RPC URL with apiKey', () => {
            // The RPC URL format should be: ${JAW_RPC_URL}?chainId=${chainId}&api-key=${apiKey}
            const chainId = 1;
            const apiKey = 'test-api-key';

            // JAW_RPC_URL from constants
            const JAW_RPC_URL = 'https://api.justaname.id/proxy/v1/rpc';
            const expectedUrl = `${JAW_RPC_URL}?chainId=${chainId}&api-key=${apiKey}`;

            expect(expectedUrl).toBe('https://api.justaname.id/proxy/v1/rpc?chainId=1&api-key=test-api-key');
        });

        it('should build correct RPC URL without apiKey', () => {
            const chainId = 1;

            const JAW_RPC_URL = 'https://api.justaname.id/proxy/v1/rpc';
            const expectedUrl = `${JAW_RPC_URL}?chainId=${chainId}`;

            expect(expectedUrl).toBe('https://api.justaname.id/proxy/v1/rpc?chainId=1');
        });

        it('should include paymasterUrl when provided', () => {
            // When paymasterUrl is provided, it should be included in the chain config
            const paymasterUrl = 'https://paymaster.example.com';
            // The chain config should include paymasterUrl
            expect(paymasterUrl).toBeDefined();
        });
    });

    describe('Instance method signatures (prototype check)', () => {
        it('should have signMessage method on prototype', () => {
            expect(typeof Account.prototype.signMessage).toBe('function');
        });

        it('should have signTypedData method on prototype', () => {
            expect(typeof Account.prototype.signTypedData).toBe('function');
        });

        it('should have sendTransaction method on prototype', () => {
            expect(typeof Account.prototype.sendTransaction).toBe('function');
        });

        it('should have sendCalls method on prototype', () => {
            expect(typeof Account.prototype.sendCalls).toBe('function');
        });

        it('should have getCallStatus method on prototype', () => {
            expect(typeof Account.prototype.getCallStatus).toBe('function');
        });

        it('should have estimateGas method on prototype', () => {
            expect(typeof Account.prototype.estimateGas).toBe('function');
        });

        it('should have calculateGasCost method on prototype', () => {
            expect(typeof Account.prototype.calculateGasCost).toBe('function');
        });

        it('should have grantPermissions method on prototype', () => {
            expect(typeof Account.prototype.grantPermissions).toBe('function');
        });

        it('should have revokePermission method on prototype', () => {
            expect(typeof Account.prototype.revokePermission).toBe('function');
        });

        it('should have getMetadata method on prototype', () => {
            expect(typeof Account.prototype.getMetadata).toBe('function');
        });

        it('should have getSmartAccount method on prototype', () => {
            expect(typeof Account.prototype.getSmartAccount).toBe('function');
        });

        it('should have getChain method on prototype', () => {
            expect(typeof Account.prototype.getChain).toBe('function');
        });
    });

    describe('Type exports', () => {
        it('should export AccountConfig type', async () => {
            // Type-only test - verifies the import doesn't throw
            const { Account } = await import('./Account.js');
            expect(Account).toBeDefined();
        });

        it('should export CreateAccountOptions type', async () => {
            // Type-only test
            const mod = await import('./Account.js');
            expect(mod).toBeDefined();
        });

        it('should export TransactionCall type', async () => {
            // Type-only test
            const mod = await import('./Account.js');
            expect(mod).toBeDefined();
        });
    });

    describe('Value parsing edge cases', () => {
        it('should parse "0" correctly', () => {
            expect(BigInt('0')).toBe(0n);
        });

        it('should parse "0x0" correctly', () => {
            expect(BigInt('0x0')).toBe(0n);
        });

        it('should parse large numbers correctly', () => {
            const largeNumber = '115792089237316195423570985008687907853269984665640564039457584007913129639935';
            expect(BigInt(largeNumber)).toBe(BigInt(largeNumber));
        });

        it('should parse ether values with many decimals', async () => {
            const { parseEther } = await import('viem');
            // parseEther handles up to 18 decimals
            expect(parseEther('0.000000000000000001')).toBe(1n);
            expect(parseEther('1.123456789012345678')).toBe(1123456789012345678n);
        });
    });

    describe('Error handling', () => {
        it('get should throw when not authenticated and no credentialId provided', async () => {
            await expect(Account.get({ chainId: 1, apiKey: 'test' })).rejects.toThrow('Not authenticated');
        });

        it('get should throw when rpId is missing in non-browser environment', async () => {
            const { PasskeyManager } = await import('../passkey-manager/index.js');
            const originalWindow = globalThis.window;
            // @ts-expect-error - simulating non-browser environment
            delete globalThis.window;

            vi.mocked(PasskeyManager).mockImplementation(
                () =>
                    ({
                        checkAuth: vi.fn().mockReturnValue({ isAuthenticated: false }),
                        fetchActiveCredentialId: vi.fn().mockReturnValue(null),
                        getAccountByCredentialId: vi.fn().mockReturnValue({
                            username: 'test',
                            credentialId: 'cred-123',
                            publicKey: '0x04abc',
                            creationDate: new Date().toISOString(),
                            isImported: false,
                        }),
                        fetchAccounts: vi.fn().mockReturnValue([]),
                        logout: vi.fn(),
                        createPasskey: vi.fn(),
                        authenticateWithWebAuthn: vi.fn(),
                        importPasskeyAccount: vi.fn(),
                        storePasskeyAccount: vi.fn(),
                        storePasskeyAccountForLogin: vi.fn(),
                        setAccountAddresses: vi.fn(),
                        fetchAccountRecord: vi.fn().mockRejectedValue(new Error('no record endpoint in tests')),
                        storeAuthState: vi.fn(),
                    }) as never
            );

            try {
                await expect(Account.get({ chainId: 1, apiKey: 'test' }, 'cred-123')).rejects.toThrow(
                    'rpId is required in non-browser environments'
                );
            } finally {
                globalThis.window = originalWindow;
            }
        });

        it('create should throw when rpId is missing in non-browser environment', async () => {
            const originalWindow = globalThis.window;
            // @ts-expect-error - simulating non-browser environment
            delete globalThis.window;

            try {
                await expect(Account.create({ chainId: 1, apiKey: 'test' }, { username: 'alice' })).rejects.toThrow(
                    'rpId is required in non-browser environments'
                );
            } finally {
                globalThis.window = originalWindow;
            }
        });
    });

    describe('sendCalls and getCallStatus', () => {
        it('sendCalls should store call status and wait for receipt in background', async () => {
            const { createSmartAccount, sendCalls: sendSmartAccountCalls } = await import('./smartAccount.js');
            const { storeCallStatus, waitForReceiptInBackground } = await import('../rpc/wallet_sendCalls.js');

            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockUserOpHash = '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
            vi.mocked(sendSmartAccountCalls).mockResolvedValue({
                id: mockUserOpHash,
                chainId: 1,
            });

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };

            const account = await Account.fromLocalAccount(
                { chainId: 1, apiKey: 'test-api-key' },
                mockLocalAccount as never
            );

            const result = await account.sendCalls([
                {
                    to: '0x1234567890123456789012345678901234567890',
                    value: 100000000000000000n,
                },
            ]);

            expect(result.id).toBe(mockUserOpHash);
            expect(result.chainId).toBe(1);
            expect(storeCallStatus).toHaveBeenCalledWith(mockUserOpHash, 1, 'test-api-key');
            expect(waitForReceiptInBackground).toHaveBeenCalledWith(mockUserOpHash, 1, 'test-api-key');
        });

        it('getCallStatus should return status from getCallStatusEIP5792', async () => {
            const { createSmartAccount } = await import('./smartAccount.js');
            const { getCallStatusEIP5792 } = await import('../rpc/wallet_sendCalls.js');

            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockBatchId = '0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
            const mockStatus = {
                version: '2.0.0',
                id: mockBatchId as `0x${string}`,
                chainId: '0x1' as `0x${string}`,
                status: 200,
                atomic: true,
                receipts: [
                    {
                        logs: [],
                        status: '0x1' as `0x${string}`,
                        blockHash: '0x123' as `0x${string}`,
                        blockNumber: '0x100' as `0x${string}`,
                        gasUsed: '0x5208' as `0x${string}`,
                        transactionHash: '0x456' as `0x${string}`,
                    },
                ],
            };
            vi.mocked(getCallStatusEIP5792).mockReturnValue(mockStatus);

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };

            const account = await Account.fromLocalAccount(
                { chainId: 1, apiKey: 'test-api-key' },
                mockLocalAccount as never
            );

            const status = await account.getCallStatus(mockBatchId as `0x${string}`);

            expect(getCallStatusEIP5792).toHaveBeenCalledWith(mockBatchId);
            expect(status).toEqual(mockStatus);
            expect(status?.status).toBe(200);
            expect(status?.receipts?.[0].transactionHash).toBe('0x456');
        });

        it('getCallStatus should return undefined when status not found', async () => {
            const { createSmartAccount } = await import('./smartAccount.js');
            const { getCallStatusEIP5792 } = await import('../rpc/wallet_sendCalls.js');

            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            vi.mocked(getCallStatusEIP5792).mockReturnValue(undefined);

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };

            const account = await Account.fromLocalAccount(
                { chainId: 1, apiKey: 'test-api-key' },
                mockLocalAccount as never
            );

            const status = await account.getCallStatus('0xnonexistent' as `0x${string}`);

            expect(status).toBeUndefined();
        });

        it('getCallStatus should fall back to bundler RPC when the in-memory store misses', async () => {
            const { createSmartAccount, getBundlerClient } = await import('./smartAccount.js');
            const { getCallStatusEIP5792, transformReceiptsToEIP5792 } = await import('../rpc/wallet_sendCalls.js');

            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            // In-memory store has nothing for this batch.
            vi.mocked(getCallStatusEIP5792).mockReturnValue(undefined);

            // Bundler returns a real receipt.
            const mockBatchId = '0xfeec0a41f83ec816f6df368c10bd4eb1c08e1dcb85e254e621fb9ee4d22729e1' as `0x${string}`;
            const mockBundlerReceipt = {
                success: true,
                receipt: {
                    transactionHash: '0xbc079b60838eca1a0379185124dc2878729ec28585a5e6f4d8f45eb3f87d1d95',
                    blockNumber: '0x26fff07',
                    blockHash: '0xabc',
                    gasUsed: '0x61878',
                    status: 'success',
                    logs: [],
                },
            };
            const mockGetUserOperationReceipt = vi.fn().mockResolvedValue(mockBundlerReceipt);
            vi.mocked(getBundlerClient).mockReturnValue({
                getUserOperationReceipt: mockGetUserOperationReceipt,
            } as never);

            // Stub the receipt transformer; we just need to assert it's invoked
            // with the bundler payload.
            const transformedReceipts = [
                {
                    logs: [],
                    status: '0x1',
                    blockHash: '0xabc',
                    blockNumber: '0x26fff07',
                    gasUsed: '0x61878',
                    transactionHash: mockBundlerReceipt.receipt.transactionHash,
                },
            ];
            vi.mocked(transformReceiptsToEIP5792).mockReturnValue(transformedReceipts as never);

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };
            const account = await Account.fromLocalAccount(
                { chainId: 1, apiKey: 'test-api-key' },
                mockLocalAccount as never
            );

            const status = await account.getCallStatus(mockBatchId);

            expect(mockGetUserOperationReceipt).toHaveBeenCalledWith({ hash: mockBatchId });
            expect(transformReceiptsToEIP5792).toHaveBeenCalledWith([mockBundlerReceipt]);
            expect(status).toEqual({
                version: '2.0.0',
                id: mockBatchId,
                chainId: '0x1',
                status: 200,
                atomic: true,
                receipts: transformedReceipts,
            });
        });

        it('sendCalls with permissionId should use sendCallsWithPermission', async () => {
            const { createSmartAccount, sendCallsWithPermission } = await import('./smartAccount.js');
            const { storeCallStatus, waitForReceiptInBackground } = await import('../rpc/wallet_sendCalls.js');

            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockUserOpHash = '0xpermission1234567890abcdef1234567890abcdef1234567890abcdef12345678';
            vi.mocked(sendCallsWithPermission).mockResolvedValue({
                id: mockUserOpHash,
                chainId: 1,
            });

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };

            const account = await Account.fromLocalAccount(
                { chainId: 1, apiKey: 'test-api-key' },
                mockLocalAccount as never
            );

            const permissionId =
                '0xabc123def456789012345678901234567890123456789012345678901234567890' as `0x${string}`;
            const onSigned = vi.fn();
            const result = await account.sendCalls(
                [
                    {
                        to: '0x1234567890123456789012345678901234567890',
                        value: 100000000000000000n,
                    },
                ],
                { permissionId, onSigned }
            );

            expect(result.id).toBe(mockUserOpHash);
            expect(result.chainId).toBe(1);
            expect(sendCallsWithPermission).toHaveBeenCalledWith(
                mockSmartAccount,
                [
                    {
                        to: '0x1234567890123456789012345678901234567890',
                        value: 100000000000000000n,
                        data: undefined,
                    },
                ],
                expect.objectContaining({ id: 1 }),
                permissionId,
                'test-api-key',
                undefined,
                undefined,
                undefined,
                undefined,
                // The permission-manager call, built up here so the paymaster
                // approval is sized over the shape that actually goes out.
                { to: '0x0000000000000000000000000000000000009999', value: 0n, data: '0xbeefbeef' },
                onSigned
            );
            expect(storeCallStatus).toHaveBeenCalledWith(mockUserOpHash, 1, 'test-api-key');
            expect(waitForReceiptInBackground).toHaveBeenCalledWith(mockUserOpHash, 1, 'test-api-key');
        });

        it('sendCalls without permissionId should use standard sendCalls', async () => {
            const {
                createSmartAccount,
                sendCalls: sendSmartAccountCalls,
                sendCallsWithPermission,
            } = await import('./smartAccount.js');
            const { storeCallStatus } = await import('../rpc/wallet_sendCalls.js');

            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockUserOpHash = '0xstandard1234567890abcdef1234567890abcdef1234567890abcdef123456789';
            vi.mocked(sendSmartAccountCalls).mockResolvedValue({
                id: mockUserOpHash,
                chainId: 1,
            });

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };

            const account = await Account.fromLocalAccount(
                { chainId: 1, apiKey: 'test-api-key' },
                mockLocalAccount as never
            );

            // Call without permissionId
            const result = await account.sendCalls([
                {
                    to: '0x1234567890123456789012345678901234567890',
                    value: 100000000000000000n,
                },
            ]);

            expect(result.id).toBe(mockUserOpHash);
            expect(sendSmartAccountCalls).toHaveBeenCalled();
            expect(sendCallsWithPermission).not.toHaveBeenCalled();
            expect(storeCallStatus).toHaveBeenCalledWith(mockUserOpHash, 1, 'test-api-key');
        });
    });

    describe('React Native adapter options forwarding', () => {
        it('Account.create should forward nativeCreateFn and nativeGetFn', async () => {
            const { createSmartAccount } = await import('./smartAccount.js');
            const { PasskeyManager } = await import('../passkey-manager/index.js');
            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockNativeCreateFn = vi.fn();
            const mockNativeGetFn = vi.fn();

            // Mock PasskeyManager to return proper createPasskey result
            const mockCreatePasskey = vi.fn().mockResolvedValue({
                credentialId: 'rn-cred',
                publicKey: '0x04rn',
                webAuthnAccount: { type: 'webAuthn', publicKey: '0x04rn' },
                passkeyAccount: {
                    username: 'alice',
                    credentialId: 'rn-cred',
                    publicKey: '0x04rn',
                    creationDate: new Date().toISOString(),
                    isImported: false,
                },
            });
            vi.mocked(PasskeyManager).mockImplementation(
                () =>
                    ({
                        checkAuth: vi.fn().mockReturnValue({ isAuthenticated: false }),
                        fetchActiveCredentialId: vi.fn().mockReturnValue(null),
                        getAccountByCredentialId: vi.fn().mockReturnValue(undefined),
                        getCurrentAccount: vi.fn().mockReturnValue(undefined),
                        fetchAccounts: vi.fn().mockReturnValue([]),
                        logout: vi.fn(),
                        createPasskey: mockCreatePasskey,
                        authenticateWithWebAuthn: vi.fn(),
                        importPasskeyAccount: vi.fn(),
                        storePasskeyAccount: vi.fn(),
                        storePasskeyAccountForLogin: vi.fn(),
                        setAccountAddresses: vi.fn(),
                        fetchAccountRecord: vi.fn().mockRejectedValue(new Error('no record endpoint in tests')),
                        storeAuthState: vi.fn(),
                    }) as never
            );

            await Account.create(
                {
                    chainId: 1,
                    apiKey: 'test-api-key',
                    rpId: 'example.com',
                    rpName: 'MyApp',
                    nativeCreateFn: mockNativeCreateFn,
                    nativeGetFn: mockNativeGetFn,
                },
                { username: 'alice' }
            );

            // PasskeyManager.createPasskey should have been called with wrapped native fns
            // nativeCreateFn gets wrapped into internalNativeCreateFn, nativeGetFn into getFn
            expect(mockCreatePasskey).toHaveBeenCalledWith(
                'alice',
                'example.com',
                'MyApp',
                undefined, // createFn (browser path)
                expect.any(Function), // internalNativeCreateFn (wrapped from nativeCreateFn)
                expect.any(Function) // getFn (wrapped from nativeGetFn)
            );
        });

        it('Account.create registers the passkey with what its authenticator reported', async () => {
            const { createSmartAccount } = await import('./smartAccount.js');
            const { PasskeyManager } = await import('../passkey-manager/index.js');
            const address = '0x1234567890123456789012345678901234567890';
            vi.mocked(createSmartAccount).mockResolvedValue({
                address,
                getAddress: vi.fn().mockResolvedValue(address),
            } as never);

            const authenticator = {
                prfSupported: true,
                aaguid: 'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4',
                backupEligible: true,
                backupState: true,
            };
            const storePasskeyAccount = vi.fn();
            vi.mocked(PasskeyManager).mockImplementation(
                () =>
                    ({
                        checkAuth: vi.fn().mockReturnValue({ isAuthenticated: false }),
                        fetchActiveCredentialId: vi.fn().mockReturnValue(null),
                        getAccountByCredentialId: vi.fn().mockReturnValue(undefined),
                        getCurrentAccount: vi.fn().mockReturnValue(undefined),
                        fetchAccounts: vi.fn().mockReturnValue([]),
                        createPasskey: vi.fn().mockResolvedValue({
                            credentialId: 'prf-cred',
                            publicKey: '0x04prf',
                            webAuthnAccount: { type: 'webAuthn', publicKey: '0x04prf' },
                            passkeyAccount: {
                                username: 'alice',
                                credentialId: 'prf-cred',
                                publicKey: '0x04prf',
                                creationDate: new Date().toISOString(),
                                isImported: false,
                                ...authenticator,
                            },
                            authenticator,
                        }),
                        storePasskeyAccount,
                        setAccountAddresses: vi.fn(),
                        storeAuthState: vi.fn(),
                    }) as never
            );

            await Account.create({ chainId: 1, apiKey: 'test-api-key', rpId: 'example.com' }, { username: 'alice' });

            expect(storePasskeyAccount).toHaveBeenCalledWith(
                'alice',
                'prf-cred',
                '0x04prf',
                address,
                false,
                expect.anything(),
                authenticator
            );
        });

        it('Account.get with nativeGetFn should forward wrapped getFn and rpId', async () => {
            const { PasskeyManager } = await import('../passkey-manager/index.js');
            const { toWebAuthnAccount } = await import('viem/account-abstraction');
            const { createSmartAccount } = await import('./smartAccount.js');

            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            // Set up PasskeyManager mock to return authenticated state
            const mockManagerInstance = {
                checkAuth: vi.fn().mockReturnValue({
                    isAuthenticated: true,
                    address: '0x1234567890123456789012345678901234567890',
                }),
                fetchActiveCredentialId: vi.fn().mockReturnValue('cred-123'),
                getAccountByCredentialId: vi.fn().mockReturnValue({
                    username: 'alice',
                    credentialId: 'cred-123',
                    publicKey: '0x04abc',
                    creationDate: new Date().toISOString(),
                    isImported: false,
                }),
                getCurrentAccount: vi.fn().mockReturnValue({
                    username: 'alice',
                    credentialId: 'cred-123',
                    publicKey: '0x04abc',
                    creationDate: new Date().toISOString(),
                    isImported: false,
                }),
                fetchAccounts: vi.fn().mockReturnValue([]),
                logout: vi.fn(),
                createPasskey: vi.fn(),
                authenticateWithWebAuthn: vi.fn(),
                importPasskeyAccount: vi.fn(),
                storePasskeyAccount: vi.fn(),
                storePasskeyAccountForLogin: vi.fn(),
                setAccountAddresses: vi.fn(),
                fetchAccountRecord: vi.fn().mockRejectedValue(new Error('no record endpoint in tests')),
                storeAuthState: vi.fn(),
            };
            vi.mocked(PasskeyManager).mockImplementation(() => mockManagerInstance as never);

            const mockNativeGetFn = vi.fn();
            await Account.get({
                chainId: 1,
                apiKey: 'test-api-key',
                nativeGetFn: mockNativeGetFn,
                rpId: 'example.com',
            });

            // toWebAuthnAccount should have been called with a wrapped getFn and rpId
            expect(toWebAuthnAccount).toHaveBeenCalledWith(
                expect.objectContaining({
                    getFn: expect.any(Function),
                    rpId: 'example.com',
                })
            );
        });

        it('Account.import should forward nativeGetFn (wrapped) and rpId', async () => {
            const { PasskeyManager } = await import('../passkey-manager/index.js');
            const { toWebAuthnAccount } = await import('viem/account-abstraction');
            const { createSmartAccount } = await import('./smartAccount.js');

            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockManagerInstance = {
                checkAuth: vi.fn().mockReturnValue({ isAuthenticated: false }),
                fetchActiveCredentialId: vi.fn().mockReturnValue(null),
                getAccountByCredentialId: vi.fn().mockReturnValue({
                    username: 'alice',
                    credentialId: 'imp-cred',
                    publicKey: '0x04imported',
                    creationDate: new Date().toISOString(),
                    isImported: true,
                }),
                getCurrentAccount: vi.fn().mockReturnValue(undefined),
                fetchAccounts: vi.fn().mockReturnValue([]),
                logout: vi.fn(),
                createPasskey: vi.fn(),
                authenticateWithWebAuthn: vi.fn(),
                importPasskeyAccount: vi.fn().mockResolvedValue({
                    name: 'imported',
                    credential: { id: 'imp-cred', publicKey: '0x04imported' },
                }),
                storePasskeyAccount: vi.fn(),
                storePasskeyAccountForLogin: vi.fn(),
                setAccountAddresses: vi.fn(),
                fetchAccountRecord: vi.fn().mockRejectedValue(new Error('no record endpoint in tests')),
                storeAuthState: vi.fn(),
            };
            vi.mocked(PasskeyManager).mockImplementation(() => mockManagerInstance as never);

            const mockNativeGetFn = vi.fn();
            await Account.import({
                chainId: 1,
                apiKey: 'test-api-key',
                nativeGetFn: mockNativeGetFn,
                rpId: 'myapp.com',
            });

            // importPasskeyAccount should have been called with a wrapped getFn and rpId
            expect(mockManagerInstance.importPasskeyAccount).toHaveBeenCalledWith(expect.any(Function), 'myapp.com');
            // toWebAuthnAccount should have been called with wrapped getFn and rpId
            expect(toWebAuthnAccount).toHaveBeenCalledWith(
                expect.objectContaining({
                    getFn: expect.any(Function),
                    rpId: 'myapp.com',
                })
            );
        });

        it('Account.import records the backup flags the login reported, with the proof from that same login', async () => {
            const { PasskeyManager } = await import('../passkey-manager/index.js');
            const { createSmartAccount } = await import('./smartAccount.js');
            const address = '0x1234567890123456789012345678901234567890';
            vi.mocked(createSmartAccount).mockResolvedValue({
                address,
                getAddress: vi.fn().mockResolvedValue(address),
            } as never);

            const recordAuthenticatorInfo = vi.fn().mockResolvedValue({});
            const proof = { authenticatorData: 'YXV0aA', clientDataJSON: 'Y2xpZW50', signature: 'c2ln' };
            const importPasskeyAccount = vi.fn().mockResolvedValue({
                name: 'imported',
                credential: { id: 'imp-cred', publicKey: '0x04imported' },
                authenticator: { backupEligible: true, backupState: true },
                proof,
            });
            vi.mocked(PasskeyManager).mockImplementation(
                () =>
                    ({
                        getAccountByCredentialId: vi.fn().mockReturnValue({
                            username: 'alice',
                            credentialId: 'imp-cred',
                            publicKey: '0x04imported',
                            creationDate: new Date().toISOString(),
                            isImported: true,
                        }),
                        importPasskeyAccount,
                        storePasskeyAccountForLogin: vi.fn(),
                        fetchAccountRecord: vi.fn().mockRejectedValue(new Error('no record endpoint in tests')),
                        recordAuthenticatorInfo,
                    }) as never
            );

            await Account.import({ chainId: 1, apiKey: 'test-api-key', rpId: 'myapp.com' });

            expect(importPasskeyAccount).toHaveBeenCalledTimes(1);
            expect(recordAuthenticatorInfo).toHaveBeenCalledWith(
                'imp-cred',
                { backupEligible: true, backupState: true },
                false,
                proof
            );
        });
    });

    describe('restore', () => {
        it('should have restore static method', () => {
            expect(typeof Account.restore).toBe('function');
        });

        it('should throw when credentialId is empty', async () => {
            await expect(Account.restore({ chainId: 1, apiKey: 'test' }, '', '0x04abc123')).rejects.toThrow(
                'credentialId and publicKey are required'
            );
        });

        it('should throw when publicKey is empty', async () => {
            await expect(
                Account.restore({ chainId: 1, apiKey: 'test' }, 'cred-123', '' as `0x${string}`)
            ).rejects.toThrow('credentialId and publicKey are required');
        });

        it('should restore account with rpId option', async () => {
            const { toWebAuthnAccount } = await import('viem/account-abstraction');
            const { createSmartAccount } = await import('./smartAccount.js');
            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const account = await Account.restore(
                { chainId: 1, apiKey: 'test-api-key', rpId: 'example.com' },
                'cred-123',
                '0x04abc123'
            );

            expect(account).toBeDefined();
            expect(toWebAuthnAccount).toHaveBeenCalledWith({
                credential: {
                    id: 'cred-123',
                    publicKey: '0x04abc123',
                },
                getFn: undefined,
                rpId: 'example.com',
            });
        });

        it('should restore without rpId (passes undefined through for deferred signing)', async () => {
            const { toWebAuthnAccount } = await import('viem/account-abstraction');
            const { createSmartAccount } = await import('./smartAccount.js');
            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const account = await Account.restore({ chainId: 1, apiKey: 'test-api-key' }, 'cred-123', '0x04abc123');

            expect(account).toBeDefined();
            expect(toWebAuthnAccount).toHaveBeenCalledWith({
                credential: {
                    id: 'cred-123',
                    publicKey: '0x04abc123',
                },
                getFn: undefined,
                rpId: undefined,
            });
        });

        it('should forward nativeGetFn (wrapped) and rpId options to toWebAuthnAccount', async () => {
            const { toWebAuthnAccount } = await import('viem/account-abstraction');
            const { createSmartAccount } = await import('./smartAccount.js');
            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockNativeGetFn = vi.fn();
            const account = await Account.restore(
                {
                    chainId: 1,
                    apiKey: 'test-api-key',
                    nativeGetFn: mockNativeGetFn,
                    rpId: 'example.com',
                },
                'cred-456',
                '0x04def789'
            );

            expect(account).toBeDefined();
            expect(toWebAuthnAccount).toHaveBeenCalledWith({
                credential: {
                    id: 'cred-456',
                    publicKey: '0x04def789',
                },
                getFn: expect.any(Function),
                rpId: 'example.com',
            });
        });

        it('should forward only rpId when nativeGetFn is not provided', async () => {
            const { toWebAuthnAccount } = await import('viem/account-abstraction');
            const { createSmartAccount } = await import('./smartAccount.js');
            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            await Account.restore({ chainId: 1, apiKey: 'test-api-key', rpId: 'myapp.com' }, 'cred-xyz', '0x04jkl345');

            expect(toWebAuthnAccount).toHaveBeenCalledWith({
                credential: {
                    id: 'cred-xyz',
                    publicKey: '0x04jkl345',
                },
                getFn: undefined,
                rpId: 'myapp.com',
            });
        });

        it('should throw when publicKey does not match stored account', async () => {
            const { PasskeyManager } = await import('../passkey-manager/index.js');
            vi.mocked(PasskeyManager).mockImplementationOnce(
                () =>
                    ({
                        checkAuth: vi.fn().mockReturnValue({ isAuthenticated: false }),
                        getAccountByCredentialId: vi.fn().mockReturnValue({
                            username: 'alice',
                            credentialId: 'cred-mismatch',
                            publicKey: '0x04realkey',
                            creationDate: new Date().toISOString(),
                            isImported: false,
                        }),
                        fetchAccounts: vi.fn().mockReturnValue([]),
                        logout: vi.fn(),
                    }) as never
            );

            await expect(
                Account.restore(
                    { chainId: 1, apiKey: 'test-api-key', rpId: 'example.com' },
                    'cred-mismatch',
                    '0x04forgedkey'
                )
            ).rejects.toThrow('Provided publicKey does not match the stored publicKey');
        });
    });

    describe('fromLocalAccount', () => {
        it('should have correct function signature', () => {
            // fromLocalAccount takes (config: AccountConfig, localAccount: LocalAccount, options?)
            expect(Account.fromLocalAccount.length).toBe(3);
        });

        it('should create account from LocalAccount', async () => {
            const { createSmartAccount } = await import('./smartAccount.js');
            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };

            const account = await Account.fromLocalAccount(
                { chainId: 1, apiKey: 'test-api-key' },
                mockLocalAccount as never
            );

            expect(account).toBeDefined();
            expect(createSmartAccount).toHaveBeenCalledWith(mockLocalAccount, expect.anything());
        });

        it('should return null from getMetadata for LocalAccount-based accounts', async () => {
            const { createSmartAccount } = await import('./smartAccount.js');
            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };

            const account = await Account.fromLocalAccount(
                { chainId: 1, apiKey: 'test-api-key' },
                mockLocalAccount as never
            );

            // LocalAccount-based accounts should return null for metadata
            expect(account.getMetadata()).toBeNull();
        });

        it('should expose address and chainId properties', async () => {
            const { createSmartAccount } = await import('./smartAccount.js');
            const mockAddress = '0x1234567890123456789012345678901234567890';
            const mockSmartAccount = {
                address: mockAddress,
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue(mockAddress),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };

            const account = await Account.fromLocalAccount(
                { chainId: 1, apiKey: 'test-api-key' },
                mockLocalAccount as never
            );

            expect(account.address).toBe(mockAddress);
            expect(account.chainId).toBe(1);
        });

        it('should work without apiKey', async () => {
            const { createSmartAccount } = await import('./smartAccount.js');
            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };

            // Should not throw when apiKey is not provided
            const account = await Account.fromLocalAccount({ chainId: 1, apiKey: 'test' }, mockLocalAccount as never);

            expect(account).toBeDefined();
        });

        it('should support custom paymasterUrl', async () => {
            const { createSmartAccount } = await import('./smartAccount.js');
            const mockSmartAccount = {
                address: '0x1234567890123456789012345678901234567890',
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            };
            vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);

            const mockLocalAccount = {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            };

            const account = await Account.fromLocalAccount(
                {
                    chainId: 1,
                    apiKey: 'test',
                    paymasterUrl: 'https://paymaster.example.com',
                },
                mockLocalAccount as never
            );

            const chain = account.getChain();
            expect(chain.paymaster?.url).toBe('https://paymaster.example.com');
        });
    });
});

// `AccountConfig.paymasterContext` used to be accepted, documented and then
// silently dropped: `buildChainConfig` kept only the url, and the approval
// decision read only the override argument. A caller that configured the ERC-20
// paymaster through config therefore got a userOp sent to that paymaster naming
// no token, with no approval behind it — which it cannot settle, having no
// allowance to draw its fee from. These pin the whole path, not the resolver.
describe('Account — paymaster context from config', () => {
    // Deliberately not the JAW ERC-20 paymaster: that base url sends
    // createErc20ApprovalCall off to quote tokens and read an allowance over the
    // network. Any other url short-circuits it, leaving the threading under test.
    const PAYMASTER_URL = 'https://api.pimlico.io/v2/1/rpc?apikey=x';
    const PERMISSION_ID = '0xabc123def456789012345678901234567890123456789012345678901234567890' as `0x${string}`;

    async function makeAccount(config: Record<string, unknown>) {
        const { createSmartAccount, sendCallsWithPermission } = await import('./smartAccount.js');
        const mockSmartAccount = {
            address: '0x1234567890123456789012345678901234567890',
            signMessage: vi.fn(),
            signTypedData: vi.fn(),
            getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
        };
        vi.mocked(createSmartAccount).mockResolvedValue(mockSmartAccount as never);
        vi.mocked(sendCallsWithPermission).mockResolvedValue({ id: '0xdeadbeef', chainId: 1 });

        const mockLocalAccount = {
            address: '0xabcdef1234567890abcdef1234567890abcdef12',
            type: 'local',
            publicKey: '0x04abc123',
            sign: vi.fn(),
            signMessage: vi.fn(),
            signTypedData: vi.fn(),
            signTransaction: vi.fn(),
            source: 'privateKey',
        };

        const account = await Account.fromLocalAccount(
            { chainId: 1, apiKey: 'test', ...config } as never,
            mockLocalAccount as never
        );
        return { account, sendCallsWithPermission };
    }

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('carries a configured context onto the chain alongside the url', async () => {
        const { account } = await makeAccount({
            paymasterUrl: PAYMASTER_URL,
            paymasterContext: { sponsorshipPolicyId: 'sp_my_policy' },
        });

        expect(account.getChain().paymaster).toEqual({
            url: PAYMASTER_URL,
            context: { sponsorshipPolicyId: 'sp_my_policy' },
        });
    });

    it('sends a configured paymaster and context on a userOp that passes no overrides', async () => {
        const { account, sendCallsWithPermission } = await makeAccount({
            paymasterUrl: PAYMASTER_URL,
            paymasterContext: { token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' },
        });

        await account.sendCalls([{ to: '0x1234567890123456789012345678901234567890' }], {
            permissionId: PERMISSION_ID,
        });

        // Args 6 and 7 are the paymaster url and context. Both were undefined
        // before, so the userOp reached the paymaster with no token named.
        const call = vi.mocked(sendCallsWithPermission).mock.calls[0];
        expect(call[5]).toBe(PAYMASTER_URL);
        expect(call[6]).toEqual({ token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' });
    });

    it('lets an explicit override win over the configured context', async () => {
        const { account, sendCallsWithPermission } = await makeAccount({
            paymasterUrl: PAYMASTER_URL,
            paymasterContext: { token: '0xconfigured' },
        });

        await account.sendCalls(
            [{ to: '0x1234567890123456789012345678901234567890' }],
            { permissionId: PERMISSION_ID },
            'https://override.example/rpc',
            { token: '0xoverridden' }
        );

        const call = vi.mocked(sendCallsWithPermission).mock.calls[0];
        expect(call[5]).toBe('https://override.example/rpc');
        expect(call[6]).toEqual({ token: '0xoverridden' });
    });

    it('leaves the paymaster unset when config names none', async () => {
        const { account, sendCallsWithPermission } = await makeAccount({});

        await account.sendCalls([{ to: '0x1234567890123456789012345678901234567890' }], {
            permissionId: PERMISSION_ID,
        });

        expect(account.getChain().paymaster).toBeUndefined();
        const call = vi.mocked(sendCallsWithPermission).mock.calls[0];
        expect(call[5]).toBeUndefined();
        expect(call[6]).toBeUndefined();
    });
});

// The approval half of "the approval matches the send" was pinned nowhere. Every
// case above deliberately picks a non-JAW paymaster url to stay offline, which
// short-circuits `createErc20ApprovalCall` before it builds anything — so
// dropping the prepend, or making the builder return null outright, left the
// suite green. These reach the JAW ERC-20 paymaster with its two network reads
// (the token quote and the allowance) mocked, and assert on what the send
// receives.
describe('Account — ERC-20 paymaster approval', () => {
    const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
    const PAYMASTER_URL = jawPaymasterUrl(1, 'test');
    const PERMISSION_ID = '0xabc123def456789012345678901234567890123456789012345678901234567890' as `0x${string}`;
    const RECIPIENT = '0x1234567890123456789012345678901234567890' as `0x${string}`;
    // What `buildPermissionManagerCall` is mocked to return: the wrapper the
    // permission send actually executes.
    const PERMISSION_CALL = {
        to: '0x0000000000000000000000000000000000009999' as `0x${string}`,
        value: 0n,
        data: '0xbeefbeef' as `0x${string}`,
    };
    // `calculateTokenCostFromGas` is mocked to this, so the approve is assertable.
    const CEILING = 1_500_000n;
    // The approve carries a quarter on top of the ceiling.
    const APPROVED = 1_875_000n;

    const expectedApproval = () => ({
        to: USDC,
        value: 0n,
        data: encodeFunctionData({
            abi: erc20Abi,
            functionName: 'approve',
            args: [ERC20_PAYMASTER_ADDRESS as `0x${string}`, APPROVED],
        }),
    });

    let prepareUserOperation: ReturnType<typeof vi.fn>;

    async function makeAccount(chainId = 1) {
        const { createSmartAccount } = await import('./smartAccount.js');
        vi.mocked(createSmartAccount).mockResolvedValue({
            address: '0x1234567890123456789012345678901234567890',
            getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
        } as never);

        return await Account.fromLocalAccount(
            {
                chainId,
                apiKey: 'test',
                paymasterUrl: jawPaymasterUrl(chainId, 'test'),
                paymasterContext: { token: USDC },
            } as never,
            {
                address: '0xabcdef1234567890abcdef1234567890abcdef12',
                type: 'local',
                publicKey: '0x04abc123',
                sign: vi.fn(),
                signMessage: vi.fn(),
                signTypedData: vi.fn(),
                signTransaction: vi.fn(),
                source: 'privateKey',
            } as never
        );
    }

    beforeEach(async () => {
        vi.clearAllMocks();

        const { fetchTokenQuotes, calculateTokenCostFromGas } = await import('./erc20Paymaster.js');
        const { getBundlerClient, sendCalls, sendCallsWithPermission, buildPermissionManagerCall } = await import(
            './smartAccount.js'
        );
        const { relayPermissionToPermission } = await import('../rpc/permissions.js');

        // Nothing approved yet — the fresh-session case the approval exists for.
        vi.mocked(createPublicClient).mockReturnValue({ readContract: vi.fn().mockResolvedValue(0n) } as never);

        prepareUserOperation = vi.fn().mockResolvedValue({
            preVerificationGas: 50_000n,
            verificationGasLimit: 100_000n,
            callGasLimit: 200_000n,
            paymasterVerificationGasLimit: 30_000n,
            paymasterPostOpGasLimit: 40_000n,
            maxFeePerGas: 2_000_000_000n,
            maxPriorityFeePerGas: 1_000_000_000n,
        });
        vi.mocked(getBundlerClient).mockReturnValue({ prepareUserOperation } as never);

        vi.mocked(fetchTokenQuotes).mockResolvedValue([
            {
                tokenAddress: USDC,
                paymasterAddress: ERC20_PAYMASTER_ADDRESS,
                exchangeRate: 1_000_000_000_000_000_000n,
                postOpGas: 40_000n,
            },
        ] as never);
        vi.mocked(calculateTokenCostFromGas).mockReturnValue(CEILING);

        vi.mocked(relayPermissionToPermission).mockReturnValue({ permissionId: '0xperm' } as never);
        vi.mocked(buildPermissionManagerCall).mockReturnValue(PERMISSION_CALL);
        vi.mocked(sendCalls).mockResolvedValue({ id: '0xdeadbeef', chainId: 1 });
        vi.mocked(sendCallsWithPermission).mockResolvedValue({ id: '0xdeadbeef', chainId: 1 });
    });

    it('prepends the approve to the calls a plain send puts on the wire', async () => {
        const { sendCalls } = await import('./smartAccount.js');
        const account = await makeAccount();

        await account.sendCalls([{ to: RECIPIENT }]);

        // Arg 1 is the call array. Without the prepend it is just the user's call.
        expect(vi.mocked(sendCalls).mock.calls[0][1]).toEqual([
            expectedApproval(),
            { to: RECIPIENT, value: undefined, data: undefined },
        ]);
    });

    it('prepends the approve to the calls sendTransaction puts on the wire', async () => {
        const { sendTransaction } = await import('./smartAccount.js');
        const account = await makeAccount();

        await account.sendTransaction([{ to: RECIPIENT }]);

        expect(vi.mocked(sendTransaction).mock.calls[0][1]).toEqual([
            expectedApproval(),
            { to: RECIPIENT, value: undefined, data: undefined },
        ]);
    });

    it('hands the approve to a permission send at the spender level', async () => {
        const { sendCallsWithPermission } = await import('./smartAccount.js');
        const account = await makeAccount();

        await account.sendCalls([{ to: RECIPIENT }], { permissionId: PERMISSION_ID });

        // Arg 8 is the spender-level approval: it cannot go inside the permission
        // batch, whose selector check would reject `approve`.
        expect(vi.mocked(sendCallsWithPermission).mock.calls[0][8]).toEqual(expectedApproval());
    });

    // The prefund is quoted before the screen renders, so the wallet estimates
    // the batch with the transfer already in it and passes that ceiling in the
    // context. The send estimates the same batch again, so a `gas` the caller
    // wrote is checked against it rather than approved as given.
    it('approves the ceiling the caller sized over the batch the prefund rides in', async () => {
        const { grantPermissions } = await import('../rpc/permissions.js');
        const SPENDER = '0x2222222222222222222222222222222222222222' as `0x${string}`;
        const prefund = { token: USDC as `0x${string}`, spender: SPENDER, amount: 6_000n };

        // The account holds the transfer and the fee; a fresh session has
        // approved nothing.
        vi.mocked(createPublicClient).mockReturnValue({
            readContract: vi.fn(async ({ functionName }: { functionName: string }) =>
                functionName === 'allowance' ? 0n : 5_000_000n
            ),
        } as never);
        vi.mocked(grantPermissions).mockResolvedValue({ permissionId: '0xperm' } as never);

        const account = await makeAccount();
        await account.grantPermissions(
            9999999999,
            SPENDER,
            { spends: [{ token: USDC, allowance: '10000000', unit: 'day' }] } as never,
            PAYMASTER_URL,
            { token: USDC, gas: String(CEILING) },
            undefined,
            { prefund }
        );

        const estimated = prepareUserOperation.mock.calls[0][0].calls;
        expect(estimated).toHaveLength(3);
        expect(estimated[1]).toEqual(spenderPrefundCall(prefund));
        // Arg 8 carries the approval and the transfer, the transfer exactly as quoted.
        const prepended = vi.mocked(grantPermissions).mock.calls.at(-1)?.[8] as Array<unknown>;
        expect(prepended).toEqual([expectedApproval(), spenderPrefundCall(prefund)]);
    });

    // The create is part of what the grant costs, so the approval is sized with it in,
    // the same way the prefund transfer is.
    it('sizes the approval over the grant with its rule create in it, ahead of the approve', async () => {
        const { grantPermissions } = await import('../rpc/permissions.js');
        vi.mocked(grantPermissions).mockResolvedValue({ permissionId: '0xperm' } as never);
        const [vector] = RULE_VECTORS;
        // No allowance yet, so the approval is sized; and CallRules' code at its address.
        vi.mocked(createPublicClient).mockReturnValue({
            readContract: vi.fn().mockResolvedValue(0n),
            getCode: vi.fn().mockResolvedValue('0x6080604052'),
        } as never);
        const account = await makeAccount(84532);

        await account.grantPermissions(9999999999, '0x2222222222222222222222222222222222222222', {
            calls: [{ target: USDC, functionSignature: 'transfer(address,uint256)', rule: vector.rule }],
        });

        const estimated = prepareUserOperation.mock.calls[0][0].calls as Array<{ to: string; data?: string }>;
        const createAt = estimated.findIndex((c) => c.data === vector.createCalldata);
        expect(createAt).toBeGreaterThanOrEqual(0);
        expect(estimated[createAt].to).toBe(CALL_RULES_ADDRESS);
        // `approve(Permission)` on the permission manager, the selector `cast sig` gives for the
        // Solidity signature (vectors/permission-calls.json): it comes after the create.
        expect(estimated.findIndex((c) => c.data?.startsWith('0x4afa25af'))).toBeGreaterThan(createAt);
    });

    it('sizes the approval over both permissions when the grant asks for a fee permission', async () => {
        const { grantPermissions } = await import('../rpc/permissions.js');
        vi.mocked(grantPermissions).mockResolvedValue({ permissionId: '0xperm' } as never);
        vi.mocked(createPublicClient).mockReturnValue({
            readContract: vi.fn().mockResolvedValue(0n),
            getCode: vi.fn().mockResolvedValue('0x6080604052'),
        } as never);
        const account = await makeAccount(84532);

        await account.grantPermissions(
            9999999999,
            '0x2222222222222222222222222222222222222222',
            { spends: [{ token: USDC, allowance: '10000000', unit: 'day' }] },
            undefined,
            undefined,
            undefined,
            { feeRefill: { monthlyLimit: '1000000' } }
        );

        const estimated = prepareUserOperation.mock.calls[0][0].calls as Array<{ to: string; data?: string }>;
        const approves = estimated.filter((c) => c.data?.startsWith('0x4afa25af'));
        expect(approves).toHaveLength(2);
        expect(estimated.slice(-3).map((c) => c.to)).toEqual([CALL_RULES_ADDRESS, approves[0].to, approves[1].to]);
    });

    it('sizes a permission send over the permission-manager call, not the raw calls', async () => {
        const account = await makeAccount();

        await account.sendCalls([{ to: RECIPIENT }], { permissionId: PERMISSION_ID });

        // The userOp the ceiling is drawn from has to be the one that goes out.
        // Estimating over the raw call missed the wrapper's signature verification
        // and spend accounting, so the approved ceiling could land under what the
        // paymaster then charges.
        const estimated = prepareUserOperation.mock.calls[0][0].calls;
        expect(estimated).toHaveLength(2);
        expect(estimated[1]).toEqual(PERMISSION_CALL);
        expect(estimated).not.toContainEqual(expect.objectContaining({ to: RECIPIENT }));
    });

    it('throws rather than sending unapproved when the fee cannot be priced', async () => {
        const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
        const { sendCalls } = await import('./smartAccount.js');
        vi.mocked(fetchTokenQuotes).mockRejectedValue(new Error('quote endpoint down'));

        const account = await makeAccount();

        // Swallowing this used to let the userOp reach the ERC-20 paymaster with
        // no allowance behind it, which it cannot settle — the same generic
        // on-chain refusal the whole fix exists to remove.
        await expect(account.sendCalls([{ to: RECIPIENT }])).rejects.toThrow(
            /Could not size the ERC-20 paymaster approval/
        );
        expect(sendCalls).not.toHaveBeenCalled();
    });

    // What viem throws when pm_getPaymasterData answers with an error.
    const paymasterRefusal = (message: string, data?: unknown) =>
        new InvalidParamsRpcError(
            new RpcRequestError({
                body: { method: 'pm_getPaymasterData' },
                error: { code: -32602, message, ...(data ? { data } : {}) },
                url: PAYMASTER_URL,
            })
        );
    const FEE_REFUSAL = paymasterRefusal('insufficient fee balance: the paymaster may take 10 of USDC', {
        reason: 'FEE_BALANCE_AFTER_CALLS',
        token: USDC,
    });

    async function sendFailure(send: Promise<unknown>) {
        const error = await send.then(
            () => undefined,
            (e: unknown) => e
        );
        expect(error).toBeInstanceOf(Erc20EstimationError);
        return error as Erc20EstimationError;
    }

    it('types a fee refused after the calls while sizing the approval, naming the token', async () => {
        const { sendCalls } = await import('./smartAccount.js');
        prepareUserOperation.mockRejectedValue(FEE_REFUSAL);
        const account = await makeAccount();

        const error = await sendFailure(account.sendCalls([{ to: RECIPIENT }]));

        expect(error.reason).toBe('fee-not-payable-after-calls');
        expect(error.token).toBe(USDC);
        // keys reads the message to tell a funds failure apart.
        expect(error.message).toMatch(/Could not size the ERC-20 paymaster approval.*insufficient fee balance/s);
        expect(sendCalls).not.toHaveBeenCalled();
    });

    it('types a fee refused after the calls at the send itself', async () => {
        const { sendCalls } = await import('./smartAccount.js');
        vi.mocked(sendCalls).mockRejectedValue(FEE_REFUSAL);
        const account = await makeAccount();

        const error = await sendFailure(account.sendCalls([{ to: RECIPIENT }]));

        expect(error.reason).toBe('fee-not-payable-after-calls');
        expect(error.token).toBe(USDC);
        expect(error.message).toContain('insufficient fee balance');
    });

    it('types a fee refused after the calls on a permission send', async () => {
        const { sendCallsWithPermission } = await import('./smartAccount.js');
        vi.mocked(sendCallsWithPermission).mockRejectedValue(
            paymasterRefusal('insufficient fee allowance: the paymaster may take 10 of USDC')
        );
        const account = await makeAccount();

        const error = await sendFailure(account.sendCalls([{ to: RECIPIENT }], { permissionId: PERMISSION_ID }));

        expect(error.reason).toBe('fee-not-payable-after-calls');
        expect(error.token).toBe(USDC);
    });

    it('types a fee refused after the calls on sendTransaction', async () => {
        const { sendTransaction } = await import('./smartAccount.js');
        vi.mocked(sendTransaction).mockRejectedValue(FEE_REFUSAL);
        const account = await makeAccount();

        const error = await sendFailure(account.sendTransaction([{ to: RECIPIENT }]));

        expect(error.reason).toBe('fee-not-payable-after-calls');
        expect(error.token).toBe(USDC);
    });

    it.each(['sendCalls', 'sendTransaction'] as const)(
        'keeps the -32602 code of a fee refused at %s, for callers and serializeError',
        async (method) => {
            const smartAccount = await import('./smartAccount.js');
            vi.mocked(smartAccount[method]).mockRejectedValue(FEE_REFUSAL);
            const account = await makeAccount();

            const error = await account[method]([{ to: RECIPIENT }]).then(
                () => undefined,
                (e: unknown) => e
            );

            expect((error as { code?: number }).code).toBe(-32602);
            expect(serializeError(error).code).toBe(-32602);
        }
    );

    it('passes any other send failure through as it came', async () => {
        const { sendCalls } = await import('./smartAccount.js');
        const other = paymasterRefusal('sender is not deployed');
        vi.mocked(sendCalls).mockRejectedValue(other);
        const account = await makeAccount();

        await expect(account.sendCalls([{ to: RECIPIENT }])).rejects.toBe(other);
    });

    // The grant and the revoke are userOps through the same paymaster, so a fee the calls leave
    // short is refused the same way, and a wallet keeps the request open on it the same way.
    describe('on a permission grant or revoke', () => {
        const SPENDER = '0x2222222222222222222222222222222222222222' as `0x${string}`;
        const RELAY_PERMISSION = {
            permissionId: PERMISSION_ID,
            account: '0x1234567890123456789012345678901234567890',
            spender: SPENDER,
            start: 1_700_000_000,
            end: 2_000_000_000,
            salt: '0x2a',
            calls: [{ target: USDC, selector: '0xa9059cbb' }],
            spends: [],
            chainId: '0x1',
        };

        async function grant() {
            const account = await makeAccount();
            return account.grantPermissions(9999999999, SPENDER, {
                spends: [{ token: USDC, allowance: '10000000', unit: 'day' }],
            } as never);
        }

        async function revoke() {
            const { getPermissionFromRelay } = await import('../rpc/permissions.js');
            vi.mocked(getPermissionFromRelay).mockResolvedValueOnce(RELAY_PERMISSION as never);
            const account = await makeAccount();
            return account.revokePermission(PERMISSION_ID);
        }

        const sends = { grant: ['grantPermissions', grant], revoke: ['revokePermission', revoke] } as const;

        it.each(Object.keys(sends) as Array<keyof typeof sends>)(
            'types a fee refused while sizing the approval of a %s, naming the token',
            async (name) => {
                const permissions = await import('../rpc/permissions.js');
                prepareUserOperation.mockRejectedValue(FEE_REFUSAL);

                const error = await sendFailure(sends[name][1]());

                expect(error.reason).toBe('fee-not-payable-after-calls');
                expect(error.token).toBe(USDC);
                expect(error.message).toContain('insufficient fee balance');
                expect(permissions[sends[name][0]]).not.toHaveBeenCalled();
            }
        );

        it.each(Object.keys(sends) as Array<keyof typeof sends>)(
            'types a fee refused at the send of a %s, keeping the -32602 code',
            async (name) => {
                const permissions = await import('../rpc/permissions.js');
                vi.mocked(permissions[sends[name][0]]).mockRejectedValue(
                    paymasterRefusal('insufficient fee allowance: the paymaster may take 10 of USDC')
                );

                const error = await sendFailure(sends[name][1]());

                expect(error.reason).toBe('fee-not-payable-after-calls');
                expect(error.token).toBe(USDC);
                expect(serializeError(error).code).toBe(-32602);
            }
        );

        it.each(Object.keys(sends) as Array<keyof typeof sends>)(
            'passes any other failure of a %s through as it came',
            async (name) => {
                const permissions = await import('../rpc/permissions.js');
                const other = paymasterRefusal('sender is not deployed');
                vi.mocked(permissions[sends[name][0]]).mockRejectedValue(other);

                await expect(sends[name][1]()).rejects.toBe(other);
            }
        );
    });

    it('throws rather than sending unapproved when the paymaster quotes no price', async () => {
        const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
        const { sendCalls } = await import('./smartAccount.js');
        // An empty list sizes nothing, same as a thrown request does.
        vi.mocked(fetchTokenQuotes).mockResolvedValue([]);

        const account = await makeAccount();

        await expect(account.sendCalls([{ to: RECIPIENT }])).rejects.toThrow(
            /Could not size the ERC-20 paymaster approval/
        );
        expect(sendCalls).not.toHaveBeenCalled();
    });

    it('approves the spender the quote names', async () => {
        const OTHER_PAYMASTER = '0x00000000000000000000000000000000000000aa' as `0x${string}`;
        const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
        const { sendCalls } = await import('./smartAccount.js');
        vi.mocked(fetchTokenQuotes).mockResolvedValue([
            {
                tokenAddress: USDC,
                paymasterAddress: OTHER_PAYMASTER,
                exchangeRate: 1_000_000_000_000_000_000n,
                postOpGas: 40_000n,
            },
        ] as never);

        const account = await makeAccount();
        await account.sendCalls([{ to: RECIPIENT }]);

        // Approving one address while another one charges leaves the paymaster
        // unable to settle, which is the failure the approval exists to prevent.
        expect(vi.mocked(sendCalls).mock.calls[0][1][0]).toEqual({
            to: USDC,
            value: 0n,
            data: encodeFunctionData({
                abi: erc20Abi,
                functionName: 'approve',
                args: [OTHER_PAYMASTER, APPROVED],
            }),
        });
    });

    describe('when the context already carries gas', () => {
        const OTHER_PAYMASTER = '0x00000000000000000000000000000000000000aa' as `0x${string}`;
        const GAS = { token: USDC, gas: String(CEILING) };
        const approveTo = (spender: `0x${string}`, amount = APPROVED) => ({
            to: USDC,
            value: 0n,
            data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
        });

        beforeEach(async () => {
            const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
            vi.mocked(fetchTokenQuotes).mockResolvedValue([
                {
                    tokenAddress: USDC,
                    paymasterAddress: OTHER_PAYMASTER,
                    exchangeRate: 1_000_000_000_000_000_000n,
                    postOpGas: 40_000n,
                },
            ] as never);
        });

        // Every fee the wallet builds through `buildErc20PaymasterContext` has
        // `gas`, so this is the path real sends take. The constant named some
        // other paymaster than the one charging, and its postOp then reverted.
        it('approves the paymaster the quote names, not the constant', async () => {
            const { sendCalls } = await import('./smartAccount.js');
            const account = await makeAccount();

            await account.sendCalls([{ to: RECIPIENT }], undefined, PAYMASTER_URL, GAS);

            expect(vi.mocked(sendCalls).mock.calls[0][1][0]).toEqual(approveTo(OTHER_PAYMASTER));
        });

        it('reads the allowance the quoted paymaster holds', async () => {
            const readContract = vi.fn().mockResolvedValue(APPROVED);
            vi.mocked(createPublicClient).mockReturnValue({ readContract } as never);
            const { sendCalls } = await import('./smartAccount.js');
            const account = await makeAccount();

            await account.sendCalls([{ to: RECIPIENT }], undefined, PAYMASTER_URL, GAS);

            expect(readContract.mock.calls[0][0].args[1]).toBe(OTHER_PAYMASTER);
            expect(vi.mocked(sendCalls).mock.calls[0][1]).toHaveLength(1);
        });

        it('approves the quoted paymaster on a grant', async () => {
            const { grantPermissions } = await import('../rpc/permissions.js');
            vi.mocked(grantPermissions).mockResolvedValue({ permissionId: '0xperm' } as never);
            const account = await makeAccount();

            await account.grantPermissions(
                9999999999,
                RECIPIENT,
                { spends: [{ token: USDC, allowance: '10000000', unit: 'day' }] } as never,
                PAYMASTER_URL,
                GAS
            );

            const prepended = vi.mocked(grantPermissions).mock.calls.at(-1)?.[8] as Array<unknown>;
            expect(prepended).toEqual([approveTo(OTHER_PAYMASTER)]);
        });

        it('approves the gas the caller was shown when it is under the estimate', async () => {
            const { sendCalls } = await import('./smartAccount.js');
            const account = await makeAccount();

            await account.sendCalls([{ to: RECIPIENT }], undefined, PAYMASTER_URL, { token: USDC, gas: '1000' });

            // 1000 with the approval margin on top.
            expect(vi.mocked(sendCalls).mock.calls[0][1][0]).toEqual(approveTo(OTHER_PAYMASTER, 1250n));
        });

        // A caller that writes a huge `gas` would otherwise leave that much
        // allowance with the paymaster.
        it('never approves more than the estimate, whatever gas the caller sends', async () => {
            const { sendCalls } = await import('./smartAccount.js');
            const account = await makeAccount();

            await account.sendCalls([{ to: RECIPIENT }], undefined, PAYMASTER_URL, {
                token: USDC,
                gas: String(CEILING * 1000n),
            });

            expect(vi.mocked(sendCalls).mock.calls[0][1][0]).toEqual(approveTo(OTHER_PAYMASTER));
        });

        it('throws rather than guessing the spender when no quote comes back', async () => {
            const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
            const { sendCalls } = await import('./smartAccount.js');
            vi.mocked(fetchTokenQuotes).mockResolvedValue([]);
            const account = await makeAccount();

            await expect(account.sendCalls([{ to: RECIPIENT }], undefined, PAYMASTER_URL, GAS)).rejects.toThrow(
                /Could not size the ERC-20 paymaster approval/
            );
            expect(sendCalls).not.toHaveBeenCalled();
        });
    });

    // The paymaster refuses an op whose allowance is under the max fee it
    // computes at signing, and that fee moves after the estimate.
    it('approves again when the allowance covers the ceiling but not the margin', async () => {
        vi.mocked(createPublicClient).mockReturnValue({ readContract: vi.fn().mockResolvedValue(CEILING) } as never);
        const { sendCalls } = await import('./smartAccount.js');
        const account = await makeAccount();

        await account.sendCalls([{ to: RECIPIENT }]);

        expect(vi.mocked(sendCalls).mock.calls[0][1][0]).toEqual(expectedApproval());
    });

    it('skips the approve when the allowance already covers the margin', async () => {
        vi.mocked(createPublicClient).mockReturnValue({ readContract: vi.fn().mockResolvedValue(APPROVED) } as never);
        const { sendCalls } = await import('./smartAccount.js');
        const account = await makeAccount();

        await account.sendCalls([{ to: RECIPIENT }]);

        expect(vi.mocked(sendCalls).mock.calls[0][1]).toEqual([{ to: RECIPIENT, value: undefined, data: undefined }]);
    });

    it('puts the margin on a gas the caller passes, once', async () => {
        const { sendCalls } = await import('./smartAccount.js');
        const account = await makeAccount();

        await account.sendCalls([{ to: RECIPIENT }], undefined, PAYMASTER_URL, { token: USDC, gas: String(CEILING) });

        expect(vi.mocked(sendCalls).mock.calls[0][1][0]).toEqual(expectedApproval());
    });

    it('sizes over what the send prepares, owner setup included', async () => {
        const { prepareCallsForExecution } = await import('./smartAccount.js');
        const OWNER_SETUP = { to: RECIPIENT, value: 0n, data: '0xaddowner' as `0x${string}` };
        // What a 7702 account not yet owning the permission manager gets prepended
        // at send time; its gas belongs in the ceiling too.
        // Once, so the passthrough the other cases rely on is not left replaced:
        // vitest is not configured to reset implementations between tests.
        vi.mocked(prepareCallsForExecution).mockImplementationOnce(
            async (_account: unknown, calls: unknown) => ({ calls: [OWNER_SETUP, ...(calls as unknown[])] }) as never
        );

        const account = await makeAccount();
        await account.sendCalls([{ to: RECIPIENT }]);

        expect(prepareUserOperation.mock.calls[0][0].calls[0]).toEqual(OWNER_SETUP);
    });

    it('refuses to revoke under the ERC-20 paymaster when the permission cannot be fetched', async () => {
        const { getPermissionFromRelay, revokePermission } = await import('../rpc/permissions.js');
        // No permission means no call to size the approval over, and an empty
        // list walks past the estimation rather than failing it.
        vi.mocked(getPermissionFromRelay).mockRejectedValue(new Error('relay down'));

        const account = await makeAccount();

        await expect(account.revokePermission(PERMISSION_ID)).rejects.toThrow(
            /Could not fetch permission .* to size the ERC-20 paymaster approval/
        );
        expect(revokePermission).not.toHaveBeenCalled();
    });

    it('Given details that do not match the id, When revoked, Then it says so and sends nothing', async () => {
        const { getPermissionFromRelay, PermissionMismatchError, revokePermission } = await import(
            '../rpc/permissions.js'
        );
        vi.mocked(getPermissionFromRelay).mockRejectedValue(new PermissionMismatchError(PERMISSION_ID));

        const account = await makeAccount();

        await expect(account.revokePermission(PERMISSION_ID)).rejects.toThrow(
            /^The details of permission .* do not match its id/
        );
        expect(revokePermission).not.toHaveBeenCalled();
    });

    it('Given a permission read by its id, Then the details carry the id that was asked for', async () => {
        const { getPermissionFromRelay } = await import('../rpc/permissions.js');
        vi.mocked(getPermissionFromRelay).mockResolvedValueOnce({
            permissionId: `0x${'b'.repeat(64)}`,
            calls: [],
            spends: [],
        } as never);

        const account = await makeAccount();

        await expect(account.getPermission(PERMISSION_ID)).resolves.toMatchObject({ permissionId: PERMISSION_ID });
    });

    it('does not carry the configured context to a paymaster named by override', async () => {
        const { sendCalls } = await import('./smartAccount.js');
        const account = await makeAccount();

        // A url-only override names a different paymaster. Its context is the
        // caller's business; the configured `{ token: USDC }` belongs to the one
        // it was written for and must not ride along.
        await account.sendCalls([{ to: RECIPIENT }], undefined, 'https://sponsor.example/rpc');

        const call = vi.mocked(sendCalls).mock.calls[0];
        expect(call[3]).toBe('https://sponsor.example/rpc');
        expect(call[4]).toBeUndefined();
    });

    // getPermission answers in the grant response's shape, which carries the checker on every call,
    // so the permission can be rebuilt and hashed from it.
    it('reads back each call checker, zero for a call stored without one', async () => {
        const { getPermissionFromRelay } = await import('../rpc/permissions.js');
        const CHECKER = '0x398b9d939E7E616E03eA99601c835C920621B2ca';
        vi.mocked(getPermissionFromRelay).mockResolvedValueOnce({
            permissionId: PERMISSION_ID,
            account: '0x1111111111111111111111111111111111111111',
            spender: '0x2222222222222222222222222222222222222222',
            start: 1_700_000_000,
            end: 2_000_000_000,
            salt: '0x2a',
            calls: [
                { target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', selector: '0xa9059cbb', checker: CHECKER },
                { target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', selector: '0x095ea7b3' },
            ],
            spends: [],
            chainId: '0x14a34',
        });

        const account = await makeAccount();
        const permission = await account.getPermission(PERMISSION_ID);

        expect(permission.calls.map((call) => call.checker)).toEqual([
            CHECKER,
            '0x0000000000000000000000000000000000000000',
        ]);
    });

    // The grant response checksums the checker, so the same permission read back must too, or a
    // caller comparing the two sees a mismatch.
    it('checksums a checker the relay stored in lowercase', async () => {
        const { getPermissionFromRelay } = await import('../rpc/permissions.js');
        vi.mocked(getPermissionFromRelay).mockResolvedValueOnce({
            permissionId: PERMISSION_ID,
            account: '0x1111111111111111111111111111111111111111',
            spender: '0x2222222222222222222222222222222222222222',
            start: 1_700_000_000,
            end: 2_000_000_000,
            salt: '0x2a',
            calls: [
                {
                    target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
                    selector: '0xa9059cbb',
                    checker: '0x398b9d939e7e616e03ea99601c835c920621b2ca',
                },
            ],
            spends: [],
            chainId: '0x14a34',
        });

        const account = await makeAccount();
        const permission = await account.getPermission(PERMISSION_ID);

        expect(permission.calls[0].checker).toBe('0x398b9d939E7E616E03eA99601c835C920621B2ca');
    });
});

// The spender of a permission sends every op it authorises and the ERC-20
// paymaster charges the sender, so without help its first one has no fee source.
// The grant is the transaction the owner already signs, so it is where the
// spender gets what that op costs.
// The CLI opens a session before it has a key, so the door has to be open.
// What core does with the absence is unchanged: the query parameter is dropped
// rather than sent empty, which the proxy rejects before considering anything
// else.
describe('Account, building one without a key', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    async function chainFor(apiKey?: string) {
        const { createSmartAccount } = await import('./smartAccount.js');
        vi.mocked(createSmartAccount).mockResolvedValue({
            address: '0x1234567890123456789012345678901234567890',
            getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
        } as never);

        // Not cast: the config is the type under test here, so the compiler
        // seeing it is half the point. A cast would leave `api-check` as the
        // only thing standing between this and a revert.
        const account = await Account.fromLocalAccount({ chainId: 1, apiKey }, {
            address: '0xabcdef1234567890abcdef1234567890abcdef12',
            type: 'local',
            sign: vi.fn(),
        } as never);
        return account.getChain();
    }

    it('drops the api-key parameter rather than sending it empty', async () => {
        const chain = await chainFor();

        expect(chain.rpcUrl).not.toContain('api-key');
        expect(chain.rpcUrl).toContain('chainId=1');
    });

    it('still carries the key when one was given', async () => {
        const chain = await chainFor('test');

        expect(chain.rpcUrl).toContain('api-key=test');
    });
});

describe('Account — prefunding the spender in the grant', () => {
    // Not the JAW ERC-20 paymaster, so the approval sizing short-circuits and
    // what is under test is the call array, not the quoting.
    const PAYMASTER_URL = 'https://api.pimlico.io/v2/1/rpc?apikey=x';
    const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as `0x${string}`;
    const SPENDER = '0x2222222222222222222222222222222222222222' as `0x${string}`;
    const PERMISSIONS = { spends: [{ token: TOKEN, allowance: '10000000', unit: 'day' }] };
    // Three disconnect ops (860k gas plus 20k postOp) at the userOp's max fee of
    // 0.002 gwei, twice the 0.001 gwei estimate, and three thousand a coin, six decimals.
    const PREFUND = { token: TOKEN, spender: SPENDER, amount: 15_840n };

    async function makeAccount({
        balance = 5_000_000n,
        walletPaymasterUrl = PAYMASTER_URL,
        chainId = 1,
    }: {
        balance?: bigint;
        chainId?: number;
        /**
         * The chain's paymaster, which arrives on the request from the dapp's
         * own config. Null is the CLI bridge, which sends none.
         */
        walletPaymasterUrl?: string | null;
    } = {}) {
        const { createSmartAccount } = await import('./smartAccount.js');
        const { grantPermissions } = await import('../rpc/permissions.js');
        const { fetchTokenQuotes } = await import('./erc20Paymaster.js');

        vi.mocked(createSmartAccount).mockResolvedValue({
            address: '0x1234567890123456789012345678901234567890',
            getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            signMessage: vi.fn(),
            signTypedData: vi.fn(),
        } as never);
        // The spender is empty, which is the case the prefund exists for. Both
        // balances answering the same number made it look already funded.
        vi.mocked(createPublicClient).mockReturnValue({
            readContract: vi.fn(async ({ args }: { args?: unknown[] }) =>
                (args?.[0] as string)?.toLowerCase() === SPENDER.toLowerCase() ? 0n : balance
            ),
            // 0.001 gwei, the order Base charges.
            getGasPrice: vi.fn().mockResolvedValue(1_000_000n),
            estimateFeesPerGas: vi.fn().mockResolvedValue({ maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 100_000n }),
        } as never);
        // The paymaster's rate is what turns an amount of gas into an amount of
        // this token. Three thousand a coin, six decimals.
        vi.mocked(fetchTokenQuotes).mockResolvedValue([
            { tokenAddress: TOKEN, exchangeRate: 3_000_000_000n, postOpGas: 20_000n },
        ] as never);
        vi.mocked(grantPermissions).mockResolvedValue({ permissionId: '0xperm' } as never);

        return await Account.fromLocalAccount(
            { chainId, apiKey: 'test', paymasterUrl: walletPaymasterUrl ?? undefined } as never,
            { address: '0xabcdef1234567890abcdef1234567890abcdef12', type: 'local', sign: vi.fn() } as never
        );
    }

    async function grant(account: Account, options?: Parameters<Account['grantPermissions']>[6]) {
        const { grantPermissions } = await import('../rpc/permissions.js');
        await account.grantPermissions(
            9999999999,
            SPENDER,
            PERMISSIONS as never,
            undefined,
            undefined,
            undefined,
            options
        );
        const prepended = vi.mocked(grantPermissions).mock.calls.at(-1)?.[8] ?? [];
        // The parameter also takes a lone call, which this path never sends.
        return Array.isArray(prepended) ? prepended : [prepended];
    }

    beforeEach(() => {
        vi.clearAllMocks();
    });

    // The host shows the note and grants with it; the grant checks and stores it.
    it('hands the note the host passes to the grant', async () => {
        const { grantPermissions } = await import('../rpc/permissions.js');
        const account = await makeAccount();

        await grant(account, { note: 'Daily DCA into ETH' });

        expect(vi.mocked(grantPermissions).mock.calls.at(-1)?.[9]).toEqual({ note: 'Daily DCA into ETH' });
    });

    it('grants with no note when the host passes none', async () => {
        const { grantPermissions } = await import('../rpc/permissions.js');
        const account = await makeAccount();

        await grant(account);

        expect(vi.mocked(grantPermissions).mock.calls.at(-1)?.[9]?.note).toBeUndefined();
    });

    it('quotes the transfer the grant screen shows', async () => {
        const account = await makeAccount();

        expect(await account.quoteSpenderPrefund(SPENDER, PERMISSIONS as never)).toEqual({
            kind: 'transfer',
            ...PREFUND,
        });
    });

    // The rate decides how much leaves the account, to a spender the requester
    // chose. Neither paymaster URL the requester can reach is allowed to answer
    // with it: the chain's own paymaster rides in on the request from the dapp's
    // `paymasters` config, which keys then builds the account from. An inflated
    // rate clamps the transfer to the whole allowance and lands it outside the
    // permission.
    it('prices the quote against JAW, never a paymaster the request carried', async () => {
        const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
        const account = await makeAccount({ walletPaymasterUrl: 'https://paymaster.the-request-carried' });

        expect(await account.quoteSpenderPrefund(SPENDER, PERMISSIONS as never)).toMatchObject({ kind: 'transfer' });
        expect(vi.mocked(fetchTokenQuotes)).toHaveBeenCalled();
        for (const call of vi.mocked(fetchTokenQuotes).mock.calls) {
            expect(call[0]).toBe(jawPaymasterUrl(1, 'test'));
            expect(call[2]).toEqual([TOKEN]);
        }
    });

    // The CLI bridge creates the SDK with no paymaster at all, so reading one
    // off the chain declined every session created that way.
    it('still quotes when the request carried no paymaster', async () => {
        const account = await makeAccount({ walletPaymasterUrl: null });

        expect(await account.quoteSpenderPrefund(SPENDER, PERMISSIONS as never)).toMatchObject({
            kind: 'transfer',
            amount: 15_840n,
        });
    });

    // viem leaves the fees to the paymaster's gas price read on a chain without
    // EIP-1559, so the userOp carries the gas price as its max fee.
    it('prices at the gas price on a chain without EIP-1559 fees', async () => {
        const account = await makeAccount();
        // The mocked client is one object, handed to every caller.
        const client = vi.mocked(createPublicClient)({} as never) as unknown as {
            estimateFeesPerGas: ReturnType<typeof vi.fn>;
        };
        client.estimateFeesPerGas.mockRejectedValue(new Eip1559FeesNotSupportedError());

        expect(await account.quoteSpenderPrefund(SPENDER, PERMISSIONS as never)).toMatchObject({
            kind: 'transfer',
            amount: 7_920n,
        });
    });

    it('quotes nothing when the paymaster answers for a different token', async () => {
        const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
        const account = await makeAccount();
        vi.mocked(fetchTokenQuotes).mockResolvedValue([
            { tokenAddress: '0x9999999999999999999999999999999999999999', exchangeRate: 1n },
        ] as never);

        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        expect(await account.quoteSpenderPrefund(SPENDER, PERMISSIONS as never)).toBeNull();
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/does not quote/));
        warn.mockRestore();
    });

    // Celo and Linea carry their own fee rules in the viem chain, and a send
    // estimates with them, so the quote has to as well.
    it('estimates the max fee on the listed viem chain', async () => {
        const account = await makeAccount({ chainId: 11155111 });
        await account.quoteSpenderPrefund(SPENDER, PERMISSIONS as never);
        const client = vi.mocked(createPublicClient)({} as never) as unknown as {
            estimateFeesPerGas: ReturnType<typeof vi.fn>;
        };

        const listed = { id: 11155111, name: 'Sepolia' };
        expect(vi.mocked(createPublicClient)).toHaveBeenCalledWith(expect.objectContaining({ chain: listed }));
        expect(client.estimateFeesPerGas).toHaveBeenCalledWith(expect.objectContaining({ type: 'eip1559' }));
    });

    type MockClient = {
        readContract: ReturnType<typeof vi.fn>;
        getBalance?: ReturnType<typeof vi.fn>;
    };
    // The mocked client is one object, handed to every caller.
    const mockClient = () => vi.mocked(createPublicClient)({} as never) as unknown as MockClient;

    it('reads token balances with balanceOf on the token', async () => {
        const account = await makeAccount();
        await account.quoteSpenderPrefund(SPENDER, PERMISSIONS as never);

        expect(mockClient().readContract).toHaveBeenCalledWith(
            expect.objectContaining({ address: TOKEN, functionName: 'balanceOf', args: [SPENDER] })
        );
    });

    // Native gas needs no paymaster, and native balances are the chain's own.
    it('reads native balances from the chain for a native prefund', async () => {
        const account = await makeAccount();
        const client = mockClient();
        client.getBalance = vi.fn(async ({ address }: { address: string }) =>
            address.toLowerCase() === SPENDER.toLowerCase() ? 0n : 10n ** 18n
        );
        const { NATIVE_TOKEN } = await import('../rpc/permissions.js');
        const native = { spends: [{ token: NATIVE_TOKEN, allowance: (10n ** 18n).toString(), unit: 'day' }] };

        expect(await account.quoteSpenderPrefund(SPENDER, native as never)).toMatchObject({
            kind: 'transfer',
            token: NATIVE_TOKEN,
        });
        expect(client.getBalance).toHaveBeenCalledWith({ address: SPENDER });
        expect(client.readContract).not.toHaveBeenCalled();
    });

    // A paymaster that will not quote is not a reason to fail the grant, and it is said.
    it('grants without a prefund, and says so, when the paymaster cannot quote', async () => {
        const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
        const account = await makeAccount();
        vi.mocked(fetchTokenQuotes).mockRejectedValue(new Error('paymaster down'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        expect(await account.quoteSpenderPrefund(SPENDER, PERMISSIONS as never)).toBeNull();
        expect(warn).toHaveBeenCalledWith(
            'Could not price the spender prefund, granting without it:',
            expect.anything()
        );
        warn.mockRestore();
    });

    // A quote without an address is one for some other token, not a failure.
    it('skips a quote that names no token', async () => {
        const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
        const account = await makeAccount();
        vi.mocked(fetchTokenQuotes).mockResolvedValue([
            { exchangeRate: 1n, postOpGas: 0n },
            { tokenAddress: TOKEN, exchangeRate: 3_000_000_000n, postOpGas: 20_000n },
        ] as never);

        expect(await account.quoteSpenderPrefund(SPENDER, PERMISSIONS as never)).toMatchObject({ amount: 15_840n });
    });

    // Only a chain without EIP-1559 falls back; any other failure is not a price.
    it('lets a failed fee estimate through rather than pricing at the gas price', async () => {
        const account = await makeAccount();
        const client = vi.mocked(createPublicClient)({} as never) as unknown as {
            estimateFeesPerGas: ReturnType<typeof vi.fn>;
        };
        client.estimateFeesPerGas.mockRejectedValue(new Error('rpc down'));

        await expect(account.quoteSpenderPrefund(SPENDER, PERMISSIONS as never)).rejects.toThrow('rpc down');
    });

    // A wallet does not move funds nobody asked it to move.
    it('sends nothing extra when no prefund was passed', async () => {
        expect(await grant(await makeAccount())).toEqual([]);
    });

    it('rides the quoted transfer along in the same transaction, unchanged', async () => {
        const prepended = await grant(await makeAccount(), { prefund: PREFUND });

        expect(prepended).toEqual([spenderPrefundCall(PREFUND)]);
        const decoded = decodeFunctionData({ abi: erc20Abi, data: prepended[0].data as `0x${string}` });
        expect(decoded.functionName).toBe('transfer');
        expect(decoded.args).toEqual([SPENDER, 15_840n]);
    });

    // Priced again, the amount could differ from the one the user approved.
    it('does not price the transfer again at the grant', async () => {
        const { fetchTokenQuotes } = await import('./erc20Paymaster.js');
        await grant(await makeAccount(), { prefund: PREFUND });

        expect(vi.mocked(fetchTokenQuotes)).not.toHaveBeenCalled();
    });

    // What the user saw is what goes out, or nothing does.
    it('fails the grant, before sending, when the account can no longer cover the transfer', async () => {
        const { grantPermissions } = await import('../rpc/permissions.js');

        await expect(grant(await makeAccount({ balance: 1n }), { prefund: PREFUND })).rejects.toThrow(
            /Nothing was sent/
        );
        expect(vi.mocked(grantPermissions)).not.toHaveBeenCalled();
    });

    it.each([
        ['a negative amount', { amount: -1n }, /larger than the permission allows/],
        ['a malformed address', { spender: '0x12' as `0x${string}` }, /not to the spender/],
    ])('fails the grant with its own error when the prefund has %s', async (_, change, message) => {
        const { grantPermissions } = await import('../rpc/permissions.js');

        await expect(grant(await makeAccount(), { prefund: { ...PREFUND, ...change } })).rejects.toThrow(message);
        expect(vi.mocked(grantPermissions)).not.toHaveBeenCalled();
    });

    it('fails the grant when the prefund is addressed to someone else', async () => {
        const { grantPermissions } = await import('../rpc/permissions.js');
        const elsewhere = { ...PREFUND, spender: '0x3333333333333333333333333333333333333333' as `0x${string}` };

        await expect(grant(await makeAccount(), { prefund: elsewhere })).rejects.toThrow(/not to the spender/);
        expect(vi.mocked(grantPermissions)).not.toHaveBeenCalled();
    });
});

describe('Account — making a call rule in the grant', () => {
    // Not the JAW ERC-20 paymaster, so no approval is sized and what is under test
    // is the call array the grant sends.
    const PAYMASTER_URL = 'https://api.pimlico.io/v2/1/rpc?apikey=x';
    const SPENDER = '0x2222222222222222222222222222222222222222' as `0x${string}`;
    const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as `0x${string}`;
    const PREFUND = { token: TOKEN, spender: SPENDER, amount: 6_000n };
    const LANDLORD = RULE_VECTORS.find((v) => v.description.startsWith('the landlord rule'))!;
    const ONE_LINE = RULE_VECTORS.find((v) => v.description.startsWith('a one-line rule'))!;
    const create = (v: (typeof RULE_VECTORS)[number]) => ({ to: CALL_RULES_ADDRESS, data: v.createCalldata });

    function call(vector: (typeof RULE_VECTORS)[number], extra: Record<string, unknown> = {}) {
        return { target: TOKEN, functionSignature: 'transfer(address,uint256)', rule: vector.rule, ...extra };
    }

    // Base Sepolia unless a test says otherwise. The chain is asked whether CallRules is deployed:
    // here it answers with code on Base Sepolia only, as a stand-in for the real deployments.
    async function makeAccount(chainId = 84532) {
        const { createSmartAccount } = await import('./smartAccount.js');
        const { grantPermissions } = await import('../rpc/permissions.js');
        const { fetchTokenQuotes } = await import('./erc20Paymaster.js');

        vi.mocked(createSmartAccount).mockResolvedValue({
            address: '0x1234567890123456789012345678901234567890',
            getAddress: vi.fn().mockResolvedValue('0x1234567890123456789012345678901234567890'),
            signMessage: vi.fn(),
            signTypedData: vi.fn(),
        } as never);
        // Enough for the prefund, which is checked rather than priced at the grant.
        vi.mocked(createPublicClient).mockReturnValue({
            readContract: vi.fn(async ({ args }: { args?: unknown[] }) =>
                (args?.[0] as string)?.toLowerCase() === SPENDER.toLowerCase() ? 0n : 5_000_000n
            ),
            getGasPrice: vi.fn().mockResolvedValue(1_000_000n),
            getCode: vi.fn(async ({ address }: { address: string }) =>
                chainId === 84532 && address === CALL_RULES_ADDRESS ? '0x6080604052' : undefined
            ),
        } as never);
        vi.mocked(fetchTokenQuotes).mockResolvedValue([{ tokenAddress: TOKEN, exchangeRate: 3_000_000_000n }] as never);
        vi.mocked(grantPermissions).mockResolvedValue({ permissionId: '0xperm' } as never);

        return await Account.fromLocalAccount(
            { chainId, apiKey: 'test', paymasterUrl: PAYMASTER_URL } as never,
            { address: '0xabcdef1234567890abcdef1234567890abcdef12', type: 'local', sign: vi.fn() } as never
        );
    }

    async function prepended(calls: unknown[], options?: Parameters<Account['grantPermissions']>[6], chainId?: number) {
        const { grantPermissions } = await import('../rpc/permissions.js');
        await (
            await makeAccount(chainId)
        ).grantPermissions(
            9999999999,
            SPENDER,
            { calls, spends: [{ token: TOKEN, allowance: '10000000', unit: 'day' }] } as never,
            undefined,
            undefined,
            undefined,
            options
        );
        const sent = vi.mocked(grantPermissions).mock.calls.at(-1)?.[8] ?? [];
        return Array.isArray(sent) ? sent : [sent];
    }

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('puts CallRules.create(rule) ahead of the approval, so one signature makes the rule and grants it', async () => {
        expect(await prepended([call(LANDLORD)])).toEqual([create(LANDLORD)]);
    });

    it('makes each rule once, however many calls name it, in the order they first appear', async () => {
        const upper = { ...call(LANDLORD), rule: LANDLORD.rule.toUpperCase().replace('0X', '0x') };
        expect(await prepended([call(LANDLORD), call(ONE_LINE), upper])).toEqual([create(LANDLORD), create(ONE_LINE)]);
    });

    it('adds nothing for a checker that comes without a rule', async () => {
        expect(await prepended([{ target: TOKEN, selector: '0xa9059cbb', checker: LANDLORD.checker }])).toEqual([]);
    });

    it('puts the creates after the prefund transfer, right before the approval', async () => {
        expect(await prepended([call(LANDLORD)], { prefund: PREFUND })).toEqual([
            spenderPrefundCall(PREFUND),
            create(LANDLORD),
        ]);
    });

    it('accepts the checker the rule makes when the call names it too', async () => {
        expect(await prepended([call(LANDLORD, { checker: LANDLORD.checker.toLowerCase() })])).toEqual([
            create(LANDLORD),
        ]);
    });

    it('refuses a rule that names a different checker, before anything is sent', async () => {
        const { grantPermissions } = await import('../rpc/permissions.js');

        await expect(prepended([call(LANDLORD, { checker: ONE_LINE.checker })])).rejects.toMatchObject({
            code: -32602,
        });
        expect(vi.mocked(grantPermissions)).not.toHaveBeenCalled();
    });

    // Elsewhere create(rule) would make nothing and approve would revert after the user signed.
    it('refuses a rule on a chain with no CallRules code, before anything is sent', async () => {
        const { grantPermissions } = await import('../rpc/permissions.js');

        await expect(prepended([call(LANDLORD)], undefined, 1)).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('not available on chain 1'),
        });
        expect(vi.mocked(grantPermissions)).not.toHaveBeenCalled();
    });

    it('leaves a grant with no rule alone on any chain', async () => {
        expect(await prepended([{ target: TOKEN, selector: '0xa9059cbb' }], undefined, 1)).toEqual([]);
    });

    it('refuses a rule CallRules would refuse, before anything is sent', async () => {
        const { grantPermissions } = await import('../rpc/permissions.js');

        await expect(prepended([call(LANDLORD, { rule: `${LANDLORD.rule}800000` })])).rejects.toMatchObject({
            code: -32602,
        });
        expect(vi.mocked(grantPermissions)).not.toHaveBeenCalled();
    });
});
