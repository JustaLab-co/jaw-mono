/**
 * A revoke on a v2 account needs more gas than a bundler may estimate. Every place that sizes or
 * sends an operation has to add the same amount, or the fee shown is not the fee paid.
 */
import type { Address } from 'viem';
import { createBundlerClient, entryPoint08Abi, entryPoint08Address, type SmartAccount } from 'viem/account-abstraction';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountVectors, permissionVectors } from '../../testing/v2Vectors.js';
import { jawPaymasterUrl } from '../constants.js';
import { Account } from './Account.js';
import { estimateErc20PaymasterCosts } from './erc20Paymaster.js';
import { estimateUserOpGas, sendCalls, sendForReceipt } from './smartAccount.js';

vi.mock('../analytics/index.js', () => ({ notifyReceiptReceived: vi.fn(), logAccountIssuance: vi.fn() }));
vi.mock('viem/account-abstraction', async (original) => ({
    ...(await original<typeof import('viem/account-abstraction')>()),
    createBundlerClient: vi.fn(),
}));

const { address } = accountVectors.accounts[0];
const REVOKE = { to: address, value: 0n, data: permissionVectors.calls.revoke };
const OTHER = { ...REVOKE, to: permissionVectors.module };
const CHAIN = { id: 84532, rpcUrl: 'https://rpc.test' };
const ESTIMATED = { callGasLimit: 50_000n, verificationGasLimit: 200_000n, preVerificationGas: 60_000n };
const FEE = { maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 1n };
const TOKEN: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

const accountOf = (line: 'v1' | 'v2') =>
    ({
        address,
        ...(line === 'v2' ? { contractLine: 'v2' } : {}),
        client: {},
        entryPoint: { address: entryPoint08Address, abi: entryPoint08Abi, version: '0.8' },
        getAddress: async () => address,
        encodeCalls: async () => '0x',
        getNonce: async () => 0n,
        getFactoryArgs: async () => ({}),
        signUserOperation: async () => '0x',
    }) as unknown as SmartAccount;

/** As viem does: a limit that is given is kept, and one that is not is estimated. */
const prepareUserOperation = vi.fn(async (params: object) => ({
    sender: address,
    nonce: 0n,
    callData: '0x',
    signature: '0x',
    ...ESTIMATED,
    ...FEE,
    ...params,
}));
const sendUserOperation = vi.fn(async (_: object) => '0xop');

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createBundlerClient).mockReturnValue({
        estimateUserOperationGas: vi.fn(async () => ESTIMATED),
        prepareUserOperation,
        sendUserOperation,
        request: vi.fn(async () => '0xop'),
        waitForUserOperationReceipt: vi.fn(async () => ({ success: true, receipt: { transactionHash: '0x01' } })),
    } as never);
    vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: { body: string }) => {
            const { id, method } = JSON.parse(init.body);
            // The allowance the approval starts from.
            if (method === 'eth_call') {
                return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: `0x${'0'.repeat(64)}` }));
            }
            if (method !== 'jaw_getTokenQuotes') throw new TypeError('fetch failed');
            const quotes = [{ token: TOKEN, postOpGas: '0x0', exchangeRate: '0xde0b6b3a7640000', paymaster: TOKEN }];
            return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { quotes } }));
        })
    );
});
afterEach(() => vi.unstubAllGlobals());

const lastLimit = (fn: { mock: { calls: object[][] } }) =>
    (fn.mock.calls.at(-1)![0] as { callGasLimit?: bigint }).callGasLimit;

type ApprovalSizer = { createErc20ApprovalCall(...args: unknown[]): Promise<unknown> };
type Run = (account: SmartAccount, calls: Array<typeof REVOKE>) => Promise<bigint | undefined>;
const PLACES: Array<[string, Run]> = [
    ['sendForReceipt', async (a, calls) => (await sendForReceipt(a, calls, CHAIN), lastLimit(sendUserOperation))],
    ['sendCalls', async (a, calls) => (await sendCalls(a, calls, CHAIN), lastLimit(prepareUserOperation))],
    [
        "the approval of the paymaster's fee",
        async (a, calls) => {
            const account = new (Account as never as new (...args: unknown[]) => ApprovalSizer)(a, CHAIN, 'key');
            const url = jawPaymasterUrl(CHAIN.id, 'key');
            await account.createErc20ApprovalCall(url, { token: TOKEN }, calls, a);
            return lastLimit(prepareUserOperation);
        },
    ],
];

describe('gas of a revoke', () => {
    it.each(PLACES)('%s sends it with 160,000 over the estimate', async (_, run) => {
        expect(await run(accountOf('v2'), [REVOKE])).toBe(ESTIMATED.callGasLimit + 160_000n);
    });

    it.each(PLACES)('%s leaves other calls, and v1 accounts, to the bundler', async (_, run) => {
        expect(await run(accountOf('v2'), [OTHER])).toBeUndefined();
        expect(await run(accountOf('v1'), [REVOKE])).toBeUndefined();
    });

    it('estimateUserOpGas counts it', async () => {
        const estimate = (line: 'v1' | 'v2', call = REVOKE) => estimateUserOpGas(accountOf(line), [call], CHAIN);
        const plain = await estimate('v1');
        expect(await estimate('v2')).toBe(plain + 160_000n);
        expect(await estimate('v2', OTHER)).toBe(plain);
    });

    it('the ERC-20 fee ceiling counts it', async () => {
        const token = { address: TOKEN, symbol: 'USDC', decimals: 6, balance: 0n };
        const ceiling = async (line: 'v1' | 'v2') => {
            const url = 'https://paymaster.test';
            const [estimate] = await estimateErc20PaymasterCosts(accountOf(line), [REVOKE], CHAIN, url, [token]);
            return estimate.tokenCostMax;
        };
        // The quote is one unit of the token per wei.
        expect((await ceiling('v2')) - (await ceiling('v1'))).toBe(160_000n * FEE.maxFeePerGas);
    });
});
