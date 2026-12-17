import { describe, it, expect, vi } from 'vitest';
import { decodeFunctionData, erc20Abi, type Address } from 'viem';
import {
    checkSpenderPrefund,
    quoteSpenderPrefund,
    spenderPrefundCall,
    type PrefundReader,
    type SpenderPrefund,
} from './spenderPrefund.js';
import { withApprovalMargin } from './erc20Paymaster.js';
import { calculateTokenCostFromGas, disconnectOpGas } from './index.js';
import fc from 'fast-check';
import { NATIVE_TOKEN, type PermissionsDetail } from '../rpc/permissions.js';

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const ACCOUNT = '0x1111111111111111111111111111111111111111' as Address;
const SPENDER = '0x2222222222222222222222222222222222222222' as Address;
/** A chain with no fixed prefund for the token, so it is sized from gas alone. */
const OTHER_CHAIN = 1;

/**
 * The `maxFeePerGas` a bundled userOp carries at a Base-ish 0.001 gwei (twice the
 * estimate, as viem fills it), the paymaster's rate for a 6-decimal stable with
 * ether around three thousand, and the postOp gas it quotes.
 */
const MAX_FEE = 2_000_000n;
const RATE = 3_000_000_000n;
const POST_OP_GAS = 20_000n;

/** The gate: one disconnect op (860k gas) plus postOp at the max fee, with the 1.25 approval margin. */
const gateAt = (maxFee: bigint, rate = RATE, postOp = POST_OP_GAS) =>
    withApprovalMargin(((860_000n + postOp) * maxFee * rate) / 10n ** 18n);
/** The transfer: three times the disconnect op (860k gas) plus postOp, at the max fee. */
const prefundAt = (maxFee: bigint, rate = RATE, postOp = POST_OP_GAS) =>
    ((860_000n + postOp) * 3n * maxFee * rate) / 10n ** 18n;

const PREFUND = prefundAt(MAX_FEE);

/**
 * At a 4 gwei max fee one operation costs 13.2 USDC and the transfer 31.68, so an
 * allowance can sit under the first (refused), between them (trimmed), or above
 * both (sent whole). The ceiling tests pick one of the three.
 */
const FOUR_GWEI = 4_000_000_000n;
const ONE_OP = gateAt(FOUR_GWEI);
const BUFFERED = prefundAt(FOUR_GWEI);

const usdcSpend: PermissionsDetail = {
    spends: [{ token: USDC, allowance: '10000000', unit: 'day' as never }],
};

const nativeSpend: PermissionsDetail = {
    spends: [{ token: NATIVE_TOKEN, allowance: (10n ** 18n).toString(), unit: 'day' as never }],
};

function reader(balances: Partial<Record<Address, bigint>>, overrides: Partial<PrefundReader> = {}): PrefundReader {
    return {
        balanceOf: async (_token, owner) => balances[owner] ?? 0n,
        maxFeePerGas: async () => MAX_FEE,
        paymasterQuote: async () => ({ exchangeRate: RATE, postOpGas: POST_OP_GAS }),
        ...overrides,
    };
}

/** The reads at a userOp max fee of `maxFee`. */
const pricedAt = (maxFee: bigint): Partial<PrefundReader> => ({ maxFeePerGas: async () => maxFee });

