/**
 * Four places build the call that spends through a permission. If one of them builds another call,
 * the fee is estimated for one call and a different one is sent. Each runs here for the same
 * permission and calls, against the bytes `cast calldata` gives (vectors/README.md).
 */
import { readFileSync } from 'node:fs';
import type { Address, Hex } from 'viem';
import { createBundlerClient, entryPoint08Abi, entryPoint08Address, type SmartAccount } from 'viem/account-abstraction';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contractId } from '../../testing/permissionId.js';
import { permissionVectors, toGrant } from '../../testing/v2Vectors.js';
import { restCall } from '../api/index.js';
import { PERMISSIONS_MANAGER_ADDRESS } from '../constants.js';
import { Account } from './Account.js';
import { estimateErc20PaymasterCosts } from './erc20Paymaster.js';
import { buildPermissionCall } from './permissionCall.js';
import { createSmartAccount, estimateUserOpGasWithPermission, sendCallsWithPermission } from './smartAccount.js';

vi.mock('../api/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../api/index.js')>()),
    restCall: vi.fn(),
}));
vi.mock('./smartAccount.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./smartAccount.js')>()),
    createSmartAccount: vi.fn(),
}));
vi.mock('viem/account-abstraction', async (importOriginal) => ({
    ...(await importOriginal<typeof import('viem/account-abstraction')>()),
    createBundlerClient: vi.fn(),
}));

type Vector = {
    encoder: string;
    input: {
        permission: {
            account: Address;
            spender: Address;
            start: number;
            end: number;
            salt: Hex;
            calls: [];
            spends: [];
        };
        calls: Array<{ target: Address; value: string; data: Hex }>;
    };
    expected: Hex;
};
const vectors: Vector[] = JSON.parse(
    readFileSync(new URL('../../vectors/permission-calls.json', import.meta.url), 'utf8')
);
const vector = vectors.find(({ encoder }) => encoder === 'encodeExecuteBatchWithPermission')!;
const calls = vector.input.calls.map(({ target, value, data }) => ({ to: target, value: BigInt(value), data }));
const expected = { to: PERMISSIONS_MANAGER_ADDRESS, value: 0n, data: vector.expected };

const CHAIN_ID = 84532;
const CHAIN = { id: CHAIN_ID, rpcUrl: 'https://rpc.test' };
const record = { ...vector.input.permission, permissionId: '0x' as Hex, chainId: '0x14a34' };
const PERMISSION_ID = contractId(record);

/** Every call list handed to the account or the bundler, in order. */
let built: unknown[];
const spender = {
    address: record.spender,
    entryPoint: { address: entryPoint08Address, abi: entryPoint08Abi, version: '0.8' },
    getAddress: async () => record.spender,
    encodeCalls: async (list: unknown) => (built.push(list), '0x'),
    signUserOperation: async () => '0x',
} as unknown as SmartAccount;

const sent = async ({ calls: list }: { calls: unknown }) => {
    built.push(list);
    throw new Error('the calls are all this test needs');
};

beforeEach(() => {
    built = [];
    vi.mocked(restCall).mockResolvedValue({ ...record, permissionId: PERMISSION_ID } as never);
    vi.mocked(createSmartAccount).mockResolvedValue(spender);
    vi.mocked(createBundlerClient).mockReturnValue({
        prepareUserOperation: sent,
        estimateUserOperationGas: sent,
    } as never);
    // Only the ERC-20 estimate reaches the network before it builds the call: for its quotes.
    vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: { body: string }) => {
            const { id } = JSON.parse(init.body);
            const quotes = [{ token: TOKEN, postOpGas: '0x1', exchangeRate: '0x1', paymaster: TOKEN }];
            return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { quotes } }));
        })
    );
});
afterEach(() => vi.unstubAllGlobals());

const TOKEN: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

describe('the call that spends through a permission', () => {
    it.each<[string, () => Promise<unknown>]>([
        ['sendCallsWithPermission', () => sendCallsWithPermission(spender, calls, CHAIN, PERMISSION_ID, 'key')],
        [
            'estimateUserOpGasWithPermission',
            () => estimateUserOpGasWithPermission(spender, calls, CHAIN, PERMISSION_ID, 'key'),
        ],
        [
            'Account.sendCalls',
            async () => {
                const owner = privateKeyToAccount(`0x${'11'.repeat(32)}`);
                const account = await Account.fromLocalAccount({ chainId: CHAIN_ID, apiKey: 'key' }, owner);
                return account.sendCalls(calls, { permissionId: PERMISSION_ID });
            },
        ],
        [
            'estimateErc20PaymasterCosts',
            () =>
                estimateErc20PaymasterCosts(
                    spender,
                    calls,
                    CHAIN,
                    'https://paymaster.test',
                    [{ address: TOKEN, symbol: 'USDC', decimals: 6, balance: 0n }],
                    { permissionId: PERMISSION_ID, apiKey: 'key' }
                ),
        ],
    ])('%s builds the bytes the contract reads', async (_, run) => {
        await expect(run()).rejects.toThrow();
        // The ERC-20 estimate puts the approval of the fee in front.
        expect((built[0] as unknown[]).at(-1)).toEqual(expected);
    });
});

describe('buildPermissionCall', () => {
    it('picks the contract by the permission', () => {
        const { module, permissionIds, grants, calls: v2 } = permissionVectors;
        const { account, calls: given, expected: data } = v2.executeAs;
        const permission = { account, module, grantId: permissionIds[0].grantId, grant: toGrant(grants[0].grant) };
        const batch = given.map((call) => ({ ...call, value: BigInt(call.value) }));
        expect(buildPermissionCall(permission, batch)).toEqual({ to: module, value: 0n, data });
    });
});
