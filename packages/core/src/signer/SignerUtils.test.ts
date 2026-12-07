import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
    getCachedWalletConnectResponse,
    DEFAULT_AUTH_TTL,
    normalizeAuthTTL,
    assertSignableTypedData,
} from './SignerUtils.js';
import { store, sdkstore } from '../store/index.js';
import { SDK_VERSION } from '../sdk-info.js';

describe('SignerUtils', () => {
    beforeEach(() => {
        // Reset store state before each test
        sdkstore.setState(
            {
                chains: [],
                keys: {},
                account: {},
                config: { version: SDK_VERSION },
                callStatuses: {},
            },
            true
        );
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    describe('normalizeAuthTTL', () => {
        it('should return DEFAULT_AUTH_TTL for undefined', () => {
            expect(normalizeAuthTTL(undefined)).toBe(DEFAULT_AUTH_TTL);
        });

        it('should return 0 for NaN', () => {
            expect(normalizeAuthTTL(NaN)).toBe(0);
        });

        it('should return 0 for negative numbers', () => {
            expect(normalizeAuthTTL(-1)).toBe(0);
            expect(normalizeAuthTTL(-100)).toBe(0);
            expect(normalizeAuthTTL(-999999)).toBe(0);
        });

        it('should return 0 for zero', () => {
            expect(normalizeAuthTTL(0)).toBe(0);
        });

        it('should return the value for positive numbers', () => {
            expect(normalizeAuthTTL(1)).toBe(1);
            expect(normalizeAuthTTL(3600)).toBe(3600);
            expect(normalizeAuthTTL(86400)).toBe(86400);
        });

        it('should return DEFAULT_AUTH_TTL for Infinity', () => {
            expect(normalizeAuthTTL(Infinity)).toBe(DEFAULT_AUTH_TTL);
        });

        it('should return DEFAULT_AUTH_TTL for -Infinity', () => {
            expect(normalizeAuthTTL(-Infinity)).toBe(DEFAULT_AUTH_TTL);
        });
    });

    describe('getCachedWalletConnectResponse', () => {
        describe('when no accounts exist', () => {
            it('should return null', async () => {
                const result = await getCachedWalletConnectResponse();
                expect(result).toBeNull();
            });
        });

        describe('when accounts exist without connectedAt timestamp', () => {
            it('should return cached response (backwards compatibility)', async () => {
                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                });

                const result = await getCachedWalletConnectResponse();

                expect(result).not.toBeNull();
                expect(result?.accounts).toHaveLength(1);
                expect(result?.accounts[0].address).toBe('0x1234567890123456789012345678901234567890');
            });
        });

        describe('authTTL validation', () => {
            it('should use DEFAULT_AUTH_TTL when authTTL is undefined', async () => {
                vi.useFakeTimers();
                const now = Date.now();
                vi.setSystemTime(now);

                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    connectedAt: now,
                });

                // Advance time to just before expiry (default is 24 hours)
                vi.setSystemTime(now + DEFAULT_AUTH_TTL * 1000 - 1000);

                const result = await getCachedWalletConnectResponse();
                expect(result).not.toBeNull();
            });

            it('should expire after DEFAULT_AUTH_TTL when authTTL is undefined', async () => {
                vi.useFakeTimers();
                const now = Date.now();
                vi.setSystemTime(now);

                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    connectedAt: now,
                });

                // Advance time past expiry
                vi.setSystemTime(now + DEFAULT_AUTH_TTL * 1000 + 1000);

                const result = await getCachedWalletConnectResponse();
                expect(result).toBeNull();
                // Verify account was cleared
                expect(store.account.get().accounts).toBeUndefined();
            });

            it('should respect custom positive authTTL (not expired)', async () => {
                vi.useFakeTimers();
                const now = Date.now();
                vi.setSystemTime(now);

                const customTTL = 3600; // 1 hour
                store.config.set({ preference: { authTTL: customTTL } });
                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                });

                // Just before expiry - should still be valid
                vi.setSystemTime(now + customTTL * 1000 - 1000);
                const result = await getCachedWalletConnectResponse();
                expect(result).not.toBeNull();
            });

            it('should respect custom positive authTTL (expired)', async () => {
                vi.useFakeTimers();
                const now = Date.now();
                vi.setSystemTime(now);

                const customTTL = 3600; // 1 hour
                store.config.set({ preference: { authTTL: customTTL } });
                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                });

                // After expiry - should be null
                vi.setSystemTime(now + customTTL * 1000 + 1000);
                const result = await getCachedWalletConnectResponse();
                expect(result).toBeNull();
                expect(store.account.get().accounts).toBeUndefined();
            });

            it('should expire immediately when authTTL is 0', async () => {
                vi.useFakeTimers();
                const now = Date.now();
                vi.setSystemTime(now);

                store.config.set({ preference: { authTTL: 0 } });
                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    connectedAt: now,
                });

                // Even at the same instant, TTL of 0 means expired
                const result = await getCachedWalletConnectResponse();
                expect(result).toBeNull();
                expect(store.account.get().accounts).toBeUndefined();
            });

            it('should treat negative authTTL as 0 (immediate expiration)', async () => {
                vi.useFakeTimers();
                const now = Date.now();
                vi.setSystemTime(now);

                store.config.set({ preference: { authTTL: -100 } });
                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    connectedAt: now,
                });

                const result = await getCachedWalletConnectResponse();
                expect(result).toBeNull();
                expect(store.account.get().accounts).toBeUndefined();
            });

            it('should treat large negative authTTL as 0 (immediate expiration)', async () => {
                vi.useFakeTimers();
                const now = Date.now();
                vi.setSystemTime(now);

                store.config.set({ preference: { authTTL: -999999 } });
                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    connectedAt: now,
                });

                const result = await getCachedWalletConnectResponse();
                expect(result).toBeNull();
            });

            it('should treat NaN authTTL as 0 (immediate expiration)', async () => {
                vi.useFakeTimers();
                const now = Date.now();
                vi.setSystemTime(now);

                store.config.set({ preference: { authTTL: NaN } });
                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    connectedAt: now,
                });

                const result = await getCachedWalletConnectResponse();
                expect(result).toBeNull();
                expect(store.account.get().accounts).toBeUndefined();
            });

            it('should use DEFAULT_AUTH_TTL when authTTL is Infinity', async () => {
                vi.useFakeTimers();
                const now = Date.now();
                vi.setSystemTime(now);

                store.config.set({ preference: { authTTL: Infinity } });
                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    connectedAt: now,
                });

                // Advance time past DEFAULT_AUTH_TTL (24 hours)
                vi.setSystemTime(now + DEFAULT_AUTH_TTL * 1000 + 1000);

                const result = await getCachedWalletConnectResponse();
                expect(result).toBeNull();
                expect(store.account.get().accounts).toBeUndefined();
            });
        });

        describe('connectedAt edge cases', () => {
            it('should handle connectedAt = 0 (epoch timestamp) as valid', async () => {
                vi.useFakeTimers();
                // Set current time to 1 hour after epoch
                const oneHour = 60 * 60 * 1000;
                vi.setSystemTime(oneHour);

                // Manually set connectedAt to 0 (epoch) by directly manipulating store
                sdkstore.setState((state) => ({
                    ...state,
                    account: {
                        accounts: ['0x1234567890123456789012345678901234567890'],
                        connectedAt: 0,
                    },
                }));

                // With default TTL of 24 hours, session should still be valid
                const result = await getCachedWalletConnectResponse();
                expect(result).not.toBeNull();
            });

            it('should expire session with connectedAt = 0 after TTL passes', async () => {
                vi.useFakeTimers();
                // Set current time to 25 hours after epoch (past default 24h TTL)
                const twentyFiveHours = 25 * 60 * 60 * 1000;
                vi.setSystemTime(twentyFiveHours);

                // Manually set connectedAt to 0 (epoch)
                sdkstore.setState((state) => ({
                    ...state,
                    account: {
                        accounts: ['0x1234567890123456789012345678901234567890'],
                        connectedAt: 0,
                    },
                }));

                const result = await getCachedWalletConnectResponse();
                expect(result).toBeNull();
            });
        });

        describe('empty accounts edge cases', () => {
            it('should return null for empty accounts array', async () => {
                sdkstore.setState((state) => ({
                    ...state,
                    account: {
                        accounts: [],
                        connectedAt: Date.now(),
                    },
                }));

                const result = await getCachedWalletConnectResponse();
                expect(result).toBeNull();
            });
        });

        describe('response structure', () => {
            it('should return correct wallet connect response format without capabilities', async () => {
                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    connectedAt: Date.now(),
                });

                const result = await getCachedWalletConnectResponse();

                expect(result).toEqual({
                    accounts: [
                        {
                            address: '0x1234567890123456789012345678901234567890',
                        },
                    ],
                });
            });

            it('should not include capabilities even when stored', async () => {
                const capabilities = {
                    signInWithEthereum: { message: 'test', signature: '0x123' as `0x${string}` },
                };

                store.account.set({
                    accounts: ['0x1234567890123456789012345678901234567890'],
                    capabilities,
                    connectedAt: Date.now(),
                });

                const result = await getCachedWalletConnectResponse();

                expect(result?.accounts[0].capabilities).toBeUndefined();
            });

            it('should return multiple accounts without capabilities', async () => {
                const capabilities = {
                    signInWithEthereum: { message: 'test', signature: '0x123' as `0x${string}` },
                };

                store.account.set({
                    accounts: [
                        '0x1234567890123456789012345678901234567890',
                        '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
                    ],
                    capabilities,
                    connectedAt: Date.now(),
                });

                const result = await getCachedWalletConnectResponse();

                expect(result?.accounts).toHaveLength(2);
                expect(result?.accounts[0].capabilities).toBeUndefined();
                expect(result?.accounts[1].capabilities).toBeUndefined();
            });
        });
    });
});