describe('quoteSpenderPrefund', () => {
    const quote = (permissions: PermissionsDetail, read: PrefundReader) =>
        quoteSpenderPrefund({ chainId: OTHER_CHAIN, account: ACCOUNT, spender: SPENDER, permissions, read });

    it('sizes a transfer of an operation of gas, priced in the token the permission names', async () => {
        expect(await quote(usdcSpend, reader({ [ACCOUNT]: 5_000_000n }))).toEqual({
            kind: 'transfer',
            token: USDC,
            spender: SPENDER,
            amount: PREFUND,
        });
    });

    // The paymaster charges at the userOp's `maxFeePerGas`, which the bundler
    // sets at twice the estimate, so a transfer priced at the chain's gas price
    // comes up short by that ratio.
    it('prices the transfer at the max fee a userOp carries, not the gas price', async () => {
        const cheap = await quote(usdcSpend, reader({ [ACCOUNT]: 5_000_000n }, { maxFeePerGas: async () => MAX_FEE }));
        const dear = await quote(
            usdcSpend,
            reader({ [ACCOUNT]: 5_000_000n }, { maxFeePerGas: async () => 2n * MAX_FEE })
        );

        expect(cheap).toMatchObject({ amount: PREFUND });
        expect(dear).toMatchObject({ amount: prefundAt(2n * MAX_FEE) });
    });

    // The paymaster adds its own postOp gas on top of the limits.
    it('adds the postOp gas the paymaster quotes', async () => {
        const heavy = await quote(
            usdcSpend,
            reader(
                { [ACCOUNT]: 5_000_000n },
                { paymasterQuote: async () => ({ exchangeRate: RATE, postOpGas: 100_000n }) }
            )
        );

        expect(heavy).toMatchObject({ amount: prefundAt(MAX_FEE, RATE, 100_000n) });
    });

    // Base Sepolia, measured 2026-12-16 with a fresh spender: first op with the
    // 7702 authorization, one revoke and the approve. The old sizing sent 17,432
    // at these reads. The same op measured 38,358 at a max fee of 32e6, the level
    // an earlier run disconnected at, where the recorded refusal asked for 35,931
    // against 19,247 held.
    it('covers the paymaster max of a disconnect at a max fee 2.3 times higher', async () => {
        const rate = 1_452_725_194n;
        const result = await quote(
            { spends: [{ token: USDC, allowance: '10000000', unit: 'day' as never }] },
            reader(
                { [ACCOUNT]: 10_000_000n },
                {
                    maxFeePerGas: async () => 14_000_000n,
                    paymasterQuote: async () => ({ exchangeRate: rate, postOpGas: 18_990n }),
                }
            )
        );

        expect(result?.kind).toBe('transfer');
        const amount = (result as { amount: bigint }).amount;
        expect(amount).toBeGreaterThanOrEqual(38_358n);
        expect(amount).toBeGreaterThanOrEqual(35_931n);
        // And still the paymaster max at the grant's own price, approval margin on top.
        expect(amount).toBeGreaterThanOrEqual(withApprovalMargin(17_841n));
    });

    // The minimum grant: at the same reads one disconnect op is 17,877 at the
    // max fee, and the approve the paymaster checks adds a quarter.
    it('refuses an allowance under one disconnect op with its approval margin', async () => {
        const reads = reader(
            { [ACCOUNT]: 10_000_000n },
            {
                maxFeePerGas: async () => 14_000_000n,
                paymasterQuote: async () => ({ exchangeRate: 1_452_725_194n, postOpGas: 18_990n }),
            }
        );
        const allowing = (allowance: bigint) => ({
            spends: [{ token: USDC, allowance: String(allowance), unit: 'day' as never }],
        });

        expect(await quote(allowing(22_346n), reads)).toEqual({
            kind: 'below-one-operation',
            token: USDC,
            allowance: 22_346n,
            operationCost: 22_347n,
        });
        // The op without its margin is not enough.
        expect(await quote(allowing(17_877n), reads)).toMatchObject({ kind: 'below-one-operation' });
        expect(await quote(allowing(22_347n), reads)).toMatchObject({ kind: 'transfer', amount: 22_347n });
    });

    // The amount used to be a tenth of a token whatever the token was, which is
    // $0.10 in USDC and three hundred in WETH. It comes off the rate now, so the
    // token's decimals no longer decide it.
    it('takes the amount from the rate rather than from the token', async () => {
        // A permission wide enough that its allowance is not what decides the
        // amount here: the point of this one is the rate.
        const wide: PermissionsDetail = {
            spends: [{ token: USDC, allowance: (10n ** 30n).toString(), unit: 'day' as never }],
        };
        const result = await quote(
            wide,
            reader(
                { [ACCOUNT]: 10n ** 18n },
                { paymasterQuote: async () => ({ exchangeRate: 10n ** 18n, postOpGas: POST_OP_GAS }) }
            )
        );

        expect(result).toMatchObject({ kind: 'transfer', amount: prefundAt(MAX_FEE, 10n ** 18n) });
    });

    // Trimming to the allowance sent all of it to the session address, outside
    // the permission, in the one case where the session could not have run on it
    // anyway. Said rather than silent: it is the decline a person can act on.
    it('names the decline when one operation costs more than the permission allows', async () => {
        const mainnetMaxFee = 30_000_000_000n; // 30 gwei
        const result = await quote(
            usdcSpend, // 10 USDC per day
            reader({ [ACCOUNT]: 10n ** 12n }, pricedAt(mainnetMaxFee))
        );

        expect(result).toEqual({
            kind: 'below-one-operation',
            token: USDC,
            allowance: 10_000_000n,
            operationCost: gateAt(mainnetMaxFee),
        });
    });

    // The boundary belongs to the transfer: an allowance that covers an
    // operation exactly is an allowance that covers it.
    it('sizes the transfer when the allowance matches one operation exactly', async () => {
        const result = await quote(
            { spends: [{ token: USDC, allowance: String(ONE_OP), unit: 'day' as never }] },
            reader({ [ACCOUNT]: 10n ** 12n }, pricedAt(FOUR_GWEI))
        );

        expect(result).toMatchObject({ kind: 'transfer', amount: ONE_OP });
    });

    // The buffer is what the transfer would like, not what the permission has to
    // cover. An allowance between the two funds a session that runs, so trimming
    // to it beats refusing: the alternative here is a session that cannot pay.
    it('trims to the allowance when it covers an operation but not the buffer', async () => {
        const between = 20_000_000n;
        expect(between).toBeGreaterThan(ONE_OP);
        expect(between).toBeLessThan(BUFFERED);

        const result = await quote(
            { spends: [{ token: USDC, allowance: String(between), unit: 'day' as never }] },
            reader({ [ACCOUNT]: 10n ** 12n }, pricedAt(FOUR_GWEI))
        );

        expect(result).toMatchObject({ kind: 'transfer', amount: between });
    });

    // The contract applies every limit configured for a token, so the effective
    // cap is their intersection: the tightest entry is the one that binds. The
    // ceiling must not depend on which of them the requester wrote first.
    it('takes the tightest allowance when a token carries several periods', async () => {
        const tight = { token: USDC, allowance: '1000000', unit: 'minute' as never };
        const loose = { token: USDC, allowance: '50000000', unit: 'day' as never };
        const read = reader({ [ACCOUNT]: 10n ** 12n }, pricedAt(FOUR_GWEI));

        expect(await quote({ spends: [tight, loose] }, read)).toMatchObject({ kind: 'below-one-operation' });
        expect(await quote({ spends: [loose, tight] }, read)).toMatchObject({ kind: 'below-one-operation' });

        // The loose entry on its own clears an operation, which is what makes the
        // two declines the tight entry's doing rather than the price's.
        expect(await quote({ spends: [loose] }, read)).toMatchObject({ kind: 'transfer', amount: BUFFERED });
    });

    // A `forever` entry never renews, so no window is long enough for a wider
    // periodic one to matter: 5 USDC forever is all this permission authorises,
    // and one operation costs 13.2. The 50 USDC daily entry beside it would have
    // allowed the transfer.
    it('holds a forever allowance as the ceiling over a wider periodic one', async () => {
        const result = await quote(
            {
                spends: [
                    { token: USDC, allowance: '50000000', unit: 'day' as never },
                    { token: USDC, allowance: '5000000', unit: 'forever' as never },
                ],
            },
            reader({ [ACCOUNT]: 10n ** 12n }, pricedAt(FOUR_GWEI))
        );

        expect(result).toMatchObject({ kind: 'below-one-operation', allowance: 5_000_000n });
    });

    // Skipping only the unreadable entry would widen the ceiling to whatever the
    // readable ones happen to say, which is the opposite of declining.
    it('declines when any allowance for the token cannot be read', async () => {
        const mixed: PermissionsDetail = {
            spends: [
                { token: USDC, allowance: '10000000', unit: 'day' as never },
                { token: USDC, allowance: 'whatever', unit: 'minute' as never },
            ],
        };

        expect(await quote(mixed, reader({ [ACCOUNT]: 5_000_000n }))).toBeNull();
    });

    it('declines rather than guessing when the allowance cannot be read', async () => {
        const unreadable: PermissionsDetail = {
            spends: [{ token: USDC, allowance: 'ten dollars', unit: 'day' as never }],
        };

        expect(await quote(unreadable, reader({ [ACCOUNT]: 5_000_000n }))).toBeNull();
    });

    it('declines on a zero allowance, which authorises no spend to fund', async () => {
        const zero: PermissionsDetail = {
            spends: [{ token: USDC, allowance: '0', unit: 'day' as never }],
        };

        expect(await quote(zero, reader({ [ACCOUNT]: 5_000_000n }))).toBeNull();
    });

    // Sending it would leave the spender holding something it cannot pay a fee
    // with, which is the whole of what the prefund is for.
    it('does nothing when the paymaster does not take the token', async () => {
        expect(
            await quote(usdcSpend, reader({ [ACCOUNT]: 5_000_000n }, { paymasterQuote: async () => null }))
        ).toBeNull();
    });

    // Picking one ourselves would move funds the permission never mentioned.
    it('does nothing when the permission authorises no spend', async () => {
        for (const permissions of [{}, { spends: [] }] satisfies PermissionsDetail[]) {
            expect(await quote(permissions, reader({ [ACCOUNT]: 5_000_000n }))).toBeNull();
        }
    });

    // Native gas needs no paymaster, so the rate is wei to wei and nobody is asked for it.
    it('prefunds in the native coin when that is all the permission spends', async () => {
        const result = await quote(
            nativeSpend,
            reader({ [ACCOUNT]: 10n ** 18n }, { paymasterQuote: async () => expect.fail('native is not quoted') })
        );

        expect(result).toEqual({
            kind: 'transfer',
            token: NATIVE_TOKEN,
            spender: SPENDER,
            // No paymaster, so no postOp on top.
            amount: prefundAt(MAX_FEE, 10n ** 18n, 0n),
        });
    });

    // `buildGrantPermissionCall` encodes a spend with no token as a native one.
    it('takes a spend with no token for a native one', async () => {
        const blank: PermissionsDetail = {
            spends: [{ token: '' as Address, allowance: (10n ** 18n).toString(), unit: 'day' as never }],
        };

        expect(await quote(blank, reader({ [ACCOUNT]: 10n ** 18n }))).toMatchObject({
            kind: 'transfer',
            token: NATIVE_TOKEN,
        });
    });

    it('keeps the prefund in the ERC-20 when the permission also spends the native coin', async () => {
        const both: PermissionsDetail = { spends: [...nativeSpend.spends!, ...usdcSpend.spends!] };

        expect(await quote(both, reader({ [ACCOUNT]: 5_000_000n }))).toMatchObject({ kind: 'transfer', token: USDC });
    });

    it('holds a native prefund to the native allowance', async () => {
        // 860k gas at the 0.002 gwei max fee, wei to wei and no postOp without a
        // paymaster, with the same 1.25 margin.
        const NATIVE_GATE = 2_150_000_000_000n;
        const tight: PermissionsDetail = {
            spends: [{ token: NATIVE_TOKEN, allowance: (NATIVE_GATE - 1n).toString(), unit: 'day' as never }],
        };

        expect(await quote(tight, reader({ [ACCOUNT]: 10n ** 18n }))).toEqual({
            kind: 'below-one-operation',
            token: NATIVE_TOKEN,
            allowance: NATIVE_GATE - 1n,
            operationCost: NATIVE_GATE,
        });
    });

    // Recreating a session with the same key grants to the same spender, which
    // still holds what the last grant sent it.
    it('does nothing when the spender already holds the prefund', async () => {
        expect(await quote(usdcSpend, reader({ [ACCOUNT]: 5_000_000n, [SPENDER]: PREFUND }))).toBeNull();
    });

    it('tops the spender back up once it has spent below the prefund', async () => {
        expect(await quote(usdcSpend, reader({ [ACCOUNT]: 5_000_000n, [SPENDER]: PREFUND - 1n }))).toMatchObject({
            kind: 'transfer',
        });
    });

    it('does nothing when the account cannot cover it', async () => {
        expect(await quote(usdcSpend, reader({ [ACCOUNT]: PREFUND - 1n }))).toBeNull();
    });

    // The token arrives as the requester wrote it.
    it('reads a spend token with surrounding space as the token itself', async () => {
        const spaced: PermissionsDetail = {
            spends: [{ token: `  ${USDC}  ` as Address, allowance: '10000000', unit: 'day' as never }],
        };

        expect(await quote(spaced, reader({ [ACCOUNT]: 5_000_000n }))).toMatchObject({ kind: 'transfer', token: USDC });
    });

    it('takes a spend with the token left out for a native one', async () => {
        const omitted = {
            spends: [{ allowance: (10n ** 18n).toString(), unit: 'day' }],
        } as unknown as PermissionsDetail;

        expect(await quote(omitted, reader({ [ACCOUNT]: 10n ** 18n }))).toMatchObject({
            kind: 'transfer',
            token: NATIVE_TOKEN,
        });
    });

    describe('boundaries', () => {
        const GATE = gateAt(MAX_FEE);
        const UINT160_MAX = 2n ** 160n - 1n;
        const allowing = (allowance: bigint | string): PermissionsDetail => ({
            spends: [{ token: USDC, allowance: String(allowance), unit: 'day' as never }],
        });
        const rich = reader({ [ACCOUNT]: 10n ** 30n });

        it.each([
            ['0', 0n, null],
            ['1', 1n, { kind: 'below-one-operation', allowance: 1n, operationCost: GATE }],
            ['one under the gate', GATE - 1n, { kind: 'below-one-operation', allowance: GATE - 1n }],
            ['the gate exactly', GATE, { kind: 'transfer', amount: GATE }],
            ['one over the gate', GATE + 1n, { kind: 'transfer', amount: GATE + 1n }],
            ['one under the transfer', PREFUND - 1n, { kind: 'transfer', amount: PREFUND - 1n }],
            ['the transfer exactly', PREFUND, { kind: 'transfer', amount: PREFUND }],
            ['one over the transfer', PREFUND + 1n, { kind: 'transfer', amount: PREFUND }],
            ['uint160 max', UINT160_MAX, { kind: 'transfer', amount: PREFUND }],
            ['past uint256', 2n ** 300n, { kind: 'transfer', amount: PREFUND }],
        ] as const)('an allowance of %s', async (_, allowance, expected) => {
            const result = await quote(allowing(allowance), rich);
            if (expected === null) expect(result).toBeNull();
            else expect(result).toMatchObject(expected);
        });

        it.each([
            ['0', 0n, true],
            ['1', 1n, true],
            ['one under the transfer', PREFUND - 1n, true],
            ['the transfer exactly', PREFUND, false],
            ['one over the transfer', PREFUND + 1n, false],
            ['uint256 max', 2n ** 256n - 1n, false],
        ] as const)('a spender already holding %s', async (_, held, sends) => {
            const result = await quote(usdcSpend, reader({ [ACCOUNT]: 10n ** 30n, [SPENDER]: held }));
            if (sends) expect(result).toEqual({ kind: 'transfer', token: USDC, spender: SPENDER, amount: PREFUND });
            else expect(result).toBeNull();
        });

        // Trimmed to the allowance, the amount the spender is held against is the trimmed one.
        it.each([
            [GATE - 1n, true],
            [GATE, false],
        ])('a spender holding %s against a transfer trimmed to the gate', async (held, sends) => {
            const result = await quote(allowing(GATE), reader({ [ACCOUNT]: 10n ** 30n, [SPENDER]: held }));
            expect(result === null).toBe(!sends);
        });

        it.each([
            [PREFUND - 1n, false],
            [PREFUND, true],
            [2n ** 256n - 1n, true],
        ])('an account holding %s', async (held, sends) => {
            const result = await quote(usdcSpend, reader({ [ACCOUNT]: held }));
            expect(result === null).toBe(!sends);
        });
    });

    it('never sends past the allowance, to a spender already holding it, or more than the account has', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.bigInt({ min: 0n, max: 2n ** 200n }),
                fc.bigInt({ min: 0n, max: 2n ** 64n }),
                fc.bigInt({ min: 0n, max: 2n ** 64n }),
                fc.bigInt({ min: 1n, max: 10n ** 12n }),
                fc.bigInt({ min: 1n, max: 10n ** 20n }),
                fc.bigInt({ min: 0n, max: 10n ** 6n }),
                async (allowance, spenderHeld, accountHeld, maxFee, rate, postOpGas) => {
                    const result = await quote(
                        { spends: [{ token: USDC, allowance: String(allowance), unit: 'day' as never }] },
                        reader(
                            { [ACCOUNT]: accountHeld, [SPENDER]: spenderHeld },
                            {
                                maxFeePerGas: async () => maxFee,
                                paymasterQuote: async () => ({ exchangeRate: rate, postOpGas }),
                            }
                        )
                    );
                    const gate = gateAt(maxFee, rate, postOpGas);
                    const priced = prefundAt(maxFee, rate, postOpGas);
                    const wanted = priced < allowance ? priced : allowance;

                    let expected: unknown = { kind: 'transfer', token: USDC, spender: SPENDER, amount: wanted };
                    if (allowance === 0n) expected = null;
                    else if (gate > allowance) {
                        expected = { kind: 'below-one-operation', token: USDC, allowance, operationCost: gate };
                    } else if (wanted === 0n || spenderHeld >= wanted || accountHeld < wanted) expected = null;
                    expect(result).toEqual(expected);
                }
            ),
            { numRuns: 300 }
        );
    });
});

