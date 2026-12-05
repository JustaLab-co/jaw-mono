import { afterEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
    HttpRequestError,
    RpcRequestError,
    decodeFunctionData,
    encodeAbiParameters,
    erc20Abi,
    type Address,
    type Hex,
} from 'viem';
import { entryPoint08Abi, entryPoint08Address, type SmartAccount } from 'viem/account-abstraction';
import { setDappOrigin } from '../dappOrigin.js';
import { JAW_PAYMASTER_URL, PERMISSIONS_MANAGER_ADDRESS } from '../constants.js';
import {
    buildErc20PaymasterContext,
    calculateDisplayTokenCost,
    calculateTokenCostFromGas,
    calculateTokenEstimatesFromGas,
    computeEffectiveGasPrice,
    computeMeasuredDisplayGas,
    Erc20EstimationError,
    estimateErc20PaymasterCosts,
    fetchTokenQuotes,
    withApprovalMargin,
    type TokenEstimate,
    type TokenInfo,
    type TokenQuote,
    type UserOpGasFields,
} from './erc20Paymaster.js';

// The permission relay is reached through axios, which in node does not go
// through fetch.
const relayRequest = vi.fn();
vi.mock('../api/axiosController.js', async () => {
    const actual = await vi.importActual<typeof import('../api/axiosController.js')>('../api/axiosController.js');
    return { ...actual, backendInstance: () => ({ request: relayRequest }) };
});

const TOKEN = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' as const;
const PAYMASTER = '0x888888888888Ec68A58AB8094Cc1AD20Ba3D2402' as const;

// Round numbers so expected costs are exact
const gas: UserOpGasFields = {
    preVerificationGas: 50_000n,
    verificationGasLimit: 60_000n,
    callGasLimit: 70_000n,
    paymasterVerificationGasLimit: 40_000n,
    paymasterPostOpGasLimit: 69_000n,
    maxFeePerGas: 100n,
    maxPriorityFeePerGas: 2n,
};

const quote: TokenQuote = {
    tokenAddress: TOKEN,
    postOpGas: 19_000n,
    // 1 wei of gas -> 1 smallest token unit, so costs equal wei numbers
    exchangeRate: BigInt(1e18),
    paymasterAddress: PAYMASTER,
};

describe('calculateTokenCostFromGas (worst-case ceiling)', () => {
    it('sums ALL five gas limits plus the quoted postOp gas at maxFeePerGas', () => {
        // (50k + 60k + 70k + 40k + 69k + 19k) * 100 = 30_800_000
        expect(calculateTokenCostFromGas(gas, quote)).toBe(30_800_000n);
    });

    it('treats missing paymaster gas limits as zero', () => {
        const legacyGas: UserOpGasFields = {
            preVerificationGas: 50_000n,
            verificationGasLimit: 60_000n,
            callGasLimit: 70_000n,
            maxFeePerGas: 100n,
        };
        // (180k + 19k) * 100
        expect(calculateTokenCostFromGas(legacyGas, quote)).toBe(19_900_000n);
    });

    it('converts through the exchange rate', () => {
        const halfRate = { ...quote, exchangeRate: BigInt(5e17) };
        expect(calculateTokenCostFromGas(gas, halfRate)).toBe(15_400_000n);
    });
});

describe('calculateDisplayTokenCost (realistic estimate)', () => {
    it('excludes the padded paymasterPostOpGasLimit and counts the quoted postOp once', () => {
        // (50k + 60k + 70k + 40k + 19k) * 100 = 23_900_000 — no 69k stub
        expect(calculateDisplayTokenCost(gas, quote)).toBe(23_900_000n);
    });

    it('prices at the provided gas price instead of maxFeePerGas', () => {
        // 239_000 gas * 40 = 9_560_000
        expect(calculateDisplayTokenCost(gas, quote, { gasPrice: 40n })).toBe(9_560_000n);
    });

    it('is always below the ceiling for the same gas price', () => {
        expect(calculateDisplayTokenCost(gas, quote)).toBeLessThan(calculateTokenCostFromGas(gas, quote));
    });

    it('bounds the postOp term by the userOp postOp limit if the quote ever exceeds it', () => {
        const oversizedQuote = { ...quote, postOpGas: 100_000n }; // > pmPostOpGL (69k)
        // (50k + 60k + 70k + 40k + 69k) * 100 — the limit wins over the quote
        expect(calculateDisplayTokenCost(gas, oversizedQuote)).toBe(28_900_000n);
    });

    it('uses measured gas instead of the summed limits when provided', () => {
        // (100k measured + 19k postOp) * 100 = 11_900_000 — limits ignored
        expect(calculateDisplayTokenCost(gas, quote, { measuredGas: 100_000n })).toBe(11_900_000n);
    });
});

describe('computeMeasuredDisplayGas', () => {
    it('combines pVG, the pm verification limit, split-buffered phases, and EP overhead', () => {
        // 50k pVG + 40k pmVerGL + 30k*1.05 + 50k*1.10 + 25k EP (unused callGas 20k < 40k -> no penalty)
        const measured = { verificationGasUsed: 30_000n, executionGasUsed: 50_000n };
        expect(computeMeasuredDisplayGas(gas, measured)).toBe(201_500n);
    });

    it('treats a missing paymaster verification limit as zero', () => {
        const noPmGas = { ...gas, paymasterVerificationGasLimit: undefined };
        // 50k + 0 + 31_500 + 55_000 + 25k
        expect(computeMeasuredDisplayGas(noPmGas, { verificationGasUsed: 30_000n, executionGasUsed: 50_000n })).toBe(
            161_500n
        );
    });

    it('adds the EntryPoint unused-callGas penalty when the gap exceeds 40k', () => {
        // callGasLimit 200k - 50k measured = 150k unused > 40k -> +15k penalty
        const paddedGas = { ...gas, callGasLimit: 200_000n };
        // 50k + 40k + 31_500 + 55_000 + 25k + 15_000
        expect(computeMeasuredDisplayGas(paddedGas, { verificationGasUsed: 30_000n, executionGasUsed: 50_000n })).toBe(
            216_500n
        );
    });
});

describe('buildErc20PaymasterContext', () => {
    it('uses the ceiling (tokenCostMax) as the approve amount, not the display cost', () => {
        const tokens: TokenInfo[] = [{ address: TOKEN, symbol: 'USDC', decimals: 6, balance: 40_000_000n }];
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], tokens, { displayGasPrice: 52n });
        const context = buildErc20PaymasterContext(est);
        expect(context.token).toBe(TOKEN);
        expect(context.gas).toBe(est.tokenCostMax.toString());
        expect(context.gas).not.toBe(est.tokenCost.toString());
    });
});

describe('withApprovalMargin', () => {
    it('adds a quarter', () => {
        expect(withApprovalMargin(30_800_000n)).toBe(38_500_000n);
    });

    it('rounds up so the allowance never lands under the margin', () => {
        // 1.25 -> 2, 3.75 -> 4
        expect(withApprovalMargin(1n)).toBe(2n);
        expect(withApprovalMargin(3n)).toBe(4n);
    });

    it('leaves zero at zero', () => {
        expect(withApprovalMargin(0n)).toBe(0n);
    });
});

describe('computeEffectiveGasPrice', () => {
    it('returns buffered base fee plus priority when under the ceiling', () => {
        // 40 * 1.25 + 2 = 52
        expect(computeEffectiveGasPrice(gas, 40n)).toBe(52n);
    });

    it('caps at maxFeePerGas', () => {
        expect(computeEffectiveGasPrice(gas, 1_000n)).toBe(gas.maxFeePerGas);
    });

    it('handles a missing priority fee', () => {
        expect(computeEffectiveGasPrice({ maxFeePerGas: 100n }, 40n)).toBe(50n);
    });

    it('accepts a custom buffer', () => {
        // 40 * 2.0 + 2 = 82
        expect(computeEffectiveGasPrice(gas, 40n, 20_000n)).toBe(82n);
    });
});

