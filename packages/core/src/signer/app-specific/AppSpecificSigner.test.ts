import { describe, it, expect, vi, beforeEach, afterEach, Mock } from 'vitest';
import { AppSpecificSigner } from './AppSpecificSigner.js';
import { store } from '../../store/index.js';
import type { AppMetadata, ProviderEventCallback, RequestArguments } from '../../provider/interface.js';
import type { UIHandler, UIResponse } from '../../ui/interface.js';
import { UIError } from '../../ui/interface.js';
import { correlationIds } from '../../store/correlation-ids/store.js';
import { getCallStatus, getCallStatusEIP5792 } from '../../rpc/wallet_sendCalls.js';
import { fetchRPCRequest } from '../../utils/index.js';
import { getPermissionFromRelay } from '../../rpc/permissions.js';

// Mock dependencies
vi.mock('../signerStorage.js', () => ({
    clearSignerType: vi.fn(),
}));

vi.mock('../../rpc/wallet_sendCalls.js', () => ({
    getCallStatus: vi.fn(),
    getCallStatusEIP5792: vi.fn(),
    waitForReceiptInBackground: vi.fn().mockResolvedValue(undefined),
    storeCallStatus: vi.fn(),
}));

vi.mock('../../utils/index.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../utils/index.js')>();
    return {
        ...actual,
        fetchRPCRequest: vi.fn(),
    };
});

vi.mock('../../rpc/permissions.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../rpc/permissions.js')>();
    return {
        ...actual,
        getPermissionFromRelay: vi.fn(),
    };
});

const mockCorrelationId = 'test-correlation-id';