describe('checkSpenderPrefund', () => {
    const prefund: SpenderPrefund = { token: USDC, spender: SPENDER, amount: PREFUND };
    const check = (overrides: Partial<Parameters<typeof checkSpenderPrefund>[0]> = {}) =>
        checkSpenderPrefund({
            chainId: OTHER_CHAIN,
            prefund,
            account: ACCOUNT,
            spender: SPENDER,
            permissions: usdcSpend,
            read: reader({ [ACCOUNT]: 5_000_000n }),
            ...overrides,
        });

    it('sends exactly the quoted transfer', async () => {
        const call = await check();

        expect(call).toEqual(spenderPrefundCall(prefund));
        expect(call.to).toBe(USDC);
        expect(call.value).toBe(0n);
        const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
        expect(decoded.functionName).toBe('transfer');
        expect(decoded.args).toEqual([SPENDER, PREFUND]);
    });

    it('sends a native prefund as value to the spender', async () => {
        const native: SpenderPrefund = { token: NATIVE_TOKEN, spender: SPENDER, amount: 2_000_000_000_000n };
        const call = await check({
            prefund: native,
            permissions: nativeSpend,
            read: reader({ [ACCOUNT]: 10n ** 18n }),
        });

        expect(call).toEqual({ to: SPENDER, value: native.amount, data: '0x' });
    });

    it('sends a native prefund as value however its token is spaced or cased', async () => {
        const spaced: SpenderPrefund = {
            token: ` ${NATIVE_TOKEN.toLowerCase()} ` as Address,
            spender: SPENDER,
            amount: 5n,
        };

        expect(spenderPrefundCall(spaced)).toEqual({ to: SPENDER, value: 5n, data: '0x' });
    });

    it('refuses a native prefund the account no longer holds', async () => {
        const native: SpenderPrefund = { token: NATIVE_TOKEN, spender: SPENDER, amount: 2_000_000_000_000n };

        await expect(
            check({ prefund: native, permissions: nativeSpend, read: reader({ [ACCOUNT]: native.amount - 1n }) })
        ).rejects.toThrow(/Nothing was sent/);
    });

    // The quote reaches the grant through the caller, so it is held to the
    // rules it was built under rather than trusted.
    it('refuses a prefund addressed to anyone but the spender being approved', async () => {
        await expect(
            check({ prefund: { ...prefund, spender: '0x3333333333333333333333333333333333333333' } })
        ).rejects.toThrow(/not to the spender being approved/);
    });

    it('matches the spender however it is cased', async () => {
        await expect(check({ spender: SPENDER.toUpperCase().replace('0X', '0x') as Address })).resolves.toBeDefined();
    });

    it('refuses a prefund in a token the permission does not spend', async () => {
        await expect(
            check({ prefund: { ...prefund, token: '0x9999999999999999999999999999999999999999' } })
        ).rejects.toThrow(/not the token this permission spends/);
    });

    it('refuses a prefund larger than the tightest allowance', async () => {
        await expect(check({ prefund: { ...prefund, amount: 10_000_001n } })).rejects.toThrow(
            /larger than the permission allows/
        );
        await expect(
            check({ prefund: { ...prefund, amount: 10_000_000n }, read: reader({ [ACCOUNT]: 10_000_000n }) })
        ).resolves.toBeDefined();
    });

    it('refuses an empty prefund', async () => {
        await expect(check({ prefund: { ...prefund, amount: 0n } })).rejects.toThrow();
    });

    // Sent less than the screen showed, the session is short; sent anyway, the
    // grant reverts in postOp after the user signed. Failing here is the only
    // outcome where both what they saw and what happened agree.
    it('fails, before anything is sent, when the account no longer holds it', async () => {
        await expect(check({ read: reader({ [ACCOUNT]: PREFUND - 1n }) })).rejects.toThrow(/Nothing was sent/);
    });

    // An account with exactly enough for the transfer would pass and then fail
    // when the paymaster charges in postOp, taking the whole grant down with it.
    it('leaves the transaction its own fee behind', async () => {
        const paymasterContext = { token: USDC, gas: '50000' };

        await expect(check({ paymasterContext, read: reader({ [ACCOUNT]: PREFUND + 49_999n }) })).rejects.toThrow(
            /with the fee on top/
        );
        await expect(
            check({ paymasterContext, read: reader({ [ACCOUNT]: PREFUND + 62_500n }) })
        ).resolves.toBeDefined();
    });

    // The approve grants the fee with the approval margin on top, and the
    // signing side checks the balance against that. A balance that covers only
    // the raw fee would pass here and be refused there.
    it('leaves the fee its approval margin behind', async () => {
        const paymasterContext = { token: USDC, gas: '50000' };

        await expect(check({ paymasterContext, read: reader({ [ACCOUNT]: PREFUND + 50_000n }) })).rejects.toThrow(
            /with the fee on top/
        );
        await expect(check({ paymasterContext, read: reader({ [ACCOUNT]: PREFUND + 62_499n }) })).rejects.toThrow(
            /with the fee on top/
        );
    });

    // A paymaster charging in something else takes nothing from the balance the
    // prefund comes out of, so there is nothing to reserve.
    it('reserves nothing when the transaction is paid in another token', async () => {
        await expect(
            check({
                paymasterContext: { token: '0x9999999999999999999999999999999999999999', gas: '50000' },
                read: reader({ [ACCOUNT]: PREFUND }),
            })
        ).resolves.toBeDefined();
    });

    // The context comes from the grant request, so this number is one the
    // requester wrote. Sending the transfer against a fee we cannot read is how
    // the account ends up short and the grant reverts.
    it('fails when the fee in the paymaster context cannot be read', async () => {
        await expect(check({ paymasterContext: { token: USDC, gas: 'not a number' } })).rejects.toThrow(
            /Could not size the fee/
        );
    });

    // A context naming this token but no `gas` is the path where the approval
    // sizes the ceiling itself. The paymaster still charges, so a fee we cannot
    // see is one we cannot leave behind.
    it('fails when the context names this token without a fee', async () => {
        await expect(check({ paymasterContext: { token: USDC } })).rejects.toThrow(/Could not size the fee/);
    });

    // The other half of that rule: a context with no `gas` naming some other
    // token is a paymaster charging elsewhere, which leaves nothing to reserve.
    it('still sends when the context names another token without a fee', async () => {
        await expect(
            check({
                paymasterContext: { token: '0x9999999999999999999999999999999999999999' },
                read: reader({ [ACCOUNT]: PREFUND }),
            })
        ).resolves.toBeDefined();
    });

    // The fee used to be decided against `spends[0]` while the prefund went out
    // in the first non-native one, so a native spend ahead of the token left the
    // fee unreserved and the grant could revert for want of it.
    it('reserves the fee against the token it actually sends, not the first spend', async () => {
        await expect(
            check({
                permissions: {
                    spends: [
                        { token: NATIVE_TOKEN, allowance: '1', unit: 'day' as never },
                        { token: USDC, allowance: '10000000', unit: 'day' as never },
                    ],
                },
                paymasterContext: { token: USDC, gas: '50000' },
                read: reader({ [ACCOUNT]: PREFUND + 49_999n }),
            })
        ).rejects.toThrow(/with the fee on top/);
    });

    // The message is what the person reads at the grant, so it names the way out.
    it('names the way out when the fee cannot be sized', async () => {
        await expect(check({ paymasterContext: { token: USDC, gas: 'not a number' } })).rejects.toThrow(
            'Could not size the fee this grant pays in the prefund token, so the prefund cannot be checked. ' +
                'Estimate the grant with the prefund included, or pay the fee in another token.'
        );
    });

    it('says what it no longer holds, with the fee only when there is one', async () => {
        await expect(check({ read: reader({ [ACCOUNT]: PREFUND - 1n }) })).rejects.toThrow(
            `The account no longer holds the ${PREFUND} of ${USDC} shown for the spender. Nothing was sent.`
        );
        await expect(
            check({ paymasterContext: { token: USDC, gas: '50000' }, read: reader({ [ACCOUNT]: PREFUND }) })
        ).rejects.toThrow(
            `The account no longer holds the ${PREFUND} of ${USDC} shown for the spender, with the fee on top. Nothing was sent.`
        );
    });

    // A permission that spends nothing has no token, so even a native prefund is not one it spends.
    it('refuses a native prefund for a permission that spends nothing', async () => {
        const native: SpenderPrefund = { token: NATIVE_TOKEN, spender: SPENDER, amount: 1n };
        for (const permissions of [{}, { spends: [] }] satisfies PermissionsDetail[]) {
            await expect(check({ prefund: native, permissions })).rejects.toThrow(
                /not the token this permission spends/
            );
        }
    });
});