describe('calculateTokenEstimatesFromGas', () => {
    const tokens: TokenInfo[] = [{ address: TOKEN, symbol: 'USDC', decimals: 6, balance: 40_000_000n }];

    it('returns the realistic cost as tokenCost and the ceiling as tokenCostMax', () => {
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], tokens, { displayGasPrice: 52n });
        // display: 239_000 * 52 = 12_428_000 | max: 308_000 * 100 = 30_800_000
        expect(est.tokenCost).toBe(12_428_000n);
        expect(est.tokenCostMax).toBe(30_800_000n);
        expect(est.tokenCostFormatted).toBe('12.43');
        expect(est.tokenCostMaxFormatted).toBe('30.80');
    });

    it('falls back to ceiling-priced display when no effective price is available', () => {
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], tokens);
        expect(est.tokenCost).toBe(23_900_000n);
        expect(est.tokenCostMax).toBe(30_800_000n);
    });

    it('never displays more than the ceiling', () => {
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], tokens, { displayGasPrice: 1_000n });
        expect(est.tokenCost).toBe(est.tokenCostMax);
    });

    it('prices the display from measured gas when provided', () => {
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], tokens, {
            displayGasPrice: 52n,
            measuredGas: 174_000n,
        });
        // (174k + 19k) * 52 = 10_036_000; ceiling untouched
        expect(est.tokenCost).toBe(10_036_000n);
        expect(est.tokenCostMax).toBe(30_800_000n);
    });

    it('caps a measured display at the ceiling', () => {
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], tokens, { measuredGas: 10_000_000n });
        expect(est.tokenCost).toBe(est.tokenCostMax);
    });

    it('checks balance against the approved amount, not the displayed estimate', () => {
        // Balance covers the display (12.4) but not the approved amount (38.5)
        const poor: TokenInfo[] = [{ address: TOKEN, symbol: 'USDC', decimals: 6, balance: 20_000_000n }];
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], poor, { displayGasPrice: 52n });
        expect(est.hasSufficientBalance).toBe(false);

        const rich: TokenInfo[] = [{ address: TOKEN, symbol: 'USDC', decimals: 6, balance: 38_500_000n }];
        const [ok] = calculateTokenEstimatesFromGas(gas, [quote], rich, { displayGasPrice: 52n });
        expect(ok.hasSufficientBalance).toBe(true);
    });

    it('reports the approved amount as the ceiling plus a quarter', () => {
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], tokens, { displayGasPrice: 52n });
        // 30_800_000 * 1.25
        expect(est.tokenCostApproved).toBe(38_500_000n);
        expect(est.tokenCostApprovedFormatted).toBe('38.50');
    });

    // The paymaster refuses an op whose allowance is under its own max fee,
    // and that fee moves between the estimate and the send.
    it('rejects a balance that covers the ceiling but not the margin on top', () => {
        const tight: TokenInfo[] = [{ address: TOKEN, symbol: 'USDC', decimals: 6, balance: 30_800_000n }];
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], tight, { displayGasPrice: 52n });
        expect(est.hasSufficientBalance).toBe(false);
    });

    it("carries the quote's native-to-USD rate onto the estimate, and leaves it out when absent", () => {
        const [withRate] = calculateTokenEstimatesFromGas(
            gas,
            [{ ...quote, exchangeRateNativeToUsd: 3_300_000_000n }],
            tokens
        );
        expect(withRate.exchangeRateNativeToUsd).toBe(3_300_000_000n);

        const [withoutRate] = calculateTokenEstimatesFromGas(gas, [quote], tokens);
        expect(withoutRate).not.toHaveProperty('exchangeRateNativeToUsd');
    });

    it('matches tokens case-insensitively and defaults unknown tokens', () => {
        const lower: TokenInfo[] = [
            { address: TOKEN.toLowerCase() as TokenInfo['address'], symbol: 'USDC', decimals: 6, balance: 0n },
        ];
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], lower);
        expect(est.symbol).toBe('USDC');

        const [unknown] = calculateTokenEstimatesFromGas(gas, [quote], []);
        expect(unknown.symbol).toBe('UNKNOWN');
        expect(unknown.decimals).toBe(18);
        expect(unknown.hasSufficientBalance).toBe(false);
    });

    it('respects zero-decimal tokens instead of coercing them to 18', () => {
        const zeroDec: TokenInfo[] = [{ address: TOKEN, symbol: 'PTS', decimals: 0, balance: 40_000_000n }];
        const [est] = calculateTokenEstimatesFromGas(gas, [quote], zeroDec);
        expect(est.decimals).toBe(0);
        // 23_900_000 smallest units at 0 decimals => "23900000.00", never "0.0000"
        expect(est.tokenCostFormatted).toBe('23900000.00');
    });
});

// The quotes are the first call `estimateErc20PaymasterCosts` makes, and the only
// one to our proxy that went out without saying which dApp it acts for. Keyless
// that leaves nothing to attribute it to, and the proxy turns it down.
describe('fetchTokenQuotes and the calling dApp', () => {
    const QUOTES = {
        jsonrpc: '2.0',
        id: 1,
        result: { quotes: [{ token: '0xabc', postOpGas: '1', exchangeRate: '2', paymaster: '0xdef' }] },
    };

    function headersSent(): Record<string, string> {
        return (vi.mocked(globalThis.fetch).mock.calls[0][1] as { headers: Record<string, string> }).headers;
    }

    afterEach(() => {
        setDappOrigin(undefined);
        vi.unstubAllGlobals();
    });

    it('names the dApp on a quote from our proxy', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(JSON.stringify(QUOTES)))
        );
        setDappOrigin('https://dapp.example');

        await fetchTokenQuotes(`${JAW_PAYMASTER_URL}?chainId=8453`, 8453, ['0xabc']);

        expect(headersSent()['x-dapp-origin']).toBe('https://dapp.example');
    });

    it('sends no dApp header to a paymaster the dApp pointed us at', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(JSON.stringify(QUOTES)))
        );
        setDappOrigin('https://dapp.example');

        await fetchTokenQuotes('https://paymaster.dapp.example', 8453, ['0xabc']);

        expect(headersSent()['x-dapp-origin']).toBeUndefined();
    });

    it('sends no dApp header from a dApp page, where the browser sets the Origin', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(JSON.stringify(QUOTES)))
        );

        await fetchTokenQuotes(`${JAW_PAYMASTER_URL}?chainId=8453`, 8453, ['0xabc']);

        expect(headersSent()['x-dapp-origin']).toBeUndefined();
    });

    it('reports the status when the proxy answers with an error', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('{"statusCode":500,"message":"Internal server error"}', { status: 500 }))
        );

        await expect(fetchTokenQuotes(`${JAW_PAYMASTER_URL}?chainId=8453`, 8453, ['0xabc'])).rejects.toThrow(
            'jaw_getTokenQuotes failed with 500: {"statusCode":500,"message":"Internal server error"}'
        );
    });

    // A caller tells a failure worth retrying from one that answers the same every time by the
    // status or code, so the error carries them where viem's own errors do.
    it('keeps the status of an error answer as an HttpRequestError cause, with no api key in its url', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('upstream unavailable', { status: 503 }))
        );

        const error = await fetchTokenQuotes(`${JAW_PAYMASTER_URL}?chainId=8453&api-key=secret`, 8453, ['0xabc']).catch(
            (e: unknown) => e
        );

        expect((error as Error).message).toBe('jaw_getTokenQuotes failed with 503: upstream unavailable');
        const cause = (error as Error).cause;
        expect(cause).toBeInstanceOf(HttpRequestError);
        expect((cause as HttpRequestError).status).toBe(503);
        expect((cause as HttpRequestError).url).not.toContain('secret');
    });

    it('keeps the code of a JSON-RPC error as an RpcRequestError cause', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response(
                        JSON.stringify({
                            jsonrpc: '2.0',
                            id: 1,
                            error: { code: -32000, message: 'the fee balance check could not run: try again' },
                        })
                    )
            )
        );

        const error = await fetchTokenQuotes(`${JAW_PAYMASTER_URL}?chainId=8453`, 8453, ['0xabc']).catch(
            (e: unknown) => e
        );

        expect((error as Error).message).toBe(
            'jaw_getTokenQuotes error: the fee balance check could not run: try again'
        );
        const cause = (error as Error).cause;
        expect(cause).toBeInstanceOf(RpcRequestError);
        expect((cause as RpcRequestError).code).toBe(-32000);
    });
});