describe('assertSignableTypedData', () => {
    const VALID = JSON.stringify({
        domain: { name: 'Example', version: '1', chainId: 1 },
        primaryType: 'Permit',
        types: {
            EIP712Domain: [
                { name: 'name', type: 'string' },
                { name: 'version', type: 'string' },
                { name: 'chainId', type: 'uint256' },
            ],
            Permit: [
                { name: 'owner', type: 'address' },
                { name: 'value', type: 'uint256' },
            ],
        },
        message: { owner: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', value: '1' },
    });

    it('accepts a signable payload', () => {
        expect(() => assertSignableTypedData(VALID)).not.toThrow();
    });

    it('accepts an object payload as well as a JSON string', () => {
        expect(() => assertSignableTypedData(JSON.parse(VALID))).not.toThrow();
    });

    // No signature can be produced for any of these, so the request is refused before a
    // dialog opens. Messages are asserted verbatim-ish: they are the wallet's own API
    // surface, not a passthrough of whatever wording viem happens to use this version.
    it.each([
        ['types missing entirely', '{"primaryType":"Permit","message":{}}', /is missing "types"/],
        [
            'primaryType absent from types',
            '{"primaryType":"Permit","types":{"Other":[]},"message":{}}',
            /"primaryType" "Permit" is not defined in "types"/,
        ],
        ['types is not an object', '{"primaryType":"Permit","types":"nope","message":{}}', /"types" must be an object/],
        ['payload is null literal', 'null', /typed data must be an object/],
        ['payload is an array', '[]', /typed data must be an object/],
        ['payload is a bare number', '42', /typed data must be an object/],
        ['primaryType is not a string', '{"types":{},"primaryType":7}', /"primaryType" must be a non-empty string/],
        ['primaryType is empty', '{"types":{},"primaryType":""}', /"primaryType" must be a non-empty string/],
    ])('rejects %s', (_label, payload, expected) => {
        expect(() => assertSignableTypedData(payload)).toThrow(expected);
    });

    // The account contract never accepts a signature over these, so the request is
    // refused before the approval dialog rather than after the user confirms.
    it.each(['permit', 'HyperliquidTransaction:UsdSend'])('rejects the unsignable primary type %j', (primaryType) => {
        const payload = JSON.parse(VALID);
        payload.primaryType = primaryType;
        payload.types = { EIP712Domain: payload.types.EIP712Domain, [primaryType]: payload.types.Permit };
        try {
            assertSignableTypedData(payload);
            throw new Error('expected a throw');
        } catch (error) {
            const e = error as { code?: number; message: string; data?: { primaryType?: string } };
            expect(e.code).toBe(-32602);
            expect(e.message).toContain(JSON.stringify(primaryType));
            expect(e.data?.primaryType).toBe(primaryType);
        }
    });

    it.each([
        ['EIP712Domain as the primary type', { primaryType: 'EIP712Domain' }, '"EIP712Domain"'],
        [
            'a field name whose closing paren reorders the contents type',
            {
                primaryType: 'Permit',
                types: {
                    Permit: [
                        { name: 'owner', type: 'Holder' },
                        { name: 'x)', type: 'uint256' },
                    ],
                    Holder: [{ name: 'wallet', type: 'address' }],
                },
                message: { owner: { wallet: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' }, 'x)': '1' },
            },
            '"x)"',
        ],
        [
            'a field without a name next to a closing paren that reorders the contents type',
            {
                primaryType: 'Permit',
                types: {
                    Permit: [{ name: 'owner', type: 'Holder' }, { type: 'uint256' }, { name: 'x)', type: 'uint256' }],
                    Holder: [{ name: 'wallet', type: 'address' }],
                },
                message: {
                    owner: { wallet: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' },
                    'x)': '1',
                    undefined: '2',
                },
            },
            '"x)"',
        ],
        [
            'a dependency whose struct name is not made of word characters',
            {
                primaryType: 'Mail',
                types: { Mail: [{ name: 'p', type: 'Per$son' }], Per$son: [{ name: 'n', type: 'string' }] },
                message: { p: { n: 'x' } },
            },
            '"Per$son"',
        ],
        [
            'a dependency whose struct name is not made of word characters, as an array viem reads from a trailing "]"',
            {
                primaryType: 'Mail',
                types: { Mail: [{ name: 'p', type: 'Per$son]' }], Per$son: [{ name: 'n', type: 'string' }] },
                message: { p: [{ n: 'x' }] },
            },
            '"Per$son"',
        ],
        [
            'a dependency named "Foo]", a key viem hashes as a struct before reading it as an array',
            {
                primaryType: 'Mail',
                types: { Mail: [{ name: 'p', type: 'Foo]' }], 'Foo]': [{ name: 'n', type: 'string' }] },
                message: { p: { n: 'x' } },
            },
            '"Foo]"',
        ],
        [
            'an array of a dependency named "Foo]"',
            {
                primaryType: 'Mail',
                types: { Mail: [{ name: 'p', type: 'Foo][]' }], 'Foo]': [{ name: 'n', type: 'string' }] },
                message: { p: [{ n: 'x' }] },
            },
            '"Foo]"',
        ],
        [
            'a field typed "0]", which viem hashes as an array of the struct "0" (ENGR-1588)',
            {
                primaryType: 'Mail',
                types: { Mail: [{ name: 'p', type: '0]' }], '0': [{ name: 'n', type: 'string' }] },
                message: { p: [{ n: 'x' }] },
            },
            '"0]"',
        ],
        [
            'a field name that is not a string, whose closing paren reorders the contents type',
            {
                primaryType: 'Permit',
                types: {
                    Permit: [
                        { name: 'owner', type: 'Holder' },
                        { name: ['x)'], type: 'uint256' },
                    ],
                    Holder: [{ name: 'wallet', type: 'address' }],
                },
                message: { owner: { wallet: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' }, 'x)': '1' },
            },
            'a ")" in the types reorders the contents type',
        ],
    ])('rejects %s with invalid params', (_label, change, named) => {
        const payload = { ...JSON.parse(VALID), ...change };
        if (change.primaryType === 'EIP712Domain') payload.message = payload.domain;
        try {
            assertSignableTypedData(payload);
            throw new Error('expected a throw');
        } catch (error) {
            const e = error as { code?: number; message: string };
            expect(e.code).toBe(-32602);
            expect(e.message).toContain(named);
            expect(e.message).not.toContain('undefined');
        }
    });

    // These sign on main: the contents type and the hash only read the types the primary type reaches.
    it.each([
        [
            'a closing paren the contents type keeps in place',
            { Permit: [{ name: 'a)b', type: 'uint256' }] },
            { 'a)b': '1' },
        ],
        ['a type that is a string', { Junk: 'x' }, {}],
        ['a type that is null', { Junk: null }, {}],
        ['a type with a null field', { Junk: [null] }, {}],
        ['a type with a field without a name', { Junk: [{ type: 'uint256' }] }, {}],
        ['a closing paren in a type nothing reaches', { Unused: [{ name: 'a)b', type: 'uint256' }] }, {}],
        [
            'an array of a struct, fixed and dynamic',
            { Permit: [{ name: 'h', type: 'Holder[2][]' }], Holder: [{ name: 'n', type: 'string' }] },
            { h: [[{ n: 'x' }, { n: 'y' }]] },
        ],
        [
            'a malformed array suffix in a type nothing reaches',
            { Unused: [{ name: 'p', type: 'Holder]' }], Holder: [{ name: 'n', type: 'string' }] },
            {},
        ],
        [
            'a struct named outside word characters that nothing reaches',
            { Per$son: [{ name: 'n', type: 'string' }] },
            {},
        ],
    ])('accepts %s', (_label, types, message) => {
        const payload = JSON.parse(VALID);
        payload.types = { ...payload.types, ...types };
        payload.message = { ...payload.message, ...message };
        expect(() => assertSignableTypedData(payload)).not.toThrow();
    });

    it('rejects a non-JSON string', () => {
        expect(() => assertSignableTypedData('not json at all')).toThrow(/not valid JSON/i);
    });

    it('names the declared types so the author can see what is missing', () => {
        try {
            assertSignableTypedData('{"primaryType":"Permit","types":{"Other":[],"Extra":[]},"message":{}}');
            throw new Error('expected a throw');
        } catch (error) {
            const e = error as { message: string; data?: { primaryType?: string; definedTypes?: string[] } };
            expect(e.data?.primaryType).toBe('Permit');
            expect(e.data?.definedTypes).toEqual(['Other', 'Extra']);
        }
    });

    it('keeps a dependency error out of the message and puts it in data', () => {
        // Structurally fine — `Msg` is declared — but a field references an undeclared
        // struct, which only hashing catches. The message stays ours; viem's wording
        // ("Type \"Foo\" is not a valid encoding type") goes to `data.reason`.
        const payload = JSON.stringify({
            domain: {},
            primaryType: 'Msg',
            types: { EIP712Domain: [], Msg: [{ name: 'a', type: 'Foo' }] },
            message: { a: {} },
        });
        try {
            assertSignableTypedData(payload);
            throw new Error('expected a throw');
        } catch (error) {
            const e = error as { message: string; data?: { reason?: string } };
            expect(e.message).toBe('typed data could not be hashed for signing');
            expect(typeof e.data?.reason).toBe('string');
        }
    });

    it('rejects a missing payload', () => {
        expect(() => assertSignableTypedData(undefined)).toThrow(/typed data is required/i);
    });

    it('reports the JSON-RPC invalid-params code', () => {
        try {
            assertSignableTypedData('null');
            throw new Error('expected a throw');
        } catch (error) {
            expect((error as { code?: number }).code).toBe(-32602);
        }
    });
});
