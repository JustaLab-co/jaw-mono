/**
 * What a paymaster is asked when a v2 account revokes. viem is real here and only the network is
 * faked, because viem decides how often the paymaster is asked, and with which limits.
 */
import type { Address, Hex } from 'viem';
import { entryPoint08Abi, entryPoint08Address, type SmartAccount } from 'viem/account-abstraction';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { accountVectors, permissionVectors } from '../../testing/v2Vectors.js';
import { jawPaymasterUrl } from '../constants.js';
import { Account } from './Account.js';
import { estimateErc20PaymasterCosts } from './erc20Paymaster.js';
import { sendCalls, sendForReceipt } from './smartAccount.js';

vi.mock('../analytics/index.js', () => ({ notifyReceiptReceived: vi.fn(), logAccountIssuance: vi.fn() }));

const { address } = accountVectors.accounts[0];
const REVOKE = { to: address, value: 0n, data: permissionVectors.calls.revoke };
const OTHER = { ...REVOKE, to: permissionVectors.module };
const CHAIN = { id: 84532, rpcUrl: 'https://rpc.test' };
const TOKEN: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const HASH: Hex = `0x${'ab'.repeat(32)}`;
const PAYMASTER = { paymaster: TOKEN, paymasterData: '0x', paymasterPostOpGasLimit: '0x1' };
const RECEIPT = { transactionHash: HASH, blockNumber: '0x7', gasUsed: '0x1', logs: [], status: '0x1' };

const account = {
    address,
    contractLine: 'v2',
    client: {},
    entryPoint: { address: entryPoint08Address, abi: entryPoint08Abi, version: '0.8' },
    getAddress: async () => address,
    encodeCalls: async () => '0x',
    getNonce: async () => 0n,
    getStubSignature: async () => '0x',
    getFactoryArgs: async () => ({}),
    signUserOperation: async () => '0x',
} as unknown as SmartAccount;

/** The call gas limits the paymaster was asked to sign. */
let signed: bigint[];

beforeEach(() => {
    signed = [];
    const answers: Record<string, unknown> = {
        eth_chainId: '0x14a34',
        eth_gasPrice: '0x1',
        eth_maxPriorityFeePerGas: '0x1',
        eth_call: `0x${'0'.repeat(64)}`,
        eth_getBlockByNumber: { number: '0x7', baseFeePerGas: '0x1', transactions: [] },
        eth_estimateUserOperationGas: {
            callGasLimit: '0xc350',
            verificationGasLimit: '0x1',
            preVerificationGas: '0x1',
            paymasterVerificationGasLimit: '0x1',
        },
        eth_sendUserOperation: HASH,
        eth_getUserOperationReceipt: { success: true, userOpHash: HASH, logs: [], receipt: RECEIPT },
        pm_getPaymasterStubData: PAYMASTER,
        jaw_getTokenQuotes: {
            quotes: [{ token: TOKEN, postOpGas: '0x0', exchangeRate: '0xde0b6b3a7640000', paymaster: TOKEN }],
        },
    };
    vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: { body: string }) => {
            const answer = ({ id, method, params }: { id: number; method: string; params: never[] }) => {
                if (method === 'pm_getPaymasterData') {
                    const limit = BigInt((params[0] as { callGasLimit?: Hex }).callGasLimit ?? 0);
                    signed.push(limit);
                    // It runs the calls with the limit it is given.
                    if (limit === 0n) return { jsonrpc: '2.0', id, error: { code: -32000, message: 'out of gas' } };
                    return { jsonrpc: '2.0', id, result: { ...PAYMASTER, paymasterVerificationGasLimit: '0x1' } };
                }
                if (method in answers) return { jsonrpc: '2.0', id, result: answers[method] };
                return { jsonrpc: '2.0', id, error: { code: -32601, message: `no ${method}` } };
            };
            const body = JSON.parse(init.body);
            return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)), {
                headers: { 'Content-Type': 'application/json' },
            });
        })
    );
});
afterEach(() => vi.unstubAllGlobals());

const url = 'https://paymaster.test';
const context = { token: TOKEN };
type ApprovalSizer = { createErc20ApprovalCall(...args: unknown[]): Promise<unknown> };
const PLACES: Array<[string, (calls: Array<typeof REVOKE>) => Promise<unknown>]> = [
    ['sendForReceipt', (calls) => sendForReceipt(account, calls, CHAIN, url, context)],
    ['sendCalls', (calls) => sendCalls(account, calls, CHAIN, url, context)],
    [
        "the approval of the paymaster's fee",
        (calls) => {
            const jaw = new (Account as never as new (...args: unknown[]) => ApprovalSizer)(account, CHAIN, 'key');
            return jaw.createErc20ApprovalCall(jawPaymasterUrl(CHAIN.id, 'key'), context, calls, account);
        },
    ],
    [
        'the ERC-20 fee estimate',
        (calls) => {
            const token = { address: TOKEN, symbol: 'USDC', decimals: 6, balance: 0n };
            return estimateErc20PaymasterCosts(account, calls, CHAIN, url, [token]);
        },
    ],
];

it.each(PLACES)('%s asks the paymaster once, for the limit a revoke is sent with', async (_, run) => {
    await run([REVOKE]);
    expect(signed).toEqual([210_000n]);
});

it.each(PLACES)('%s asks it once for other calls, with the estimate', async (_, run) => {
    await run([OTHER]);
    expect(signed).toEqual([50_000n]);
});