// ENGR-1462: the quote method is `jaw_getTokenQuotes`, no longer Pimlico's name.
describe('fetchTokenQuotes method name', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('asks for quotes with jaw_getTokenQuotes', async () => {
        const quote = { token: '0xabc', postOpGas: '0x1', exchangeRate: '0x2', paymaster: '0xdef' };
        const fetchMock = vi.fn(
            async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { quotes: [quote] } }))
        );
        vi.stubGlobal('fetch', fetchMock);

        const quotes = await fetchTokenQuotes(`${JAW_PAYMASTER_URL}?chainId=8453`, 8453, ['0xabc']);

        const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(body.method).toBe('jaw_getTokenQuotes');
        expect(quotes).toEqual([{ tokenAddress: '0xabc', postOpGas: 1n, exchangeRate: 2n, paymasterAddress: '0xdef' }]);
    });
});

describe('fetchTokenQuotes native-to-USD rate', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const answer = (quote: Record<string, string>) =>
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { quotes: [quote] } })))
        );

    // A USDC quote the JAW paymaster returned on Base mainnet.
    const BASE_USDC_QUOTE = {
        paymaster: '0x0981Ad78B242ef71174b71bee51C753CBEef4E42',
        token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        postOpGas: '0xc350',
        exchangeRate: '0x767a9d09',
        exchangeRateNativeToUsd: '0x766bf6b8',
    };

    it('keeps exchangeRateNativeToUsd from the quote', async () => {
        answer(BASE_USDC_QUOTE);
        const [quote] = await fetchTokenQuotes(`${JAW_PAYMASTER_URL}?chainId=8453`, 8453, [
            BASE_USDC_QUOTE.token as Address,
        ]);
        expect(quote).toEqual({
            tokenAddress: BASE_USDC_QUOTE.token,
            postOpGas: 50_000n,
            exchangeRate: 1_987_747_081n,
            exchangeRateNativeToUsd: 1_986_787_000n,
            paymasterAddress: BASE_USDC_QUOTE.paymaster,
        });
        // The markup in both rates cancels: 100 USDC is worth about $99.95.
        const usd6 = (100_000_000n * quote.exchangeRateNativeToUsd!) / quote.exchangeRate;
        expect(usd6).toBe(99_951_700n);
    });

    it('leaves exchangeRateNativeToUsd out when the paymaster does not send it', async () => {
        const { exchangeRateNativeToUsd: _, ...withoutRate } = BASE_USDC_QUOTE;
        answer(withoutRate);
        const [quote] = await fetchTokenQuotes(`${JAW_PAYMASTER_URL}?chainId=8453`, 8453, [
            BASE_USDC_QUOTE.token as Address,
        ]);
        expect(quote).not.toHaveProperty('exchangeRateNativeToUsd');
    });
});