describe('AppSpecificSigner', () => {
    let signer: AppSpecificSigner;
    let mockUIHandler: UIHandler;
    let mockCallback: ProviderEventCallback;
    let mockMetadata: AppMetadata;

    beforeEach(() => {
        // Setup metadata
        mockMetadata = {
            appName: 'Test App',
            appLogoUrl: 'https://test.com/logo.png',
            defaultChainId: 1,
        };

        // Setup mock UI handler
        mockUIHandler = {
            request: vi.fn(),
            init: vi.fn(),
            cleanup: vi.fn(),
        };

        // Setup callback
        mockCallback = vi.fn();

        // Setup correlation ID mock
        vi.spyOn(correlationIds, 'get').mockReturnValue(mockCorrelationId);

        // Setup store mocks
        vi.spyOn(store, 'getState').mockReturnValue({
            account: {
                accounts: [],
                chain: undefined,
                capabilities: undefined,
            },
            chains: [
                { id: 1, rpcUrl: 'https://mainnet.test.com' },
                { id: 11155111, rpcUrl: 'https://sepolia.test.com' },
            ],
            config: {
                metadata: mockMetadata,
                version: '1.0.0',
            },
            keys: {},
            callStatuses: {},
        });

        vi.spyOn(store.config, 'get').mockReturnValue({
            metadata: mockMetadata,
            version: '1.0.0',
            apiKey: 'test-api-key',
        });

        vi.spyOn(store.account, 'set').mockReturnValue(undefined);
        vi.spyOn(store.account, 'clear').mockReturnValue(undefined);
        vi.spyOn(store.account, 'get').mockReturnValue({
            accounts: undefined,
            chain: undefined,
            capabilities: undefined,
        });

        // Create signer instance
        signer = new AppSpecificSigner({
            metadata: mockMetadata,
            uiHandler: mockUIHandler,
            callback: mockCallback,
            apiKey: 'test-api-key',
            paymasters: { 1: { url: 'https://paymaster.test.com' } },
        });
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    describe('Constructor', () => {
        it('should initialize UI handler with SDK configuration', () => {
            expect(mockUIHandler.init).toHaveBeenCalledWith({
                apiKey: 'test-api-key',
                defaultChainId: 1,
                paymasters: { 1: { url: 'https://paymaster.test.com' } },
                appName: 'Test App',
                appLogoUrl: 'https://test.com/logo.png',
                // No preference set: no guardian page, since keys' page cannot serve this app's passkeys.
                recoveryApproveUrl: undefined,
            });
        });

        it("hands the UI handler the app's guardian page, so a recovery started from its own screens links there", () => {
            vi.spyOn(store.config, 'get').mockReturnValue({
                metadata: mockMetadata,
                version: '1.0.0',
                apiKey: 'test-api-key',
                preference: { recoveryApproveUrl: 'https://app.example/guardians' },
            });
            const handler: UIHandler = { request: vi.fn(), init: vi.fn() };

            new AppSpecificSigner({
                metadata: mockMetadata,
                uiHandler: handler,
                callback: mockCallback,
                apiKey: 'test-api-key',
            });

            expect(handler.init).toHaveBeenCalledWith(
                expect.objectContaining({ recoveryApproveUrl: 'https://app.example/guardians' })
            );
        });

        it('should not call init if uiHandler.init is undefined', () => {
            const handlerWithoutInit: UIHandler = {
                request: vi.fn(),
            };

            // Should not throw
            new AppSpecificSigner({
                metadata: mockMetadata,
                uiHandler: handlerWithoutInit,
                callback: mockCallback,
                apiKey: 'test-api-key',
            });
        });
    });

    describe('Handshake', () => {
        it('should successfully perform handshake', async () => {
            // Arrange
            const handshakeRequest: RequestArguments = {
                method: 'wallet_connect',
                params: [{ version: '1.0', capabilities: {} }],
            };

            const mockResponse: UIResponse<{ accounts: { address: string }[] }> = {
                id: 'test-response-id',
                approved: true,
                data: {
                    accounts: [{ address: '0x1234567890123456789012345678901234567890' }],
                },
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act
            await signer.handshake(handshakeRequest);

            // Assert
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_connect',
                    correlationId: mockCorrelationId,
                    data: expect.objectContaining({
                        appName: 'Test App',
                        appLogoUrl: 'https://test.com/logo.png',
                        chainId: 1,
                    }),
                })
            );
            // Only first account is emitted (matching CrossPlatformSigner behavior)
            expect(mockCallback).toHaveBeenCalledWith('accountsChanged', [
                '0x1234567890123456789012345678901234567890',
            ]);
        });

        it('should throw UIError when user rejects handshake', async () => {
            // Arrange
            const handshakeRequest: RequestArguments = {
                method: 'wallet_connect',
                params: [],
            };

            const mockResponse: UIResponse = {
                id: 'test-response-id',
                approved: false,
                error: UIError.userRejected(),
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act & Assert
            await expect(signer.handshake(handshakeRequest)).rejects.toThrow();
        });

        it('should throw custom error when provided in rejection', async () => {
            // Arrange
            const handshakeRequest: RequestArguments = {
                method: 'wallet_connect',
                params: [],
            };

            const customError = UIError.userRejected('Custom rejection reason');
            const mockResponse: UIResponse = {
                id: 'test-response-id',
                approved: false,
                error: customError,
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act & Assert
            await expect(signer.handshake(handshakeRequest)).rejects.toThrow('Custom rejection reason');
        });
    });

    describe('Request After Handshake', () => {
        beforeEach(async () => {
            // Perform handshake first
            const handshakeRequest: RequestArguments = {
                method: 'wallet_connect',
                params: [{ version: '1.0', capabilities: {} }],
            };

            const mockHandshakeResponse: UIResponse<{ accounts: { address: string }[] }> = {
                id: 'test-response-id',
                approved: true,
                data: {
                    accounts: [{ address: '0x1234567890123456789012345678901234567890' }],
                },
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockHandshakeResponse);
            await signer.handshake(handshakeRequest);

            // Reset mock call history
            vi.clearAllMocks();
        });

        it('should return accounts for eth_accounts request', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'eth_accounts',
            };

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toEqual(['0x1234567890123456789012345678901234567890']);
            expect(mockCallback).toHaveBeenCalledWith('connect', { chainId: '0x1' });
        });

        it('should return chain id for eth_chainId request', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'eth_chainId',
            };

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toBe('0x1');
        });

        it('should handle personal_sign request', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'personal_sign',
                params: ['0x48656c6c6f', '0x1234567890123456789012345678901234567890'],
            };

            const mockResponse: UIResponse<string> = {
                id: 'test-response-id',
                approved: true,
                data: '0xsignature...',
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toBe('0xsignature...');
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'personal_sign',
                    data: expect.objectContaining({
                        message: 'Hello', // Decoded from hex '0x48656c6c6f'
                        address: '0x1234567890123456789012345678901234567890',
                    }),
                })
            );
        });

        it('should handle eth_signTypedData_v4 request', async () => {
            // Arrange
            // Must be genuinely signable: dispatchSigningRequest refuses typed data that
            // can't be hashed, so a primaryType absent from `types` no longer gets here.
            const typedData = JSON.stringify({
                domain: { name: 'Test', version: '1', chainId: 1 },
                primaryType: 'Msg',
                types: {
                    EIP712Domain: [
                        { name: 'name', type: 'string' },
                        { name: 'version', type: 'string' },
                        { name: 'chainId', type: 'uint256' },
                    ],
                    Msg: [{ name: 'content', type: 'string' }],
                },
                message: { content: 'hi' },
            });
            const request: RequestArguments = {
                method: 'eth_signTypedData_v4',
                params: ['0x1234567890123456789012345678901234567890', typedData],
            };

            const mockResponse: UIResponse<string> = {
                id: 'test-response-id',
                approved: true,
                data: '0xtypedsignature...',
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toBe('0xtypedsignature...');
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'eth_signTypedData_v4',
                    data: expect.objectContaining({
                        address: '0x1234567890123456789012345678901234567890',
                        typedData,
                    }),
                })
            );
        });

        it('should handle wallet_sendCalls request', async () => {
            // Arrange
            const callsData = {
                version: '1.0',
                from: '0x1234567890123456789012345678901234567890',
                calls: [{ to: '0x0987654321098765432109876543210987654321', value: '0x1000', data: '0x' }],
                chainId: 1,
            };

            const request: RequestArguments = {
                method: 'wallet_sendCalls',
                params: [callsData],
            };

            const mockResponse: UIResponse<{ id: string; chainId: number }> = {
                id: 'test-response-id',
                approved: true,
                data: { id: '0xbatchId', chainId: 1 },
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act
            const result = await signer.request(request);

            // Assert - normalization fills in atomicRequired; the rest is untouched
            expect(result).toEqual({ id: '0xbatchId', chainId: 1 });
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_sendCalls',
                    data: { ...callsData, atomicRequired: false },
                })
            );
        });

        it('should handle a viem v2.0.0 wallet_sendCalls envelope', async () => {
            // Arrange - exactly what viem's sendCalls() sends by default
            const request: RequestArguments = {
                method: 'wallet_sendCalls',
                params: [
                    {
                        atomicRequired: false,
                        calls: [
                            { to: '0x0987654321098765432109876543210987654321', data: '0xdeadbeef', value: undefined },
                        ],
                        capabilities: undefined,
                        chainId: '0x1',
                        from: '0x1234567890123456789012345678901234567890',
                        id: undefined,
                        version: '2.0.0',
                    },
                ],
            };

            (mockUIHandler.request as Mock).mockResolvedValue({
                id: 'test-response-id',
                approved: true,
                data: { id: '0xbatchId', chainId: 1 },
            } satisfies UIResponse<{ id: string; chainId: number }>);

            // Act
            const result = await signer.request(request);

            // Assert - accepted, and normalized onto the same pipeline as v1.0
            expect(result).toEqual({ id: '0xbatchId', chainId: 1 });
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_sendCalls',
                    data: {
                        version: '2.0.0',
                        from: '0x1234567890123456789012345678901234567890',
                        chainId: 1,
                        atomicRequired: false,
                        calls: [{ to: '0x0987654321098765432109876543210987654321', data: '0xdeadbeef' }],
                    },
                })
            );
        });

        it('should reject an eth_sendTransaction without `to` with -32602 and no dialog', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'eth_sendTransaction',
                params: [{ from: '0x1234567890123456789012345678901234567890', data: '0xdeadbeef' }],
            };

            // Act & Assert
            await expect(signer.request(request)).rejects.toMatchObject({
                code: -32602,
                message: expect.stringContaining('to'),
            });
            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        it('should reject an unsupported wallet_sendCalls version with -32602 and no dialog', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'wallet_sendCalls',
                params: [
                    {
                        version: '3.0.0',
                        from: '0x1234567890123456789012345678901234567890',
                        chainId: '0x1',
                        calls: [{ to: '0x0987654321098765432109876543210987654321', data: '0x' }],
                    },
                ],
            };

            // Act & Assert
            await expect(signer.request(request)).rejects.toMatchObject({
                code: -32602,
                message: expect.stringContaining('unsupported version'),
            });
            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        it('should handle eth_sendTransaction request', async () => {
            // Arrange
            const txData = {
                from: '0x1234567890123456789012345678901234567890',
                to: '0x0987654321098765432109876543210987654321',
                value: '0x1000',
                data: '0x',
            };

            const request: RequestArguments = {
                method: 'eth_sendTransaction',
                params: [txData],
            };

            // eth_sendTransaction returns a transaction hash string directly
            const mockResponse: UIResponse<string> = {
                id: 'test-response-id',
                approved: true,
                data: '0xtxhash',
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act
            const result = await signer.request(request);

            // Assert - eth_sendTransaction should return the hash
            expect(result).toBe('0xtxhash');
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'eth_sendTransaction',
                    data: expect.objectContaining({
                        from: txData.from,
                        to: txData.to,
                        value: txData.value,
                        data: txData.data,
                        chainId: 1,
                    }),
                })
            );
        });

        it('should handle wallet_grantPermissions request', async () => {
            // Arrange - Using WalletGrantPermissionsRequest params structure
            const permissionData = {
                expiry: 1234567890,
                spender: '0xspender1234567890123456789012345678901234' as `0x${string}`,
                permissions: {
                    spends: [
                        {
                            limit: '0x1000',
                            period: 'day' as const,
                            token: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as `0x${string}`,
                        },
                    ],
                },
            };

            const request: RequestArguments = {
                method: 'wallet_grantPermissions',
                params: [permissionData],
            };

            const mockResponse: UIResponse = {
                id: 'test-response-id',
                approved: true,
                data: { permissionId: '0xabababababababababababababababababababababababababababababababab' },
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toEqual({
                permissionId: '0xabababababababababababababababababababababababababababababababab',
            });
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_grantPermissions',
                    data: expect.objectContaining({
                        address: '0x1234567890123456789012345678901234567890',
                        chainId: 1,
                        expiry: permissionData.expiry,
                        spender: permissionData.spender,
                        permissions: permissionData.permissions,
                    }),
                })
            );
        });

        it('should hand the UI handler the note of a grant', async () => {
            (mockUIHandler.request as Mock).mockResolvedValue({
                id: 'test-response-id',
                approved: true,
                data: { permissionId: '0xabababababababababababababababababababababababababababababababab' },
            } as UIResponse);

            await signer.request({
                method: 'wallet_grantPermissions',
                params: [
                    {
                        expiry: 1234567890,
                        spender: '0x2222222222222222222222222222222222222222',
                        permissions: { calls: [] },
                        note: 'Daily DCA into ETH',
                    },
                ],
            });

            const uiRequest = (mockUIHandler.request as Mock).mock.calls.at(-1)?.[0] as { data: { note?: string } };
            expect(uiRequest.data.note).toBe('Daily DCA into ETH');
        });

        it('should handle wallet_revokePermissions request', async () => {
            // Arrange - Using WalletRevokePermissionsRequest params structure
            const revokeData = {
                id: '0xabababababababababababababababababababababababababababababababab' as `0x${string}`,
            };

            const request: RequestArguments = {
                method: 'wallet_revokePermissions',
                params: [revokeData],
            };

            const mockResponse: UIResponse = {
                id: 'test-response-id',
                approved: true,
                data: { success: true },
            };

            // Mock the relay permission response with chainId
            (getPermissionFromRelay as Mock).mockResolvedValue({
                hash: '0xabababababababababababababababababababababababababababababababab',
                account: '0x1234567890123456789012345678901234567890',
                spender: '0xspender',
                start: '0',
                end: '9999999999',
                salt: '0',
                calls: [],
                spends: [],
                chainId: '0x1', // Chain ID 1 in hex
            });

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toEqual({ success: true });
            expect(getPermissionFromRelay).toHaveBeenCalledWith(
                '0xabababababababababababababababababababababababababababababababab',
                'test-api-key'
            );
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_revokePermissions',
                    data: expect.objectContaining({
                        permissionId: '0xabababababababababababababababababababababababababababababababab',
                        address: '0x1234567890123456789012345678901234567890',
                        chainId: 1,
                    }),
                })
            );
        });

        it('should handle wallet_setupRecovery request', async () => {
            // Arrange - a proposal, as a dApp naming itself as a guardian sends it
            const guardian = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as const;
            const capabilities = { paymasterService: { url: 'https://paymaster.test.com' } };
            const request: RequestArguments = {
                method: 'wallet_setupRecovery',
                params: [{ recoveries: [{ commitment: guardian, delay: 172_800 }], threshold: 1, capabilities }],
            };

            const outcome = {
                door: 'relay',
                batchId: '0xbabababababababababababababababababababababababababababababababa',
                chains: [{ chainId: 1, status: 'PENDING', txHash: null }],
                skipped: [],
            };
            (mockUIHandler.request as Mock).mockResolvedValue({
                id: 'test-response-id',
                approved: true,
                data: outcome,
            });

            // Act
            const result = await signer.request(request);

            // Assert - the screen gets the validated proposal, the address
            // commitment in the 32-byte form the provider compares, with the
            // connected chain, where it restores the account; the relayed
            // outcome it answers with is what the dApp gets
            expect(result).toEqual(outcome);
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_setupRecovery',
                    data: {
                        address: '0x1234567890123456789012345678901234567890',
                        chainId: 1,
                        recoveries: [{ commitment: `0x${'00'.repeat(12)}${guardian.slice(2)}`, delay: 172_800 }],
                        threshold: 1,
                        capabilities,
                    },
                })
            );
        });

        // Changed on purpose (R16): no params used to open an editor on the
        // current config. The screen only displays and approves now, so a
        // request without the end state has nothing to show.
        it('should refuse wallet_setupRecovery without a config, before any screen opens', async () => {
            await expect(signer.request({ method: 'wallet_setupRecovery' })).rejects.toMatchObject({ code: -32602 });
            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        it('should handle wallet_cancelRecovery request', async () => {
            // Arrange - the veto names the ceremony, nothing else
            const requestId = '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' as const;
            const request: RequestArguments = {
                method: 'wallet_cancelRecovery',
                params: [{ requestId }],
            };

            const outcome = {
                door: 'relay',
                batchId: '0xabababababababababababababababababababababababababababababababab',
                chains: [{ chainId: 84532, status: 'PENDING', txHash: null }],
            };
            (mockUIHandler.request as Mock).mockResolvedValue({
                id: 'test-response-id',
                approved: true,
                data: outcome,
            });

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toEqual(outcome);
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_cancelRecovery',
                    data: {
                        address: '0x1234567890123456789012345678901234567890',
                        chainId: 1,
                        requestId,
                        capabilities: undefined,
                    },
                })
            );
        });

        it('should handle wallet_approveRecovery request as the signed-in guardian', async () => {
            // Arrange - the approval names the ceremony, from the shared link
            const requestId = '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' as const;
            const approval = { collected: 1, threshold: 2, queued: false };
            (mockUIHandler.request as Mock).mockResolvedValue({
                id: 'test-response-id',
                approved: true,
                data: approval,
            });

            // Act
            const result = await signer.request({ method: 'wallet_approveRecovery', params: [{ requestId }] });

            // Assert
            expect(result).toEqual(approval);
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_approveRecovery',
                    data: {
                        address: '0x1234567890123456789012345678901234567890',
                        chainId: 1,
                        requestId,
                    },
                })
            );
        });

        // The account being recovered is the one the app names, not the one
        // signed in on this device: a session does not stand in for it.
        it('should not name the connected account in wallet_startRecovery', async () => {
            vi.spyOn(store.config, 'get').mockReturnValue({
                metadata: mockMetadata,
                version: '1.0.0',
                apiKey: 'test-api-key',
                preference: { recoveryApproveUrl: 'https://wallet.example/recover' },
            });
            (mockUIHandler.request as Mock).mockResolvedValue({ id: 'r', approved: true, data: {} });

            await signer.request({ method: 'wallet_startRecovery', params: [{}] });

            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_startRecovery',
                    data: { account: undefined, chainId: 1, approveUrl: 'https://wallet.example/recover' },
                })
            );
        });

        describe('wallet_addFunds', () => {
            const ACCOUNT = '0x1234567890123456789012345678901234567890';

            beforeEach(() => {
                (mockUIHandler.request as Mock).mockResolvedValue({ id: 'r', approved: true });
            });

            it('opens the receive screen for the session account', async () => {
                // Chain 1 because this file's store mock configures 1 and
                // 11155111: `validateSigningRequest` refuses a chainId the
                // wallet does not carry.
                const result = await signer.request({ method: 'wallet_addFunds', params: [{ chainId: 1 }] });

                expect(result).toBeNull();
                expect(mockUIHandler.request).toHaveBeenCalledWith(
                    expect.objectContaining({
                        type: 'wallet_addFunds',
                        data: expect.objectContaining({
                            address: ACCOUNT,
                            chainId: 1,
                        }),
                    })
                );
            });

            it('falls back to the connected chain when the dapp names none', async () => {
                await signer.request({ method: 'wallet_addFunds' });

                expect(mockUIHandler.request).toHaveBeenCalledWith(
                    expect.objectContaining({ data: expect.objectContaining({ chainId: 1 }) })
                );
            });

            // A dapp naming the destination could point the QR at an address the
            // user does not own, while they are looking at wallet chrome.
            it('ignores a dapp-supplied address and uses the session account', async () => {
                await signer.request({
                    method: 'wallet_addFunds',
                    params: [{ address: '0x9999999999999999999999999999999999999999' }],
                });

                expect(mockUIHandler.request).toHaveBeenCalledWith(
                    expect.objectContaining({ data: expect.objectContaining({ address: ACCOUNT }) })
                );
            });

            // Deposits land off-app, so a close is the normal finish. The
            // handler throws 4001 like its siblings and `dispatchAddFundsRequest`
            // maps it back to null, so the dapp still sees a plain finish.
            it('resolves null when the user closes without approving', async () => {
                (mockUIHandler.request as Mock).mockResolvedValue({ id: 'r', approved: false });

                await expect(signer.request({ method: 'wallet_addFunds' })).resolves.toBeNull();
            });

            // `ReactUIHandler.handleReject` RESOLVES with `{ approved: false }`,
            // and its error boundary routes a render crash through it. Discarding
            // the response told the dapp "screen shown and closed" for a screen
            // that never rendered. A crash carries no 4001, so it must surface.
            it('surfaces a dialog crash instead of reporting a finish', async () => {
                (mockUIHandler.request as Mock).mockResolvedValue({
                    id: 'r',
                    approved: false,
                    error: new Error('The wallet could not display this request: boom'),
                });

                await expect(signer.request({ method: 'wallet_addFunds' })).rejects.toThrow(/could not display/);
            });

            it('refuses a malformed chainId before any screen opens', async () => {
                await expect(
                    signer.request({ method: 'wallet_addFunds', params: [{ chainId: 'base' }] })
                ).rejects.toThrow();

                expect(mockUIHandler.request).not.toHaveBeenCalled();
            });

            // The whole point of the feature: a dapp that names its chains gets
            // a stack of those chains, not of every chain the account works on.
            it('forwards the dapp chains to the screen as numbers', async () => {
                await signer.request({ method: 'wallet_addFunds', params: [{ chains: [1, 11155111] }] });

                expect(mockUIHandler.request).toHaveBeenCalledWith(
                    expect.objectContaining({ data: expect.objectContaining({ chains: [1, 11155111] }) })
                );
            });

            // The QR pins one chain, and the connected chain may be one the dapp
            // just said it does not accept — so the list leads, not the session.
            it('pins the QR to the first chain when only chains is sent', async () => {
                await signer.request({ method: 'wallet_addFunds', params: [{ chains: [11155111, 1] }] });

                expect(mockUIHandler.request).toHaveBeenCalledWith(
                    expect.objectContaining({ data: expect.objectContaining({ chainId: 11155111 }) })
                );
            });

            // Both keys together: chainId says where the QR points, chains says
            // what the stack offers, so an explicit chainId is not overridden.
            it('keeps an explicit chainId alongside chains', async () => {
                await signer.request({ method: 'wallet_addFunds', params: [{ chainId: 1, chains: [11155111, 1] }] });

                expect(mockUIHandler.request).toHaveBeenCalledWith(
                    expect.objectContaining({
                        data: expect.objectContaining({ chainId: 1, chains: [11155111, 1] }),
                    })
                );
            });

            // Absent is not an empty list: with no preference the dialog decides,
            // which is still every chain the account works on. The session's own
            // chain must not leak in here as a one-entry list — that would
            // narrow the no-params case, which is meant to show everything.
            it('leaves chains undefined when the dapp names none', async () => {
                await signer.request({ method: 'wallet_addFunds' });

                expect(mockUIHandler.request).toHaveBeenCalledWith(
                    expect.objectContaining({ data: expect.objectContaining({ chains: undefined }) })
                );
            });

            // A dapp naming Base is saying where it takes deposits, so the row
            // shows Base alone rather than Base plus sixteen it will not credit.
            it('treats a lone chainId as a one-entry chains list', async () => {
                await signer.request({ method: 'wallet_addFunds', params: [{ chainId: 1 }] });

                expect(mockUIHandler.request).toHaveBeenCalledWith(
                    expect.objectContaining({ data: expect.objectContaining({ chainId: 1, chains: [1] }) })
                );
            });

            // An unsupported id in the list would draw an icon-less slot labelled
            // "chain 1337", which reads as a network the user could deposit on.
            it('refuses an unconfigured chain inside chains before any screen opens', async () => {
                await expect(
                    signer.request({ method: 'wallet_addFunds', params: [{ chains: [1, 1337] }] })
                ).rejects.toThrow();

                expect(mockUIHandler.request).not.toHaveBeenCalled();
            });

            it('refuses an empty chains list before any screen opens', async () => {
                await expect(signer.request({ method: 'wallet_addFunds', params: [{ chains: [] }] })).rejects.toThrow();

                expect(mockUIHandler.request).not.toHaveBeenCalled();
            });
        });

        it('should throw error when permission not found in relay', async () => {
            // Arrange
            const revokeData = {
                id: '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd' as `0x${string}`,
            };

            const request: RequestArguments = {
                method: 'wallet_revokePermissions',
                params: [revokeData],
            };

            // Mock the relay to throw an error (permission not found)
            (getPermissionFromRelay as Mock).mockRejectedValue(new Error('Permission not found'));

            // Act & Assert
            await expect(signer.request(request)).rejects.toThrow(
                'Permission not found: 0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd. It may have already been revoked.'
            );
            expect(getPermissionFromRelay).toHaveBeenCalledWith(
                '0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd',
                'test-api-key'
            );
            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        it('should handle wallet_sign request', async () => {
            // Arrange
            // ERC-7871 wallet_sign params: { request: { type: '0x45' | '0x01'; data: { message: string } | TypedData } }
            const signParams = {
                request: {
                    type: '0x45' as const, // Personal sign (EIP-191)
                    data: {
                        message: 'Hello', // UTF-8 message string per ERC-7871
                    },
                },
            };

            const request: RequestArguments = {
                method: 'wallet_sign',
                params: [signParams],
            };

            const mockResponse: UIResponse<string> = {
                id: 'test-response-id',
                approved: true,
                data: '0xwalletsignature...',
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toBe('0xwalletsignature...');
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_sign',
                    data: expect.objectContaining({
                        address: '0x1234567890123456789012345678901234567890',
                        chainId: 1,
                        request: {
                            type: '0x45',
                            data: {
                                message: 'Hello',
                            },
                        },
                    }),
                })
            );
        });

        it('should throw error when user rejects signing request', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'personal_sign',
                params: ['0x48656c6c6f', '0x1234567890123456789012345678901234567890'],
            };

            const mockResponse: UIResponse = {
                id: 'test-response-id',
                approved: false,
                error: UIError.userRejected(),
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // Act & Assert
            await expect(signer.request(request)).rejects.toThrow();
        });

        it('should switch chain successfully', async () => {
            // Arrange
            const switchRequest: RequestArguments = {
                method: 'wallet_switchEthereumChain',
                params: [{ chainId: '0x89' }], // Polygon
            };

            // Mock that chain is available
            vi.spyOn(store, 'getState').mockReturnValue({
                account: {
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    chain: { id: 1 },
                    capabilities: undefined,
                },
                chains: [
                    { id: 1, rpcUrl: 'https://eth-mainnet.rpc.com' },
                    { id: 137, rpcUrl: 'https://polygon-mainnet.rpc.com' },
                ],
                config: {
                    metadata: mockMetadata,
                    version: '1.0.0',
                },
                keys: {},
                callStatuses: {},
            });

            // Act
            const result = await signer.request(switchRequest);

            // Assert
            expect(result).toBeNull();
            expect(store.account.set).toHaveBeenCalledWith({
                chain: { id: 137, rpcUrl: 'https://polygon-mainnet.rpc.com' },
            });
            expect(mockCallback).toHaveBeenCalledWith('chainChanged', '0x89');
        });

        it('should handle wallet_getCallsStatus request', async () => {
            // Arrange
            const callsStatusRequest: RequestArguments = {
                method: 'wallet_getCallsStatus',
                params: ['0xbatchId'],
            };

            const mockCallStatus = { status: 'pending', chainId: 1 };
            const mockEIP5792Response = {
                version: '2.0.0',
                id: '0xbatchId' as `0x${string}`,
                chainId: '0x01' as `0x${string}`,
                status: 100,
                atomic: true,
                receipts: undefined,
            };

            (getCallStatus as Mock).mockReturnValue(mockCallStatus);
            (getCallStatusEIP5792 as Mock).mockReturnValue(mockEIP5792Response);

            // Act
            const result = await signer.request(callsStatusRequest);

            // Assert
            expect(getCallStatusEIP5792).toHaveBeenCalledWith('0xbatchId');
            expect(result).toEqual(mockEIP5792Response);
        });

        it('should forward unknown methods to RPC', async () => {
            // Arrange
            const rpcRequest: RequestArguments = {
                method: 'eth_getBalance',
                params: ['0x1234567890123456789012345678901234567890', 'latest'],
            };

            // Mock chain with RPC URL
            vi.spyOn(store, 'getState').mockReturnValue({
                account: {
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    chain: { id: 1, rpcUrl: 'https://eth-mainnet.rpc.com' },
                    capabilities: undefined,
                },
                chains: [{ id: 1, rpcUrl: 'https://eth-mainnet.rpc.com' }],
                config: { metadata: mockMetadata, version: '1.0.0' },
                keys: {},
                callStatuses: {},
            });

            (fetchRPCRequest as Mock).mockResolvedValue('0x1000');

            // Act
            const result = await signer.request(rpcRequest);

            // Assert
            expect(result).toBe('0x1000');
            expect(fetchRPCRequest).toHaveBeenCalledWith(rpcRequest, 'https://eth-mainnet.rpc.com');
        });
    });

    describe('Unauthenticated Scenarios', () => {
        it('should trigger wallet_connect automatically for eth_requestAccounts', async () => {
            // Arrange
            const mockWalletConnectResponse: UIResponse<{ accounts: { address: string }[] }> = {
                id: 'test-response-id',
                approved: true,
                data: {
                    accounts: [{ address: '0x1234567890123456789012345678901234567890' }],
                },
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockWalletConnectResponse);

            // Act
            const result = await signer.request({
                method: 'eth_requestAccounts',
            });

            // Assert
            expect(result).toEqual(['0x1234567890123456789012345678901234567890']);
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_connect',
                })
            );
        });

        it('should allow wallet_switchEthereumChain when unauthenticated if chain is supported', async () => {
            // Arrange
            vi.spyOn(store, 'getState').mockReturnValue({
                account: {
                    accounts: undefined,
                    chain: undefined,
                    capabilities: undefined,
                },
                chains: [
                    { id: 1, rpcUrl: 'https://eth-mainnet.rpc.com' },
                    { id: 137, rpcUrl: 'https://polygon-mainnet.rpc.com' },
                ],
                config: { metadata: mockMetadata, version: '1.0.0' },
                keys: {},
                callStatuses: {},
            });

            const request: RequestArguments = {
                method: 'wallet_switchEthereumChain',
                params: [{ chainId: '0x89' }],
            };

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toBeNull();
        });

        // The user recovering has no account on this device, so the screen opens
        // with no session behind it and nothing taken from one.
        it('should open wallet_startRecovery with no account on the device', async () => {
            const created = {
                requestId: `0x${'ab'.repeat(32)}`,
                account: '0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD',
                subject: `0x${'44'.repeat(64)}`,
                salt: `0x${'01'.repeat(32)}`,
                expiry: '2030-01-01T00:00:00.000Z',
            };
            vi.spyOn(store.config, 'get').mockReturnValue({
                metadata: mockMetadata,
                version: '1.0.0',
                apiKey: 'test-api-key',
                preference: { recoveryApproveUrl: 'https://wallet.example/recover' },
            });
            (mockUIHandler.request as Mock).mockResolvedValue({ id: 'r', approved: true, data: created });

            const result = await signer.request({
                method: 'wallet_startRecovery',
                params: [{ account: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' }],
            });

            expect(result).toEqual(created);
            expect(mockUIHandler.request).toHaveBeenCalledTimes(1);
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_startRecovery',
                    data: {
                        account: '0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD',
                        chainId: 1,
                        approveUrl: 'https://wallet.example/recover',
                    },
                })
            );
        });

        it("should give wallet_startRecovery the app's recoveryApproveUrl", async () => {
            vi.spyOn(store.config, 'get').mockReturnValue({
                metadata: mockMetadata,
                version: '1.0.0',
                apiKey: 'test-api-key',
                preference: { recoveryApproveUrl: 'https://wallet.example/recover' },
            });
            (mockUIHandler.request as Mock).mockResolvedValue({ id: 'r', approved: true, data: {} });

            await signer.request({ method: 'wallet_startRecovery' });

            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_startRecovery',
                    data: { account: undefined, chainId: 1, approveUrl: 'https://wallet.example/recover' },
                })
            );
        });

        /** The store as it is when the app set `recoveryApproveUrl` to this value. */
        function withApproveUrl(recoveryApproveUrl: unknown) {
            vi.spyOn(store.config, 'get').mockReturnValue({
                metadata: mockMetadata,
                version: '1.0.0',
                apiKey: 'test-api-key',
                preference: { recoveryApproveUrl } as never,
            });
        }

        // A guardian's passkey belongs to this app's domain, so keys' page cannot approve with it.
        it('refuses wallet_startRecovery with -32602 and opens no screen when the app names no guardian page', async () => {
            await expect(signer.request({ method: 'wallet_startRecovery', params: [{}] })).rejects.toMatchObject({
                code: -32602,
                message: expect.stringContaining('set the recoveryApproveUrl preference'),
            });

            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        it.each([
            ['a relative path', '/recover'],
            ['plain http on a public host', 'http://wallet.example/recover'],
            ['a javascript: URL', 'javascript:alert(1)'],
            ['an ftp URL', 'ftp://wallet.example/recover'],
            ['an empty string', ''],
            ['not a string', 42],
        ])(
            'refuses wallet_startRecovery with -32602 and opens no screen when recoveryApproveUrl is %s',
            async (_, url) => {
                withApproveUrl(url);

                await expect(signer.request({ method: 'wallet_startRecovery' })).rejects.toMatchObject({
                    code: -32602,
                    message: expect.stringContaining('absolute https URL'),
                });

                expect(mockUIHandler.request).not.toHaveBeenCalled();
            }
        );

        it.each(['http://localhost:3000/recover', 'http://127.0.0.1:5173/recover'])(
            'accepts %s as a development guardian page',
            async (url) => {
                withApproveUrl(url);
                (mockUIHandler.request as Mock).mockResolvedValue({ id: 'r', approved: true, data: {} });

                await signer.request({ method: 'wallet_startRecovery' });

                expect(mockUIHandler.request).toHaveBeenCalledWith(
                    expect.objectContaining({ data: expect.objectContaining({ approveUrl: url }) })
                );
            }
        );

        it('still builds, handing the UI handler no guardian page, when recoveryApproveUrl is not a valid URL', () => {
            withApproveUrl('javascript:alert(1)');
            const handler: UIHandler = { request: vi.fn(), init: vi.fn() };

            new AppSpecificSigner({
                metadata: mockMetadata,
                uiHandler: handler,
                callback: mockCallback,
                apiKey: 'test-api-key',
            });

            expect(handler.init).toHaveBeenCalledWith(expect.objectContaining({ recoveryApproveUrl: undefined }));
        });

        it('should throw unauthorized error for unknown methods when unauthenticated', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'personal_sign',
                params: ['0x48656c6c6f', '0x1234567890123456789012345678901234567890'],
            };

            // Act & Assert
            await expect(signer.request(request)).rejects.toThrow();
        });
    });

    describe('Cleanup', () => {
        it('should cleanup UI handler and signer resources', async () => {
            // Arrange
            const handshakeRequest: RequestArguments = {
                method: 'wallet_connect',
                params: [{ version: '1.0', capabilities: {} }],
            };

            const mockHandshakeResponse: UIResponse<{ accounts: { address: string }[] }> = {
                id: 'test-response-id',
                approved: true,
                data: {
                    accounts: [{ address: '0x1234567890123456789012345678901234567890' }],
                },
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockHandshakeResponse);
            await signer.handshake(handshakeRequest);

            // Act
            await signer.cleanup();

            // Assert
            expect(mockUIHandler.cleanup).toHaveBeenCalled();
            expect(store.account.clear).toHaveBeenCalled();
        });

        // The account the handshake persisted must go even when the host UI
        // fails to tear down.
        it('clears the signer state when uiHandler.cleanup throws', async () => {
            (mockUIHandler.cleanup as Mock).mockRejectedValue(new Error('unmount failed'));

            await expect(signer.cleanup()).rejects.toThrow('unmount failed');
            expect(store.account.clear).toHaveBeenCalled();
        });

        it('should handle cleanup when uiHandler.cleanup is undefined', async () => {
            // Arrange
            const handlerWithoutCleanup: UIHandler = {
                request: vi.fn().mockResolvedValue({
                    approved: true,
                    data: {
                        accounts: [{ address: '0x1234567890123456789012345678901234567890' }],
                    },
                }),
            };

            const signerWithoutCleanup = new AppSpecificSigner({
                metadata: mockMetadata,
                uiHandler: handlerWithoutCleanup,
                callback: mockCallback,
                apiKey: 'test-api-key',
            });

            await signerWithoutCleanup.handshake({ method: 'wallet_connect', params: [] });

            // Act & Assert - Should not throw
            await expect(signerWithoutCleanup.cleanup()).resolves.not.toThrow();
        });
    });

    describe('wallet_connect Flow', () => {
        beforeEach(async () => {
            // Perform handshake first
            const handshakeRequest: RequestArguments = {
                method: 'wallet_connect',
                params: [{ version: '1.0', capabilities: {} }],
            };

            const mockHandshakeResponse: UIResponse<{ accounts: { address: string }[] }> = {
                id: 'test-response-id',
                approved: true,
                data: {
                    accounts: [{ address: '0x1234567890123456789012345678901234567890' }],
                },
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockHandshakeResponse);
            await signer.handshake(handshakeRequest);

            // Reset mock call history
            vi.clearAllMocks();
        });

        it('should handle wallet_connect when already authenticated', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'wallet_connect',
                params: [{ version: '1.0', capabilities: { signInWithEthereum: { nonce: '123', chainId: '0x1' } } }],
            };

            const mockResponse: UIResponse<{ accounts: { address: string }[] }> = {
                id: 'test-response-id',
                approved: true,
                data: {
                    accounts: [{ address: '0x1234567890123456789012345678901234567890' }],
                },
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockResponse);

            // The initial connect already consumed its cached handshake response (JAWProvider
            // pairs handshake with signer.request); a fresh SIWE wallet_connect must re-prompt.
            (signer as unknown as { pendingWalletConnectResponse: unknown }).pendingWalletConnectResponse = null;

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toEqual({
                accounts: [{ address: '0x1234567890123456789012345678901234567890' }],
            });
            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'wallet_connect',
                    data: expect.objectContaining({
                        capabilities: { signInWithEthereum: { nonce: '123', chainId: '0x1' } },
                    }),
                })
            );
        });
    });

    describe('Simple RPC Methods', () => {
        beforeEach(async () => {
            // Perform handshake first
            const handshakeRequest: RequestArguments = {
                method: 'wallet_connect',
                params: [{ version: '1.0', capabilities: {} }],
            };

            const mockHandshakeResponse: UIResponse<{ accounts: { address: string }[] }> = {
                id: 'test-response-id',
                approved: true,
                data: {
                    accounts: [{ address: '0x1234567890123456789012345678901234567890' }],
                },
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockHandshakeResponse);
            await signer.handshake(handshakeRequest);

            // Reset mock call history
            vi.clearAllMocks();
        });

        it('should return first account for eth_coinbase', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'eth_coinbase',
            };

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toBe('0x1234567890123456789012345678901234567890');
        });

        it('should return chain id number for net_version', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'net_version',
            };

            // Act
            const result = await signer.request(request);

            // Assert
            expect(result).toBe(1);
        });
    });

    describe('Error Handling', () => {
        beforeEach(async () => {
            // Perform handshake first
            const handshakeRequest: RequestArguments = {
                method: 'wallet_connect',
                params: [{ version: '1.0', capabilities: {} }],
            };

            const mockHandshakeResponse: UIResponse<{ accounts: { address: string }[] }> = {
                id: 'test-response-id',
                approved: true,
                data: {
                    accounts: [{ address: '0x1234567890123456789012345678901234567890' }],
                },
            };

            (mockUIHandler.request as Mock).mockResolvedValue(mockHandshakeResponse);
            await signer.handshake(handshakeRequest);

            // Reset mock call history
            vi.clearAllMocks();
        });

        it('should throw unsupported method error for eth_sign', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'eth_sign',
                params: ['0x1234567890123456789012345678901234567890', '0x48656c6c6f'],
            };

            // Act & Assert
            await expect(signer.request(request)).rejects.toMatchObject({
                code: 4200,
                message: 'The requested method is not supported by this Ethereum provider.',
            });
        });

        it('should throw unsupported method error for unknown wallet_* methods', async () => {
            // Arrange
            const request: RequestArguments = {
                method: 'wallet_unknownMethod',
                params: [],
            };

            // Act & Assert
            await expect(signer.request(request)).rejects.toMatchObject({
                code: 4200,
            });
        });

        it('should throw error when RPC URL is not set', async () => {
            // Arrange
            vi.spyOn(store, 'getState').mockReturnValue({
                account: {
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    chain: { id: 1 }, // No rpcUrl
                    capabilities: undefined,
                },
                chains: [{ id: 1 }], // No rpcUrl
                config: { metadata: mockMetadata, version: '1.0.0' },
                keys: {},
                callStatuses: {},
            });

            // Manually set authenticated state
            (signer as any).accounts = ['0x1234567890123456789012345678901234567890'];
            (signer as any).chain = { id: 1 };

            const request: RequestArguments = {
                method: 'eth_getBalance',
                params: ['0x1234567890123456789012345678901234567890', 'latest'],
            };

            // Act & Assert
            await expect(signer.request(request)).rejects.toThrow('No RPC URL set for chain');
        });
    });

    // Integration cover for the claim that matters: an unsignable payload is refused at
    // the RPC boundary, so the caller gets -32602 and NO dialog is ever shown. Testing
    // the validator alone would not prove the UI handler stays untouched.
    describe('unsignable typed data never reaches the UI', () => {
        const SIGNABLE = JSON.stringify({
            domain: { name: 'Test', version: '1', chainId: 1 },
            primaryType: 'Msg',
            types: {
                EIP712Domain: [
                    { name: 'name', type: 'string' },
                    { name: 'version', type: 'string' },
                    { name: 'chainId', type: 'uint256' },
                ],
                Msg: [{ name: 'content', type: 'string' }],
            },
            message: { content: 'hi' },
        });

        beforeEach(async () => {
            (mockUIHandler.request as Mock).mockResolvedValue({
                id: 'test-response-id',
                approved: true,
                data: { accounts: [{ address: '0x1234567890123456789012345678901234567890' }] },
            });
            await signer.handshake({ method: 'wallet_connect', params: [{ version: '1.0', capabilities: {} }] });
            (mockUIHandler.request as Mock).mockClear();
        });

        it.each([
            ['types missing entirely', '{"primaryType":"Permit","message":{}}'],
            ['primaryType absent from types', '{"primaryType":"Permit","types":{"Other":[]},"message":{}}'],
            ['types is not an object', '{"primaryType":"Permit","types":"nope","message":{}}'],
            ['payload is null', 'null'],
            ['payload is an array', '[]'],
            ['payload is a bare number', '42'],
            ['payload is not JSON', 'not json at all'],
        ])('rejects %s with -32602 and opens no dialog', async (_label, typedData) => {
            await expect(
                signer.request({
                    method: 'eth_signTypedData_v4',
                    params: ['0x1234567890123456789012345678901234567890', typedData],
                })
            ).rejects.toMatchObject({ code: -32602 });

            // The load-bearing assertion: no dialog for a request that cannot succeed.
            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        // A revocation is built entirely from the stored permission, so a request that names no
        // usable permission cannot succeed. Both signers used to guard the relay lookup with
        // `if (permissionId)`, which skipped the check for exactly the input that needed it: an
        // empty id reached the UI, which rendered an empty permission and offered to sign it.
        it.each([
            ['missing', undefined],
            ['an empty string', ''],
            ['a bare 0x', '0x'],
            ['too short', '0xdeadbeef'],
            ['not hex', `0x${'zz'.repeat(32)}`],
        ])('rejects a revoke id that is %s with -32602 and opens no dialog', async (_label, id) => {
            await expect(
                signer.request({
                    method: 'wallet_revokePermissions',
                    params: [{ id, address: '0x1234567890123456789012345678901234567890' }],
                } as never)
            ).rejects.toMatchObject({ code: -32602 });

            // The load-bearing assertion: no dialog for a request that cannot succeed.
            expect(mockUIHandler.request).not.toHaveBeenCalled();
            // And the relay is never consulted for an id that can't be one.
            expect(getPermissionFromRelay).not.toHaveBeenCalled();
        });

        // The veto is about one ceremony, so a request that names no usable
        // request id cannot succeed. Refused at the same boundary as a revoke id.
        it.each([
            ['missing', undefined],
            ['an empty string', ''],
            ['a bare 0x', '0x'],
            ['too short', '0xdeadbeef'],
            ['not hex', `0x${'zz'.repeat(32)}`],
        ])('rejects a recovery request id that is %s with -32602 and opens no dialog', async (_label, requestId) => {
            await expect(
                signer.request({ method: 'wallet_cancelRecovery', params: [{ requestId }] } as never)
            ).rejects.toMatchObject({ code: -32602 });

            // The load-bearing assertion: no dialog for a request that cannot succeed.
            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        // A guardian's approval is about one ceremony too.
        it.each([
            ['missing', undefined],
            ['an empty string', ''],
            ['too short', '0xdeadbeef'],
        ])('rejects an approval whose request id is %s with -32602 and opens no dialog', async (_label, requestId) => {
            await expect(
                signer.request({ method: 'wallet_approveRecovery', params: [{ requestId }] } as never)
            ).rejects.toMatchObject({ code: -32602 });

            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        it.each([
            ['truncated', '0xabc'],
            ['not a string', 42],
        ])('rejects a recovery start whose account is %s with -32602 and opens no dialog', async (_label, account) => {
            await expect(
                signer.request({ method: 'wallet_startRecovery', params: [{ account }] } as never)
            ).rejects.toMatchObject({ code: -32602 });

            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        // A proposal the editor could never show as valid is refused the same way.
        it.each([
            ['an empty method list', { recoveries: [] }],
            [
                'a commitment that is neither a key nor an address',
                { recoveries: [{ commitment: '0xdeadbeef', delay: 60 }] },
            ],
            [
                'a threshold above the methods proposed',
                { recoveries: [{ commitment: '0x1234567890123456789012345678901234567890', delay: 60 }], threshold: 2 },
            ],
        ])('rejects a recovery proposal with %s with -32602 and opens no dialog', async (_label, proposal) => {
            await expect(signer.request({ method: 'wallet_setupRecovery', params: [proposal] })).rejects.toMatchObject({
                code: -32602,
            });

            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        // A checker is part of the permission the user signs. A malformed one used to reach the
        // grant screen, which drew it, estimated a fee without it and failed only on Confirm.
        it.each([
            ['too short', '0x1234'],
            ['not a string', 42],
            ['not hex', `0x${'zz'.repeat(20)}`],
        ])('rejects a grant whose call checker is %s with -32602 and opens no dialog', async (_label, checker) => {
            await expect(
                signer.request({
                    method: 'wallet_grantPermissions',
                    params: [
                        {
                            expiry: 2_000_000_000,
                            spender: '0x2222222222222222222222222222222222222222',
                            permissions: {
                                calls: [
                                    {
                                        target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
                                        functionSignature: 'transfer(address,uint256)',
                                        checker,
                                    },
                                ],
                            },
                        },
                    ],
                } as never)
            ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('permissions.calls[0].checker') });

            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        // Every call is checked, not only the first: a good first call must not carry a bad second
        // checker past the guard.
        it('rejects a grant whose second call checker is malformed, naming that call', async () => {
            await expect(
                signer.request({
                    method: 'wallet_grantPermissions',
                    params: [
                        {
                            expiry: 2_000_000_000,
                            spender: '0x2222222222222222222222222222222222222222',
                            permissions: {
                                calls: [
                                    {
                                        target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
                                        functionSignature: 'transfer(address,uint256)',
                                        checker: '0x398b9d939E7E616E03eA99601c835C920621B2ca',
                                    },
                                    {
                                        target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
                                        functionSignature: 'approve(address,uint256)',
                                        checker: '0x1234',
                                    },
                                ],
                            },
                        },
                    ],
                } as never)
            ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('permissions.calls[1].checker') });

            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        // The grant screen names a call by its functionSignature, but the selector is what gets
        // signed. A pair that disagrees would show the user one function and grant another.
        it.each<[string, unknown, unknown]>([
            ['a harmless label on setApprovalForAll', '0xa22cb465', 'balanceOf(address)'],
            ['a label that does not parse', '0xa9059cbb', 'not a signature'],
            ['a harmless label that is not a string', '0xa22cb465', ['balanceOf(address)']],
            ['a label that hashes to the any-function selector', undefined, 'fba3b554e(uint256)'],
            ['a selector the encoder cannot read', '0XA22CB465', 'setApprovalForAll(address,bool)'],
        ])('rejects a grant with %s with -32602 and opens no dialog', async (_label, selector, functionSignature) => {
            await expect(
                signer.request({
                    method: 'wallet_grantPermissions',
                    params: [
                        {
                            expiry: 2_000_000_000,
                            spender: '0x2222222222222222222222222222222222222222',
                            permissions: {
                                calls: [
                                    {
                                        target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
                                        functionSignature: 'transfer(address,uint256)',
                                    },
                                    {
                                        target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
                                        selector,
                                        functionSignature,
                                    },
                                ],
                            },
                        },
                    ],
                } as never)
            ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('permissions.calls[1]') });

            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        it.each([
            ['a matching pair', { selector: '0xa9059cbb', functionSignature: 'transfer(address,uint256)' }],
            ['an uppercase selector', { selector: '0xA9059CBB', functionSignature: 'transfer(address,uint256)' }],
            [
                'a signature with parameter names',
                { selector: '0xa9059cbb', functionSignature: 'transfer(address to, uint256 amount)' },
            ],
            ['a selector alone', { selector: '0xa22cb465' }],
            ['a signature alone', { functionSignature: 'setApprovalForAll(address,bool)' }],
        ])('opens the grant dialog for %s', async (_label, call) => {
            (mockUIHandler.request as Mock).mockResolvedValue({ id: 'test-response-id', approved: true, data: {} });

            await signer.request({
                method: 'wallet_grantPermissions',
                params: [
                    {
                        expiry: 2_000_000_000,
                        spender: '0x2222222222222222222222222222222222222222',
                        permissions: { calls: [{ target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', ...call }] },
                    },
                ],
            } as never);

            expect(mockUIHandler.request).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'wallet_grantPermissions' })
            );
        });

        // ERC-7871 wallet_sign 0x01 reaches the same EIP-712 dialog, so it must be
        // refused at the same boundary rather than only eth_signTypedData_v4.
        it.each([
            ['types missing entirely', { primaryType: 'Permit', message: {} }],
            ['primaryType absent from types', { primaryType: 'Permit', types: { Other: [] }, message: {} }],
        ])('rejects wallet_sign 0x01 with %s and opens no dialog', async (_label, payload) => {
            await expect(
                signer.request({
                    method: 'wallet_sign',
                    params: [
                        {
                            address: '0x1234567890123456789012345678901234567890',
                            request: { type: '0x01', data: payload },
                        },
                    ],
                })
            ).rejects.toMatchObject({ code: -32602 });

            expect(mockUIHandler.request).not.toHaveBeenCalled();
        });

        it('still opens the dialog for a signable payload', async () => {
            (mockUIHandler.request as Mock).mockResolvedValue({ id: 'x', approved: true, data: '0xsig' });

            const result = await signer.request({
                method: 'eth_signTypedData_v4',
                params: ['0x1234567890123456789012345678901234567890', SIGNABLE],
            });

            expect(result).toBe('0xsig');
            expect(mockUIHandler.request).toHaveBeenCalledTimes(1);
        });
    });
});