/**
 * On Base the JAW server keeps 50,000 units for a session's first op and
 * 31,250 for a delegated disconnect at its ceiling. A USDC grant sends at least
 * both, as its own transfer, whatever the allowance: the prefund is the owner's
 * and comes back at disconnect.
 */
describe('the USDC prefund on Base', () => {
    const BASE_SEPOLIA = 84532;
    const BASE = 8453;
    const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as Address;
    const MAX_UINT256 = 2n ** 256n - 1n;
    const allowing = (allowance: bigint | string, token: Address = USDC): PermissionsDetail => ({
        spends: [{ token, allowance: String(allowance), unit: 'day' as never }],
    });
    const quote = (permissions: PermissionsDetail, read: PrefundReader, chainId = BASE_SEPOLIA) =>
        quoteSpenderPrefund({ chainId, account: ACCOUNT, spender: SPENDER, permissions, read });
    const rich = reader({ [ACCOUNT]: 10n ** 30n });
    const transfer = (amount: bigint, token: Address = USDC) => ({ kind: 'transfer', token, spender: SPENDER, amount });

    it.each([
        ['0', 0n, null],
        ['1', 1n, transfer(81_250n)],
        ['the minimum grant', 22_000n, transfer(81_250n)],
        ['one under the prefund', 81_249n, transfer(81_250n)],
        ['the prefund exactly', 81_250n, transfer(81_250n)],
        ['one over the prefund', 81_251n, transfer(81_250n)],
        ['uint256 max', MAX_UINT256, transfer(81_250n)],
    ] as const)('an allowance of %s', async (_, allowance, expected) => {
        expect(await quote(allowing(allowance), rich)).toEqual(expected);
    });

    it('sends the same on Base mainnet USDC', async () => {
        expect(await quote(allowing(22_000n, BASE_USDC), rich, BASE)).toEqual(transfer(81_250n, BASE_USDC));
    });

    it('sends it in Circle USDC of that chain, whatever USDC the permission names', async () => {
        expect(await quote(allowing(22_000n, BASE_USDC), rich, BASE_SEPOLIA)).toEqual(transfer(81_250n));
        expect(await quote(allowing(22_000n), rich, BASE)).toEqual(transfer(81_250n, BASE_USDC));
    });

    it.each([
        ['0', 0n, true],
        ['1', 1n, true],
        ['one under the prefund', 81_249n, true],
        ['the prefund exactly', 81_250n, false],
        ['one over the prefund', 81_251n, false],
        ['uint256 max', MAX_UINT256, false],
    ] as const)('a spender already holding %s', async (_, held, sends) => {
        const result = await quote(allowing(22_000n), reader({ [ACCOUNT]: 10n ** 30n, [SPENDER]: held }));
        expect(result).toEqual(sends ? transfer(81_250n) : null);
    });

    it.each([
        [81_249n, false],
        [81_250n, true],
    ])('an account holding %s', async (held, sends) => {
        expect(await quote(allowing(22_000n), reader({ [ACCOUNT]: held }))).toEqual(sends ? transfer(81_250n) : null);
    });

    // At a 0.02 gwei max fee one op costs 66,000 units with its margin and the
    // gas-priced transfer is 158,400, past the fixed amount. The allowance still
    // bounds what goes over it.
    describe('when gas prices the transfer above it', () => {
        const dear = (balances: Partial<Record<Address, bigint>>) => reader(balances, pricedAt(20_000_000n));

        it('sends the priced amount under a wide allowance', async () => {
            expect(gateAt(20_000_000n)).toBe(66_000n);
            expect(await quote(allowing(10_000_000n), dear({ [ACCOUNT]: 10n ** 30n }))).toEqual(transfer(158_400n));
        });

        it('trims to the allowance between the two', async () => {
            expect(await quote(allowing(100_000n), dear({ [ACCOUNT]: 10n ** 30n }))).toEqual(transfer(100_000n));
        });

        it('sends the fixed amount when the allowance is under it', async () => {
            expect(await quote(allowing(81_249n), dear({ [ACCOUNT]: 10n ** 30n }))).toEqual(transfer(81_250n));
        });
    });

    // At 0.04 gwei one op costs 132,000 units with its margin, past both the
    // allowance and the fixed amount. The session waits out a spike, so the
    // fixed amount still goes out rather than nothing.
    it('sends it during a spike that prices one operation above it', async () => {
        expect(gateAt(40_000_000n)).toBe(132_000n);
        const result = await quote(allowing(22_000n), reader({ [ACCOUNT]: 10n ** 30n }, pricedAt(40_000_000n)));
        expect(result).toEqual(transfer(81_250n));
    });

    it('skips the one-operation gate in a spike for an allowance above it too', async () => {
        const result = await quote(allowing(100_000n), reader({ [ACCOUNT]: 10n ** 30n }, pricedAt(40_000_000n)));
        expect(result).toEqual(transfer(100_000n));
    });

    it('sends it when the paymaster will not quote the token', async () => {
        const result = await quote(
            allowing(22_000n),
            reader({ [ACCOUNT]: 10n ** 30n }, { paymasterQuote: async () => null })
        );
        expect(result).toEqual(transfer(81_250n));
    });

    it('sends it when the gas price cannot be read, and says so', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const down = { maxFeePerGas: async () => Promise.reject(new Error('down: https://rpc?api-key=sekret')) };

        expect(await quote(allowing(1_000_000n), reader({ [ACCOUNT]: 10n ** 30n }, down))).toEqual(transfer(81_250n));
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/gas price/), expect.stringMatching(/down/));
        expect(String(warn.mock.calls[0])).not.toContain('sekret');
        warn.mockRestore();
    });

    // Gas prices the transfer at 158,400 here. Short of that, the account still funds the reserve.
    it.each([
        [0n, null],
        [1n, null],
        [81_249n, null],
        [81_250n, 81_250n],
        [81_251n, 81_250n],
        [158_399n, 81_250n],
        [158_400n, 158_400n],
        [MAX_UINT256, 158_400n],
    ])('an account holding %s when gas prices the transfer at 158,400', async (held, sent) => {
        const result = await quote(allowing(1_000_000n), reader({ [ACCOUNT]: held }, pricedAt(20_000_000n)));
        expect(result).toEqual(sent === null ? null : transfer(sent));
    });

    it('sends nothing to a spender holding the reserve when the account is short of the priced amount', async () => {
        const balances = { [ACCOUNT]: 100_000n, [SPENDER]: 81_250n };
        expect(await quote(allowing(1_000_000n), reader(balances, pricedAt(20_000_000n)))).toBeNull();
    });

    it('holds it to the balances when the paymaster will not quote', async () => {
        const silent = { paymasterQuote: async () => null };
        expect(await quote(allowing(22_000n), reader({ [ACCOUNT]: 81_249n }, silent))).toBeNull();
        expect(
            await quote(allowing(22_000n), reader({ [ACCOUNT]: 10n ** 30n, [SPENDER]: 81_250n }, silent))
        ).toBeNull();
    });

    it('matches the USDC address however the request spaced or cased it', async () => {
        const result = await quote(allowing(22_000n, `  ${USDC.toLowerCase()} ` as Address), rich);
        expect(result).toMatchObject({ kind: 'transfer', amount: 81_250n });
    });

    // The paymaster charges the spender in USDC whatever the permission spends, so
    // the reserve goes out in USDC too. It is read from the USDC balances alone.
    describe('for a grant that spends something else', () => {
        const OTHER_TOKEN = '0x9999999999999999999999999999999999999999' as Address;
        /** Balances of USDC, next to plenty of every other token on the account and the spender. */
        const holding = (usdc: Partial<Record<Address, bigint>>, overrides: Partial<PrefundReader> = {}) =>
            reader(
                {},
                {
                    balanceOf: async (token, owner) => (token === USDC ? (usdc[owner] ?? 0n) : 10n ** 30n),
                    ...overrides,
                }
            );
        const funded = holding({ [ACCOUNT]: 10n ** 30n });
        const spends = (...tokens: Address[]): PermissionsDetail => ({
            spends: tokens.map((token) => ({ token, allowance: '1000000', unit: 'day' as never })),
        });

        it.each([
            ['another ERC-20', spends(OTHER_TOKEN)],
            ['the native coin', spends(NATIVE_TOKEN)],
            ['two other tokens', spends(OTHER_TOKEN, NATIVE_TOKEN)],
            ['nothing, only calls', { calls: [{ target: OTHER_TOKEN, selector: '0xa9059cbb' }] }],
        ] as [string, PermissionsDetail][])('sends the reserve in USDC when it spends %s', async (_, permissions) => {
            expect(await quote(permissions, funded)).toEqual(transfer(81_250n));
        });

        it('sends it in Base USDC on mainnet', async () => {
            const onBase = reader(
                {},
                { balanceOf: async (t, owner) => (t === BASE_USDC && owner === ACCOUNT ? 81_250n : 0n) }
            );
            expect(await quote(spends(OTHER_TOKEN), onBase, BASE)).toEqual(transfer(81_250n, BASE_USDC));
        });

        it.each([
            ['0', 0n, false],
            ['1', 1n, false],
            ['one under the reserve', 81_249n, false],
            ['the reserve exactly', 81_250n, true],
            ['one over the reserve', 81_251n, true],
            ['uint256 max', MAX_UINT256, true],
        ] as const)('an account holding %s USDC', async (_, held, sends) => {
            expect(await quote(spends(OTHER_TOKEN), holding({ [ACCOUNT]: held }))).toEqual(
                sends ? transfer(81_250n) : null
            );
        });

        it.each([
            ['0', 0n, true],
            ['1', 1n, true],
            ['one under the reserve', 81_249n, true],
            ['the reserve exactly', 81_250n, false],
            ['one over the reserve', 81_251n, false],
            ['uint256 max', MAX_UINT256, false],
        ] as const)('a spender already holding %s USDC', async (_, held, sends) => {
            const result = await quote(spends(OTHER_TOKEN), holding({ [ACCOUNT]: 10n ** 30n, [SPENDER]: held }));
            expect(result).toEqual(sends ? transfer(81_250n) : null);
        });

        // No USDC allowance bounds a price here, so gas never moves the amount.
        it('sends the same amount whatever gas costs, or when it cannot be priced', async () => {
            const spike = holding({ [ACCOUNT]: 10n ** 30n }, pricedAt(10n ** 12n));
            const down = holding(
                { [ACCOUNT]: 10n ** 30n },
                {
                    maxFeePerGas: async () => Promise.reject(new Error('rpc down')),
                    paymasterQuote: async () => null,
                }
            );
            expect(await quote(spends(OTHER_TOKEN), spike)).toEqual(transfer(81_250n));
            expect(await quote(spends(OTHER_TOKEN), down)).toEqual(transfer(81_250n));
        });

        it('bounds a priced amount by the USDC limit, not by the other token', async () => {
            const permissions: PermissionsDetail = {
                spends: [
                    { token: OTHER_TOKEN, allowance: '10000000', unit: 'day' as never },
                    { token: USDC, allowance: '100000', unit: 'day' as never },
                ],
            };
            const dear = holding({ [ACCOUNT]: 10n ** 30n }, pricedAt(20_000_000n));
            expect(await quote(permissions, dear)).toEqual(transfer(100_000n));
        });

        describe('at the grant', () => {
            const check = (amount: bigint, token: Address = USDC, usdcHeld = 10n ** 30n) =>
                checkSpenderPrefund({
                    chainId: BASE_SEPOLIA,
                    prefund: { token, spender: SPENDER, amount },
                    account: ACCOUNT,
                    spender: SPENDER,
                    permissions: spends(OTHER_TOKEN),
                    read: holding({ [ACCOUNT]: usdcHeld }),
                });

            it.each([1n, 81_249n, 81_250n])('sends %s in USDC', async (amount) => {
                const call = await check(amount);
                expect(call.to).toBe(USDC);
                expect(decodeFunctionData({ abi: erc20Abi, data: call.data }).args).toEqual([SPENDER, amount]);
            });

            it.each([0n, 81_251n, 1_000_000n, MAX_UINT256])('refuses %s', async (amount) => {
                await expect(check(amount, USDC, MAX_UINT256)).rejects.toThrow(/larger than the permission allows/);
            });

            it('refuses a transfer in the token the permission spends', async () => {
                await expect(check(81_250n, OTHER_TOKEN)).rejects.toThrow(/not the token/);
            });

            it('checks it against the USDC the account holds', async () => {
                await expect(check(81_250n, USDC, 81_249n)).rejects.toThrow(/Nothing was sent/);
                await expect(check(81_250n, USDC, 81_250n)).resolves.toBeDefined();
            });
        });
    });

    it('sends at least the prefund and never past the larger of it and the allowance', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.bigInt({ min: 1n, max: 2n ** 200n }),
                fc.bigInt({ min: 1n, max: 10n ** 12n }),
                async (allowance, maxFee) => {
                    const result = await quote(
                        allowing(allowance),
                        reader({ [ACCOUNT]: 10n ** 30n }, pricedAt(maxFee))
                    );
                    if (result?.kind !== 'transfer') return;
                    expect(result.amount).toBeGreaterThanOrEqual(81_250n);
                    expect(result.amount <= (allowance > 81_250n ? allowance : 81_250n)).toBe(true);
                }
            ),
            { numRuns: 300 }
        );
    });

    describe('at the grant', () => {
        const check = (amount: bigint, allowance: bigint, chainId = BASE_SEPOLIA) =>
            checkSpenderPrefund({
                chainId,
                prefund: { token: USDC, spender: SPENDER, amount },
                account: ACCOUNT,
                spender: SPENDER,
                permissions: allowing(allowance),
                read: reader({ [ACCOUNT]: 10n ** 30n }),
            });

        it('sends the prefund over the allowance', async () => {
            const call = await check(81_250n, 22_000n);
            expect(decodeFunctionData({ abi: erc20Abi, data: call.data }).args).toEqual([SPENDER, 81_250n]);
        });

        it('refuses one unit more', async () => {
            await expect(check(81_251n, 22_000n)).rejects.toThrow(/larger than the permission allows/);
        });

        it('holds a larger amount to the allowance', async () => {
            await expect(check(200_000n, 200_000n)).resolves.toBeDefined();
            await expect(check(200_001n, 200_000n)).rejects.toThrow(/larger than the permission allows/);
        });

        it('refuses it over the allowance on a chain with no fixed prefund', async () => {
            await expect(check(81_250n, 22_000n, OTHER_CHAIN)).rejects.toThrow(/larger than the permission allows/);
        });

        it('refuses it under a zero allowance', async () => {
            await expect(check(81_250n, 0n)).rejects.toThrow(/larger than the permission allows/);
        });
    });
});

describe('disconnectOpGas', () => {
    it('given the paymaster max formula, then one disconnect op prices at the gate before its margin', () => {
        const cost = calculateTokenCostFromGas(disconnectOpGas(MAX_FEE), {
            exchangeRate: RATE,
            postOpGas: POST_OP_GAS,
        });

        expect(withApprovalMargin(cost)).toBe(gateAt(MAX_FEE));
    });

    it('given any max fee, rate and postOp gas, then it is 860k gas plus postOp at the max fee', () => {
        fc.assert(
            fc.property(
                fc.bigInt({ min: 0n, max: 10n ** 12n }),
                fc.bigInt({ min: 0n, max: 10n ** 24n }),
                fc.bigInt({ min: 0n, max: 10n ** 6n }),
                (maxFee, rate, postOp) => {
                    const cost = calculateTokenCostFromGas(disconnectOpGas(maxFee), {
                        exchangeRate: rate,
                        postOpGas: postOp,
                    });
                    expect(cost).toBe(((860_000n + postOp) * maxFee * rate) / 10n ** 18n);
                }
            )
        );
    });
});