// Every request, from the quote to the bundler, goes through the stubbed fetch, so
// viem's own error mapping runs on what a bundler answers.
describe('estimateErc20PaymasterCosts failures', () => {
    const PAYMASTER_URL = 'https://paymaster.test';
    const chain = { id: 84532, rpcUrl: 'https://rpc.test' };
    const tokens: TokenInfo[] = [{ address: TOKEN, symbol: 'USDC', decimals: 6, balance: 0n }];
    const calls = [{ to: TOKEN }];

    const account = {
        address: '0x1111111111111111111111111111111111111111',
        entryPoint: { address: entryPoint08Address, abi: entryPoint08Abi, version: '0.8' },
        encodeCalls: async () => '0x',
        getFactoryArgs: async () => ({ factory: undefined, factoryData: undefined }),
        getNonce: async () => 0n,
        getStubSignature: async () => '0x',
    } as unknown as SmartAccount;

    const QUOTES = {
        quotes: [{ token: TOKEN, postOpGas: '0x4a38', exchangeRate: '0xde0b6b3a7640000', paymaster: PAYMASTER }],
    };

    const answers: Record<string, unknown> = {
        eth_chainId: '0x14a34',
        eth_maxPriorityFeePerGas: '0x1',
        eth_getBlockByNumber: {
            number: '0x1',
            hash: `0x${'11'.repeat(32)}`,
            timestamp: '0x1',
            baseFeePerGas: '0x1',
            transactions: [],
        },
        pm_getPaymasterStubData: {
            paymaster: PAYMASTER,
            paymasterData: '0x',
            paymasterVerificationGasLimit: '0x10000',
            paymasterPostOpGasLimit: '0x10000',
            isFinal: true,
        },
    };

    // `failing` (the bundler's estimation by default) answers with `bundler`; every
    // other method gets the canned answer above.
    function stubNetwork(
        bundler: { code: number; message: string } | 'down',
        quotes: unknown = QUOTES,
        failing = 'eth_estimateUserOperationGas'
    ) {
        vi.stubGlobal(
            'fetch',
            vi.fn(async (_url: string, init: { body: string }) => {
                const { id, method } = JSON.parse(init.body);
                if (method === 'jaw_getTokenQuotes') {
                    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: quotes }));
                }
                if (method === failing) {
                    if (bundler === 'down') throw new TypeError('fetch failed');
                    return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: bundler }));
                }
                return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: answers[method] }));
            })
        );
    }

    function estimate(options?: { permissionId?: Hex }) {
        return estimateErc20PaymasterCosts(account, calls, chain, PAYMASTER_URL, tokens, options);
    }

    async function failure(promise: Promise<unknown>): Promise<Erc20EstimationError> {
        const error = await promise.then(
            () => undefined,
            (e: unknown) => e
        );
        expect(error).toBeInstanceOf(Erc20EstimationError);
        return error as Erc20EstimationError;
    }

    afterEach(() => {
        vi.unstubAllGlobals();
        relayRequest.mockReset();
        delete answers.eth_estimateUserOperationGas;
    });

    it('marks a quote the proxy refuses as the quote phase, keeping the original error', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('Internal server error', { status: 500 }))
        );

        const error = await failure(estimate());

        expect(error.name).toBe('Erc20EstimationError');
        expect(error.phase).toBe('quote');
        expect(error.reason).toBe('unknown');
        expect(error.message).toBe('jaw_getTokenQuotes failed with 500: Internal server error');
        expect(error.cause).toBeInstanceOf(Error);
        expect((error.cause as Error).message).toBe(error.message);
    });

    it('marks a JSON-RPC error on the quote as the quote phase', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(
                async () =>
                    new Response(
                        JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad token' } })
                    )
            )
        );

        const error = await failure(estimate());

        expect(error.phase).toBe('quote');
        expect(error.message).toBe('jaw_getTokenQuotes error: bad token');
    });

    it('marks an empty quote list as the quote phase', async () => {
        stubNetwork({ code: -32521, message: 'unused' }, { quotes: [] });

        const error = await failure(estimate());

        expect(error.phase).toBe('quote');
        expect(error.reason).toBe('unknown');
        expect(error.message).toBe('No token quotes returned from paymaster');
    });

    it('reads a call revert from the bundler code', async () => {
        stubNetwork({ code: -32521, message: 'execution reverted: 0x' });

        const error = await failure(estimate());

        expect(error.phase).toBe('userOp');
        expect(error.reason).toBe('call-reverted');
        expect(error.cause).toBeInstanceOf(Error);
        expect(error.message).toBe((error.cause as Error).message);
    });

    it('keeps a call revert whose reason says AA33 a call revert', async () => {
        stubNetwork({ code: -32521, message: 'execution reverted: AA33 reverted in the called contract' });

        const error = await failure(estimate());

        expect(error.phase).toBe('userOp');
        expect(error.reason).toBe('call-reverted');
    });

    it.each([
        ['a paymaster refusal', 'FailedOp(0,"AA33 reverted")'],
        ['an account validation failure', 'FailedOp(0,"AA23 reverted")'],
        ['a failed op with revert data', 'FailedOpWithRevert(0,"AA33 reverted",0x)'],
    ])('gives no reason for %s the bundler sends as -32521', async (_, message) => {
        stubNetwork({ code: -32521, message });

        const error = await failure(estimate());

        expect(error.phase).toBe('userOp');
        expect(error.reason).toBe('unknown');
    });

    it('reads a paymaster validation failure from the bundler code', async () => {
        stubNetwork({ code: -32501, message: 'AA33 reverted' });

        expect((await failure(estimate())).reason).toBe('paymaster-validation');
    });

    it('reads an account validation failure from the bundler code', async () => {
        stubNetwork({ code: -32500, message: 'AA23 reverted' });

        expect((await failure(estimate())).reason).toBe('account-validation');
    });

    it('gives no reason for a bundler code outside the three it maps', async () => {
        stubNetwork({ code: -32602, message: 'invalid params' });

        const error = await failure(estimate());

        expect(error.phase).toBe('userOp');
        expect(error.reason).toBe('unknown');
    });

    it('gives no reason when the paymaster, not the bundler, answers with a bundler code', async () => {
        stubNetwork({ code: -32500, message: 'AA23 reverted' }, QUOTES, 'pm_getPaymasterStubData');

        const error = await failure(estimate());

        expect(error.phase).toBe('userOp');
        expect(error.reason).toBe('unknown');
    });

    it('gives no reason when the bundler cannot be reached', async () => {
        stubNetwork('down');

        const error = await failure(estimate());

        expect(error.phase).toBe('userOp');
        expect(error.reason).toBe('unknown');
    }, 15_000);

    it('marks a failed permission lookup as the permission phase', async () => {
        stubNetwork({ code: -32521, message: 'unused' });
        const relayError = new Error('permission not found');
        relayRequest.mockRejectedValue(relayError);

        const error = await failure(estimate({ permissionId: `0x${'ab'.repeat(32)}` }));

        expect(error.phase).toBe('permission');
        expect(error.reason).toBe('unknown');
        expect(error.cause).toBe(relayError);
        expect(error.message).toBe('permission not found');
    });

    it('keeps a failure that is not an Error as the cause, with its text as the message', async () => {
        stubNetwork({ code: -32521, message: 'unused' });
        relayRequest.mockRejectedValue('relay down');

        const error = await failure(estimate({ permissionId: `0x${'ab'.repeat(32)}` }));

        expect(error.phase).toBe('permission');
        expect(error.cause).toBe('relay down');
        expect(error.message).toBe('relay down');
    });

    it('prices the ceiling from the limits the bundler returns when nothing fails', async () => {
        answers.eth_estimateUserOperationGas = {
            preVerificationGas: '0xc350',
            verificationGasLimit: '0xea60',
            callGasLimit: '0x11170',
            paymasterVerificationGasLimit: '0x9c40',
            paymasterPostOpGasLimit: '0x10d88',
        };
        stubNetwork({ code: -32601, message: 'eth_simulateV1 not supported' }, QUOTES, 'eth_simulateV1');

        const [result] = await estimate();

        expect(result.tokenAddress).toBe(TOKEN);
        expect(result.tokenCostMax).toBeGreaterThan(0n);
        expect(result.tokenCost).toBeLessThanOrEqual(result.tokenCostMax);
        expect(result.hasSufficientBalance).toBe(false);
    });

    // The ceiling is what the approve is sized from, so it has to cover the limits the userOp is
    // signed with. Every gas unit costs the same, so raising callGasLimit by a million prices the
    // gas unit, and the caller's limits then move the ceiling by exactly what they add.
    it('prices the ceiling from the gas limits the caller sets, over the bundler ones', async () => {
        answers.eth_estimateUserOperationGas = {
            preVerificationGas: '0xc350',
            verificationGasLimit: '0xea60', // 60,000
            callGasLimit: '0x11170', // 70,000
            paymasterVerificationGasLimit: '0x9c40',
            paymasterPostOpGasLimit: '0x10d88',
        };
        stubNetwork({ code: -32601, message: 'eth_simulateV1 not supported' }, QUOTES, 'eth_simulateV1');
        const withGas = (gas?: object) =>
            estimateErc20PaymasterCosts(account, calls, chain, PAYMASTER_URL, tokens, { gas } as never);

        const [bundlers] = await withGas();
        const [oneMillionMore] = await withGas({ callGasLimit: 1_070_000n });
        const [callers] = await withGas({ callGasLimit: 5_500_000n, verificationGasLimit: 300_000n });

        const perMillion = oneMillionMore.tokenCostMax - bundlers.tokenCostMax;
        expect(perMillion).toBeGreaterThan(0n);
        // (5,500,000 - 70,000) + (300,000 - 60,000) = 5,670,000 more gas.
        expect((callers.tokenCostMax - bundlers.tokenCostMax) * 1_000_000n).toBe(perMillion * 5_670_000n);
    });

    // PR 653: an owner holding a token the paymaster cannot price, listed before
    // USDC, could not pay with USDC either — the stub request named the unpriced one.
    it('estimates with a token the paymaster priced when an unpriced one comes first', async () => {
        const UNPRICED = '0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB';
        answers.eth_estimateUserOperationGas = {
            preVerificationGas: '0xc350',
            verificationGasLimit: '0xea60',
            callGasLimit: '0x11170',
            paymasterVerificationGasLimit: '0x9c40',
            paymasterPostOpGasLimit: '0x10d88',
        };
        const stubTokens: string[] = [];
        const callData: string[] = [];
        vi.stubGlobal(
            'fetch',
            vi.fn(async (_url: string, init: { body: string }) => {
                const { id, method, params } = JSON.parse(init.body);
                const reply = (body: object) => new Response(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
                if (method === 'jaw_getTokenQuotes') return reply({ result: QUOTES }); // USDC only
                if (method === 'pm_getPaymasterStubData') {
                    const token = String(params[3]?.token);
                    stubTokens.push(token);
                    if (token.toLowerCase() === UNPRICED.toLowerCase()) {
                        return reply({ error: { code: -32602, message: `no price for ${token}` } });
                    }
                }
                if (method === 'eth_estimateUserOperationGas') callData.push(String(params[0].callData).toLowerCase());
                if (method === 'eth_simulateV1') return reply({ error: { code: -32601, message: 'not supported' } });
                return reply({ result: answers[method] });
            })
        );

        const results = await estimateErc20PaymasterCosts(account, calls, chain, PAYMASTER_URL, [
            { address: UNPRICED, symbol: 'aBasUSDC', decimals: 6, balance: 1n },
            ...tokens,
        ]);

        expect(stubTokens.length).toBeGreaterThan(0);
        expect(stubTokens.every((token) => token.toLowerCase() === TOKEN.toLowerCase())).toBe(true);
        // The dummy approve goes to the priced token, never the unpriced one.
        expect(callData.length).toBeGreaterThan(0);
        expect(callData.every((data) => !data.includes(UNPRICED.slice(2).toLowerCase()))).toBe(true);
        expect(results.map((r) => r.tokenAddress)).toEqual([TOKEN]);
        expect(results[0].tokenCostMax).toBeGreaterThan(0n);
    });

    it('marks a bundler failure after a permission lookup as the userOp phase', async () => {
        stubNetwork({ code: -32521, message: 'execution reverted: 0x' });
        relayRequest.mockResolvedValue({
            data: {
                result: {
                    data: {
                        account: account.address,
                        spender: '0x2222222222222222222222222222222222222222',
                        start: 0,
                        end: 4_102_444_800,
                        salt: '0x1',
                        calls: [{ target: TOKEN, selector: '0xa9059cbb' }],
                        spends: [],
                    },
                },
            },
        });

        const error = await failure(estimate({ permissionId: `0x${'ab'.repeat(32)}` }));

        expect(error.phase).toBe('userOp');
        expect(error.reason).toBe('call-reverted');
    });
});

describe('the fee balance after the calls', () => {
    const PAYMASTER_URL = 'https://paymaster.test';
    const chain = { id: 84532, rpcUrl: 'https://rpc.test' };
    const USDC = TOKEN;
    const DAI = '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb' as const;
    const SENDER = '0x1111111111111111111111111111111111111111' as const;
    const SENDER_CREATOR = '0x449ED7C3e6Fee6a97311d4b55475DF59C44AdD33' as const;
    const FACTORY = '0x5803c076563C85799989d42Fc00292A8aE52fa9E' as const;
    const BALANCE_OF = '0x70a08231';

    const account = (overrides: Record<string, unknown> = {}) =>
        ({
            address: SENDER,
            entryPoint: { address: entryPoint08Address, abi: entryPoint08Abi, version: '0.8' },
            encodeCalls: async (calls: unknown[]) => {
                encoded.push(calls);
                return '0xb61d27f6';
            },
            isDeployed: async () => true,
            // viem's wrapper: no factory once the account is deployed.
            async getFactoryArgs(this: { isDeployed: () => Promise<boolean> }) {
                return (await this.isDeployed())
                    ? { factory: undefined, factoryData: undefined }
                    : { factory: FACTORY, factoryData: '0x3ffba36f' };
            },
            getNonce: async () => 0n,
            getStubSignature: async () => '0x',
            ...overrides,
        }) as unknown as SmartAccount;

    // 1 token unit per wei of gas for USDC, 2 for DAI.
    const QUOTES = {
        quotes: [
            { token: USDC, postOpGas: '0x4a38', exchangeRate: '0xde0b6b3a7640000', paymaster: PAYMASTER },
            { token: DAI, postOpGas: '0x4a38', exchangeRate: '0x1bc16d674ec80000', paymaster: PAYMASTER },
        ],
    };
    const tokens: TokenInfo[] = [
        { address: USDC, symbol: 'USDC', decimals: 6, balance: 10n ** 12n },
        { address: DAI, symbol: 'DAI', decimals: 18, balance: 10n ** 12n },
    ];

    interface Network {
        /** balanceOf(sender) after the calls, per token; a missing token's read reverts, a null one has no code, a hex one answers that data. */
        after?: Record<string, bigint | null | Hex>;
        replayStatus?: '0x1' | '0x0';
        simulateDown?: boolean;
        /** Reads that revert with this data, per token. */
        reverted?: Record<string, Hex>;
        /** Hold the quotes until the balance simulation has been asked for, or fail them after a second. */
        quotesAfterSimulation?: boolean;
        paymasterData?: { code: number; message: string; data?: unknown };
        /** Tokens pm_getPaymasterData refuses as short after the calls. */
        refuse?: string[];
        quotes?: unknown;
    }

    // Requests seen, so a test can read what was simulated and which token the
    // paymaster was asked about.
    let seen: Array<{ method: string; params: unknown[] }> = [];
    // The call lists the account encoded: the replay's first, then the userOp's.
    let encoded: unknown[][] = [];

    function stubNetwork(net: Network = {}) {
        seen = [];
        encoded = [];
        let simulated: () => void = () => undefined;
        const simulation = new Promise<void>((resolve) => (simulated = resolve));
        vi.stubGlobal(
            'fetch',
            vi.fn(async (_url: string, init: { body: string }) => {
                const { id, method, params } = JSON.parse(init.body);
                seen.push({ method, params });
                const reply = (body: object) => new Response(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
                switch (method) {
                    case 'jaw_getTokenQuotes':
                        if (net.quotesAfterSimulation) {
                            const timeout = new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), 1_000));
                            if ((await Promise.race([simulation, timeout])) === 'late') {
                                return reply({ error: { code: -32000, message: 'no simulation ran alongside' } });
                            }
                        }
                        return reply({ result: net.quotes ?? QUOTES });
                    case 'eth_call':
                        return reply({ result: encodeAbiParameters([{ type: 'address' }], [SENDER_CREATOR]) });
                    case 'eth_simulateV1': {
                        simulated();
                        if (net.simulateDown) return reply({ error: { code: -32601, message: 'not supported' } });
                        const calls = params[0].blockStateCalls[0].calls as Array<{
                            to: string;
                            input?: string;
                            data?: string;
                        }>;
                        const results = calls.map((call) => {
                            const data = call.input ?? call.data ?? '0x';
                            if (!data.startsWith(BALANCE_OF)) {
                                const toSender = call.to.toLowerCase() === SENDER.toLowerCase();
                                return {
                                    status: toSender ? (net.replayStatus ?? '0x1') : '0x1',
                                    gasUsed: '0xea60',
                                    returnData: '0x',
                                    logs: [],
                                };
                            }
                            const revert = Object.entries(net.reverted ?? {}).find(
                                ([token]) => token.toLowerCase() === call.to.toLowerCase()
                            )?.[1];
                            if (revert) return { status: '0x0', gasUsed: '0x5208', returnData: revert, logs: [] };
                            const balance = Object.entries(net.after ?? {}).find(
                                ([token]) => token.toLowerCase() === call.to.toLowerCase()
                            )?.[1];
                            if (balance === undefined)
                                return { status: '0x0', gasUsed: '0x5208', returnData: '0x', logs: [] };
                            if (balance === null)
                                return { status: '0x1', gasUsed: '0x5208', returnData: '0x', logs: [] };
                            const returnData =
                                typeof balance === 'string'
                                    ? balance
                                    : encodeAbiParameters([{ type: 'uint256' }], [balance]);
                            return { status: '0x1', gasUsed: '0x5208', returnData, logs: [] };
                        });
                        return reply({
                            result: [
                                {
                                    number: '0x1',
                                    hash: `0x${'11'.repeat(32)}`,
                                    timestamp: '0x1',
                                    transactions: [],
                                    calls: results,
                                },
                            ],
                        });
                    }
                    case 'pm_getPaymasterStubData':
                        return reply({
                            result: {
                                paymaster: PAYMASTER,
                                paymasterData: '0x',
                                paymasterVerificationGasLimit: '0x10000',
                                paymasterPostOpGasLimit: '0x10000',
                                isFinal: false,
                            },
                        });
                    case 'pm_getPaymasterData': {
                        if (net.paymasterData) return reply({ error: net.paymasterData });
                        const token = String((params[3] as { token?: string })?.token).toLowerCase();
                        if (net.refuse?.some((t) => t.toLowerCase() === token)) {
                            return reply({
                                error: {
                                    code: -32602,
                                    message: `insufficient fee balance: the paymaster may take 10 of ${token}`,
                                    data: { reason: 'FEE_BALANCE_AFTER_CALLS', token },
                                },
                            });
                        }
                        return reply({
                            result: {
                                paymaster: PAYMASTER,
                                paymasterData: '0x',
                                paymasterVerificationGasLimit: '0x10000',
                                paymasterPostOpGasLimit: '0x10000',
                            },
                        });
                    }
                    case 'eth_estimateUserOperationGas':
                        return reply({
                            result: {
                                preVerificationGas: '0xc350',
                                verificationGasLimit: '0xea60',
                                callGasLimit: '0x11170',
                                paymasterVerificationGasLimit: '0x10000',
                                paymasterPostOpGasLimit: '0x10000',
                            },
                        });
                    case 'eth_chainId':
                        return reply({ result: '0x14a34' });
                    case 'eth_maxPriorityFeePerGas':
                        return reply({ result: '0x1' });
                    case 'eth_getBlockByNumber':
                        return reply({
                            result: {
                                number: '0x1',
                                hash: `0x${'11'.repeat(32)}`,
                                timestamp: '0x1',
                                baseFeePerGas: '0x1',
                                transactions: [],
                            },
                        });
                    default:
                        return reply({ result: null });
                }
            })
        );
    }

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const estimate = (acc = account(), calls: Array<{ to: Address; value?: bigint; data?: Hex }> = [{ to: USDC }]) =>
        estimateErc20PaymasterCosts(acc, calls, chain, PAYMASTER_URL, tokens);

    /** The balance simulation: the eth_simulateV1 request that reads balanceOf. */
    const balanceSimulation = () =>
        seen.find(
            (r) =>
                r.method === 'eth_simulateV1' &&
                (
                    r.params[0] as { blockStateCalls: Array<{ calls: Array<{ input?: string; data?: string }> }> }
                ).blockStateCalls[0].calls.some((c) => (c.input ?? c.data ?? '').startsWith(BALANCE_OF))
        );

    const tokensAskedOf = (method: string) =>
        seen
            .filter((r) => r.method === method)
            .map((r) => String((r.params[3] as { token?: string })?.token).toLowerCase());

    function byToken(estimates: TokenEstimate[], token: string): TokenEstimate {
        const found = estimates.find((e) => e.tokenAddress.toLowerCase() === token.toLowerCase());
        if (!found) throw new Error(`no estimate for ${token}`);
        return found;
    }

    it('marks a token the calls drain short after the calls, and another covered', async () => {
        stubNetwork({ after: { [USDC]: 0n, [DAI]: 10n ** 12n } });

        const estimates = await estimate();
        const usdc = byToken(estimates, USDC);
        const dai = byToken(estimates, DAI);

        expect(usdc.feeAfterCalls).toEqual({ status: 'short', balanceAfter: 0n });
        expect(usdc.hasSufficientBalance).toBe(false);
        expect(dai.feeAfterCalls).toEqual({ status: 'covered', balanceAfter: 10n ** 12n });
        expect(dai.hasSufficientBalance).toBe(true);
    });

    it('estimates with the token worth the most after the calls, so a drained one fails no other', async () => {
        stubNetwork({ after: { [USDC]: 0n, [DAI]: 10n ** 12n } });

        await estimate();

        const asked = [...tokensAskedOf('pm_getPaymasterStubData'), ...tokensAskedOf('pm_getPaymasterData')];
        expect(asked.length).toBeGreaterThan(1);
        expect(asked.every((token) => token === DAI.toLowerCase())).toBe(true);
    });

    it('compares the balances after the calls by their native value, not their raw amount', async () => {
        // DAI is quoted at 2 units per wei, so 3e12 DAI is worth 1.5e12 wei, under 2e12 USDC.
        stubNetwork({ after: { [USDC]: 2n * 10n ** 12n, [DAI]: 3n * 10n ** 12n } });

        await estimate();

        expect(tokensAskedOf('pm_getPaymasterStubData').every((t) => t === USDC.toLowerCase())).toBe(true);
    });

    it('keeps the first quote on a tie after the calls', async () => {
        // Same native value: 1e12 wei each.
        stubNetwork({ after: { [USDC]: 10n ** 12n, [DAI]: 2n * 10n ** 12n } });

        await estimate();

        expect(tokensAskedOf('pm_getPaymasterStubData').every((t) => t === USDC.toLowerCase())).toBe(true);
    });

    it('reads the balances after the calls while the quotes are still pending', async () => {
        stubNetwork({ after: { [USDC]: 0n, [DAI]: 10n ** 12n }, quotesAfterSimulation: true });

        const estimates = await estimate();

        expect(byToken(estimates, USDC).feeAfterCalls?.status).toBe('short');
    });

    it('keeps the first quote over a token read as empty after the calls', async () => {
        stubNetwork({ after: { [DAI]: 0n } });

        await estimate();

        expect(tokensAskedOf('pm_getPaymasterStubData').every((t) => t === USDC.toLowerCase())).toBe(true);
    });

    it('estimates with a token read after the calls over a first quote it could not read', async () => {
        stubNetwork({ after: { [DAI]: 1n } });

        await estimate();

        expect(tokensAskedOf('pm_getPaymasterStubData').every((t) => t === DAI.toLowerCase())).toBe(true);
    });

    it('keeps a first quote read after the calls over a token it could not read', async () => {
        stubNetwork({ after: { [USDC]: 1n } });

        await estimate();

        expect(tokensAskedOf('pm_getPaymasterStubData').every((t) => t === USDC.toLowerCase())).toBe(true);
    });

    it('leaves a read that reverts with one word of data unchecked after the calls', async () => {
        stubNetwork({ after: { [DAI]: 10n ** 12n }, reverted: { [USDC]: `0x${'00'.repeat(31)}01` } });

        const estimates = await estimate();

        expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'unchecked' });
    });

    it('reads every requested token after the calls in one simulation, from the sender', async () => {
        stubNetwork({ after: { [USDC]: 1n, [DAI]: 1n } });

        await estimate();

        const sims = seen.filter((r) => r.method === 'eth_simulateV1' && r === balanceSimulation());
        expect(sims).toHaveLength(1);
        const calls = (
            sims[0].params[0] as {
                blockStateCalls: Array<{ calls: Array<{ from?: string; to: string; input?: string; data?: string }> }>;
            }
        ).blockStateCalls[0].calls;
        // The calls, from the EntryPoint, then the reads.
        expect(calls[0]).toMatchObject({ from: entryPoint08Address, to: SENDER });
        const reads = calls.slice(1).map((c) => ({
            to: c.to.toLowerCase(),
            args: decodeFunctionData({ abi: erc20Abi, data: (c.input ?? c.data) as Hex }).args,
        }));
        expect(reads).toEqual([
            { to: USDC.toLowerCase(), args: [SENDER] },
            { to: DAI.toLowerCase(), args: [SENDER] },
        ]);
    });

    it('replays the calls as sent, and approves the token it estimated with', async () => {
        stubNetwork({ after: { [USDC]: 0n, [DAI]: 10n ** 12n } });
        const userCall = { to: USDC, value: 5n, data: '0xa9059cbb' as Hex };

        await estimate(account(), [userCall, { to: DAI }]);

        const user = [userCall, { to: DAI, value: 0n, data: '0x' }];
        expect(encoded[0]).toEqual(user);
        const prepared = encoded.at(-1) as Array<{ to: string; data: Hex }>;
        expect(prepared.slice(1)).toEqual(user);
        expect(prepared[0].to).toBe(DAI);
        expect(decodeFunctionData({ abi: erc20Abi, data: prepared[0].data }).functionName).toBe('approve');
    });

    it('replays a permission send through the permissions manager after the calls', async () => {
        stubNetwork({ after: { [USDC]: 10n ** 12n, [DAI]: 10n ** 12n } });
        relayRequest.mockResolvedValue({
            data: {
                result: {
                    data: {
                        account: SENDER,
                        spender: '0x2222222222222222222222222222222222222222',
                        start: 0,
                        end: 4_102_444_800,
                        salt: '0x1',
                        calls: [{ target: USDC, selector: '0xa9059cbb' }],
                        spends: [],
                    },
                },
            },
        });

        await estimateErc20PaymasterCosts(account(), [{ to: USDC }], chain, PAYMASTER_URL, tokens, {
            permissionId: `0x${'ab'.repeat(32)}`,
        });
        relayRequest.mockReset();

        expect(encoded[0]).toEqual([
            { to: PERMISSIONS_MANAGER_ADDRESS, value: 0n, data: expect.stringMatching(/^0x.+/) },
        ]);
        expect((encoded.at(-1) as unknown[]).slice(1)).toEqual(encoded[0]);
    });

    it('leaves an undeployed sender unchecked after the calls when its calls revert after the deploy', async () => {
        stubNetwork({ after: { [USDC]: 10n ** 12n, [DAI]: 10n ** 12n }, replayStatus: '0x0' });

        const estimates = await estimate(account({ isDeployed: async () => false }));

        expect(balanceSimulation()).toBeDefined();
        expect(estimates.map((e) => e.feeAfterCalls)).toEqual([{ status: 'unchecked' }, { status: 'unchecked' }]);
    });

    it('deploys an undeployed sender before replaying the calls', async () => {
        stubNetwork({ after: { [USDC]: 10n ** 12n, [DAI]: 10n ** 12n } });

        const estimates = await estimate(account({ isDeployed: async () => false }));

        const calls = (
            balanceSimulation()?.params[0] as {
                blockStateCalls: Array<{ calls: Array<{ from?: string; to: string }> }>;
            }
        ).blockStateCalls[0].calls;
        expect(calls[0]).toMatchObject({ from: entryPoint08Address, to: SENDER_CREATOR });
        expect(calls[1]).toMatchObject({ from: entryPoint08Address, to: SENDER });
        expect(byToken(estimates, USDC).feeAfterCalls?.status).toBe('covered');
    });

    it('leaves a 7702 sender not yet delegated unchecked after the calls, and estimates with the first quote', async () => {
        stubNetwork({ after: { [USDC]: 0n, [DAI]: 10n ** 12n } });

        const estimates = await estimate(
            account({
                isDeployed: async () => false,
                getFactoryArgs: async () => ({ factory: '0x7702', factoryData: '0x' }),
            })
        );

        expect(balanceSimulation()).toBeUndefined();
        expect(estimates.map((e) => e.feeAfterCalls)).toEqual([{ status: 'unchecked' }, { status: 'unchecked' }]);
        expect(tokensAskedOf('pm_getPaymasterStubData').every((t) => t === USDC.toLowerCase())).toBe(true);
    });

    it('treats the padded 7702 marker the same after the calls', async () => {
        stubNetwork({ after: { [USDC]: 0n } });

        const estimates = await estimate(
            account({
                isDeployed: async () => false,
                getFactoryArgs: async () => ({
                    factory: '0x7702000000000000000000000000000000000000',
                    factoryData: '0x',
                }),
            })
        );

        expect(balanceSimulation()).toBeUndefined();
        expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'unchecked' });
    });

    it('leaves every token unchecked after the calls when the replay reverts', async () => {
        stubNetwork({ after: { [USDC]: 10n ** 12n, [DAI]: 10n ** 12n }, replayStatus: '0x0' });

        const estimates = await estimate();

        expect(balanceSimulation()).toBeDefined();
        expect(estimates.map((e) => e.feeAfterCalls)).toEqual([{ status: 'unchecked' }, { status: 'unchecked' }]);
    });

    it('leaves only the token whose read fails unchecked after the calls', async () => {
        stubNetwork({ after: { [DAI]: 10n ** 12n } });

        const estimates = await estimate();

        expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'unchecked' });
        expect(byToken(estimates, DAI).feeAfterCalls?.status).toBe('covered');
    });

    it('leaves a token with no code unchecked after the calls', async () => {
        stubNetwork({ after: { [USDC]: null, [DAI]: 10n ** 12n } });

        const estimates = await estimate();

        expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'unchecked' });
        expect(byToken(estimates, DAI).feeAfterCalls?.status).toBe('covered');
    });

    it('keeps the other reads after the calls when one token answers garbage', async () => {
        stubNetwork({ after: { [USDC]: '0x01', [DAI]: 10n ** 12n } });

        const estimates = await estimate();

        expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'unchecked' });
        expect(byToken(estimates, DAI).feeAfterCalls?.status).toBe('covered');
    });

    it('falls back to the balance before the calls when the simulation cannot run', async () => {
        stubNetwork({ simulateDown: true });

        const estimates = await estimate();

        expect(estimates.map((e) => e.feeAfterCalls)).toEqual([{ status: 'unchecked' }, { status: 'unchecked' }]);
        expect(estimates.every((e) => e.hasSufficientBalance)).toBe(true);
        expect(tokensAskedOf('pm_getPaymasterStubData').every((t) => t === USDC.toLowerCase())).toBe(true);
    });

    it('leaves every token unchecked after the calls on an EntryPoint other than v0.8', async () => {
        stubNetwork({ after: { [USDC]: 0n } });

        const estimates = await estimate(
            account({ entryPoint: { address: entryPoint08Address, abi: entryPoint08Abi, version: '0.7' } })
        );

        expect(balanceSimulation()).toBeUndefined();
        expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'unchecked' });
    });

    it('keeps a quote failure ahead of a permission failure while the reads after the calls run', async () => {
        stubNetwork({ quotes: { quotes: [] } });
        relayRequest.mockRejectedValue(new Error('permission not found'));

        const error = await estimateErc20PaymasterCosts(account(), [{ to: USDC }], chain, PAYMASTER_URL, tokens, {
            permissionId: `0x${'ab'.repeat(32)}`,
        }).then(
            () => undefined,
            (e: unknown) => e as Erc20EstimationError
        );
        relayRequest.mockReset();

        expect(error).toBeInstanceOf(Erc20EstimationError);
        expect(error?.phase).toBe('quote');
    });

    describe('the paymaster refusing the fee after the calls', () => {
        const refusal = (message: string, data?: unknown) => ({
            paymasterData: { code: -32602, message, ...(data ? { data } : {}) },
        });

        async function failure(net: Network) {
            stubNetwork({ after: { [USDC]: 10n ** 12n, [DAI]: 0n }, ...net });
            const error = await estimate().then(
                () => undefined,
                (e: unknown) => e
            );
            expect(error).toBeInstanceOf(Erc20EstimationError);
            return error as Erc20EstimationError;
        }

        it.each(['FEE_BALANCE_AFTER_CALLS', 'FEE_ALLOWANCE_AFTER_CALLS'])(
            'reads %s from the error data, naming the token it estimated with',
            async (reason) => {
                const error = await failure(refusal('the fee could not be collected', { reason, token: USDC }));

                expect(error.phase).toBe('userOp');
                expect(error.reason).toBe('fee-not-payable-after-calls');
                expect(error.token).toBe(USDC);
                expect(error.message).toContain('the fee could not be collected');
            }
        );

        it('names the token it estimated with when that is not the first quote', async () => {
            const error = await failure({
                after: { [USDC]: 0n, [DAI]: 10n ** 12n },
                ...refusal('the fee could not be collected', { reason: 'FEE_BALANCE_AFTER_CALLS', token: DAI }),
            });

            expect(error.reason).toBe('fee-not-payable-after-calls');
            expect(error.token).toBe(DAI);
        });

        it.each(['balance', 'allowance'])('falls back to the message for an insufficient fee %s', async (what) => {
            const error = await failure(
                refusal(
                    `insufficient fee ${what}: the paymaster may take 10 of ${USDC}, the sender holds 1 after the calls`
                )
            );

            expect(error.reason).toBe('fee-not-payable-after-calls');
            expect(error.token).toBe(USDC);
        });

        it('gives no reason when the fee words are not where the paymaster puts them', async () => {
            const error = await failure(refusal(`sender check failed: insufficient fee balance: of ${USDC}`));

            expect(error.reason).toBe('unknown');
        });

        it('reads a fee refusal only in the userOp phase', () => {
            const cause = new RpcRequestError({
                body: {},
                error: { code: -32602, message: 'x', data: { reason: 'FEE_BALANCE_AFTER_CALLS' } },
                url: PAYMASTER_URL,
            });

            expect(new Erc20EstimationError('quote', cause, USDC)).toMatchObject({
                reason: 'unknown',
                token: undefined,
            });
            expect(new Erc20EstimationError('userOp', cause, USDC)).toMatchObject({
                reason: 'fee-not-payable-after-calls',
                token: USDC,
            });
        });

        it('estimates with the next quote when the paymaster refuses an unread first one, as on an undelegated 7702 account', async () => {
            stubNetwork({ after: {}, refuse: [USDC] });

            const estimates = await estimate();

            expect(tokensAskedOf('pm_getPaymasterData')).toContain(DAI.toLowerCase());
            expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'short' });
            expect(byToken(estimates, USDC).hasSufficientBalance).toBe(false);
            expect(byToken(estimates, DAI).feeAfterCalls).toEqual({ status: 'unchecked' });
            expect(byToken(estimates, DAI).hasSufficientBalance).toBe(true);
        });

        it('falls back to the first quote when a token read after the calls is refused over it', async () => {
            // USDC's read fails, DAI reads 1 and is picked, and the paymaster refuses DAI.
            stubNetwork({ after: { [DAI]: 1n }, refuse: [DAI] });

            const estimates = await estimate();

            expect(tokensAskedOf('pm_getPaymasterData').at(-1)).toBe(USDC.toLowerCase());
            expect(byToken(estimates, DAI).feeAfterCalls).toEqual({ status: 'short', balanceAfter: 1n });
            expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'unchecked' });
            expect(byToken(estimates, USDC).hasSufficientBalance).toBe(true);
        });

        it('reports a refused token short even when its balance after the calls read covered', async () => {
            // A batch that resets the paymaster allowance reads covered and is still refused.
            stubNetwork({ after: { [USDC]: 10n ** 12n, [DAI]: 10n ** 12n }, refuse: [USDC] });

            const estimates = await estimate();

            expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'short', balanceAfter: 10n ** 12n });
            expect(byToken(estimates, USDC).hasSufficientBalance).toBe(false);
            expect(byToken(estimates, DAI).feeAfterCalls).toEqual({ status: 'covered', balanceAfter: 10n ** 12n });
        });

        it('throws the first refusal when the next quote is refused too', async () => {
            stubNetwork({ after: {}, refuse: [USDC, DAI] });

            const error = await estimate().then(
                () => undefined,
                (e: unknown) => e
            );

            expect(error).toBeInstanceOf(Erc20EstimationError);
            expect((error as Erc20EstimationError).reason).toBe('fee-not-payable-after-calls');
            expect((error as Erc20EstimationError).token).toBe(USDC);
        });

        it('keeps trying the other quotes until one is accepted', async () => {
            const USDT = '0x3333333333333333333333333333333333333333' as const;
            stubNetwork({
                after: {},
                refuse: [USDC, DAI],
                quotes: { quotes: [...QUOTES.quotes, { ...QUOTES.quotes[0], token: USDT }] },
            });

            const estimates = await estimateErc20PaymasterCosts(account(), [{ to: USDC }], chain, PAYMASTER_URL, [
                ...tokens,
                { address: USDT, symbol: 'USDT', decimals: 6, balance: 10n ** 12n },
            ]);

            expect(tokensAskedOf('pm_getPaymasterData').at(-1)).toBe(USDT.toLowerCase());
            expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'short' });
            expect(byToken(estimates, DAI).feeAfterCalls).toEqual({ status: 'short' });
            expect(byToken(estimates, USDT).hasSufficientBalance).toBe(true);
        });

        it('asks the paymaster nothing about a token read as 0 after the calls', async () => {
            const USDT = '0x3333333333333333333333333333333333333333' as const;
            stubNetwork({
                after: { [USDC]: 0n },
                refuse: [USDC, DAI],
                quotes: { quotes: [...QUOTES.quotes, { ...QUOTES.quotes[0], token: USDT }] },
            });

            const estimates = await estimateErc20PaymasterCosts(account(), [{ to: USDC }], chain, PAYMASTER_URL, [
                ...tokens,
                { address: USDT, symbol: 'USDT', decimals: 6, balance: 10n ** 12n },
            ]);

            expect(tokensAskedOf('pm_getPaymasterStubData')).toEqual([DAI.toLowerCase(), USDT.toLowerCase()]);
            expect(byToken(estimates, USDC).feeAfterCalls).toEqual({ status: 'short', balanceAfter: 0n });
            expect(byToken(estimates, DAI).feeAfterCalls).toEqual({ status: 'short' });
            expect(byToken(estimates, USDT).hasSufficientBalance).toBe(true);
        });

        it('asks the paymaster once when every token reads 0 after the calls, and throws its refusal', async () => {
            const USDT = '0x3333333333333333333333333333333333333333' as const;
            stubNetwork({
                after: { [USDC]: 0n, [DAI]: 0n, [USDT]: 0n },
                refuse: [USDC, DAI, USDT],
                quotes: { quotes: [...QUOTES.quotes, { ...QUOTES.quotes[0], token: USDT }] },
            });

            const result = estimateErc20PaymasterCosts(account(), [{ to: USDC }], chain, PAYMASTER_URL, [
                ...tokens,
                { address: USDT, symbol: 'USDT', decimals: 6, balance: 10n ** 12n },
            ]);

            await expect(result).rejects.toMatchObject({ reason: 'fee-not-payable-after-calls', token: USDC });
            expect(tokensAskedOf('pm_getPaymasterStubData')).toEqual([USDC.toLowerCase()]);
        });

        it('does not retry a refusal when there is no other quote', async () => {
            stubNetwork({ after: {}, refuse: [USDC], quotes: { quotes: [QUOTES.quotes[0]] } });

            await expect(estimate()).rejects.toMatchObject({ reason: 'fee-not-payable-after-calls', token: USDC });
            expect(new Set(tokensAskedOf('pm_getPaymasterData'))).toEqual(new Set([USDC.toLowerCase()]));
        });

        it('does not retry an error that is not a fee refusal', async () => {
            const error = await failure(refusal('sender is not deployed'));

            expect(error.reason).toBe('unknown');
            expect(new Set(tokensAskedOf('pm_getPaymasterStubData'))).toEqual(new Set([USDC.toLowerCase()]));
        });

        it('gives no reason for another -32602 refusal', async () => {
            const error = await failure(refusal('sender is not deployed'));

            expect(error.reason).toBe('unknown');
            expect(error.token).toBeUndefined();
        });

        it('gives no reason for another code with the same message', async () => {
            const error = await failure({
                paymasterData: {
                    code: -32000,
                    message: `insufficient fee balance: the paymaster may take 10 of ${USDC}`,
                },
            });

            expect(error.reason).toBe('unknown');
        });
    });
});

describe('calculateTokenEstimatesFromGas after the calls', () => {
    // Every gas field zero but one, at a price of 1, so tokenCostMax is `max` exactly.
    const ceilingOf = (max: bigint): UserOpGasFields => ({
        preVerificationGas: max,
        verificationGasLimit: 0n,
        callGasLimit: 0n,
        paymasterVerificationGasLimit: 0n,
        paymasterPostOpGasLimit: 0n,
        maxFeePerGas: 1n,
    });
    const flatQuote: TokenQuote = { ...quote, postOpGas: 0n };

    function estimateFor(balance: bigint, max: bigint, sim: bigint | undefined) {
        const tokens: TokenInfo[] = [{ address: TOKEN, symbol: 'USDC', decimals: 6, balance }];
        const balancesAfter = sim === undefined ? undefined : new Map([[TOKEN.toLowerCase() as Address, sim]]);
        const [estimate] = calculateTokenEstimatesFromGas(ceilingOf(max), [flatQuote], tokens, { balancesAfter });
        return estimate;
    }

    it('is unchecked after the calls when no balance was read', () => {
        expect(estimateFor(100n, 80n, undefined).feeAfterCalls).toEqual({ status: 'unchecked' });
    });

    it('covers at exactly the approved fee after the calls and falls short one under it', () => {
        expect(estimateFor(100n, 80n, 100n).feeAfterCalls).toEqual({ status: 'covered', balanceAfter: 100n });
        expect(estimateFor(100n, 80n, 99n).feeAfterCalls).toEqual({ status: 'short', balanceAfter: 99n });
    });

    it('is short after the calls on a balance that covers the ceiling but not the margin', () => {
        const estimate = estimateFor(100n, 80n, 80n);
        expect(estimate.tokenCostMax).toBe(80n);
        expect(estimate.feeAfterCalls?.status).toBe('short');
        expect(estimate.hasSufficientBalance).toBe(false);
    });

    // lean/Model/FeeAfterCalls.lean `tokenVectors` (jaw-mono#707): balance, max, sim, approved, and the
    // `hasSufficientBalance` its #guard pins.
    const leanVectors: Array<[bigint, bigint, bigint | undefined, bigint, 'covered' | 'short' | 'unchecked', boolean]> =
        [
            [5n, 4n, 5n, 5n, 'covered', true],
            [5n, 4n, 4n, 5n, 'short', false],
            [5n, 4n, undefined, 5n, 'unchecked', true],
            [4n, 4n, 5n, 5n, 'covered', false],
            [5n, 4n, 6n, 5n, 'covered', true],
            [0n, 0n, 0n, 0n, 'covered', true],
            [4n, 3n, 3n, 4n, 'short', false],
            [25n, 20n, 24n, 25n, 'short', false],
            [100n, 80n, 99n, 100n, 'short', false],
            [100n, 80n, 100n, 100n, 'covered', true],
            [100n, 80n, undefined, 100n, 'unchecked', true],
            [99n, 80n, undefined, 100n, 'unchecked', false],
        ];

    it.each(leanVectors)(
        'agrees with the Lean model after the calls: balance %s, max %s, sim %s',
        (balance, max, sim, approved, status, payable) => {
            const estimate = estimateFor(balance, max, sim);
            expect(estimate.tokenCostApproved).toBe(approved);
            expect(estimate.feeAfterCalls?.status).toBe(status);
            expect(estimate.hasSufficientBalance).toBe(payable);
        }
    );

    it('pays exactly when the balances before and after the calls cover the approved fee (payable_iff)', () => {
        const amount = fc.bigInt({ min: 0n, max: 200n });
        fc.assert(
            fc.property(amount, amount, fc.option(amount, { nil: undefined }), (balance, max, sim) => {
                const estimate = estimateFor(balance, max, sim);
                const approved = withApprovalMargin(max);
                expect(estimate.hasSufficientBalance).toBe(
                    balance >= approved && (sim === undefined || sim >= approved)
                );
                expect(estimate.feeAfterCalls).toEqual(
                    sim === undefined
                        ? { status: 'unchecked' }
                        : { status: sim >= approved ? 'covered' : 'short', balanceAfter: sim }
                );
            })
        );
    });
});
