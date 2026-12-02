/**
 * A recovery request as the manager on each network holds it. Only the
 * transport is faked: it answers `eth_call` as the manager would, through the
 * manager's ABI, so the read and its decoding are the real ones.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    custom,
    decodeFunctionData,
    encodeFunctionResult,
    getAddress,
    zeroAddress,
    type Address,
    type Hex,
} from 'viem';

import { jawHttp } from '../utils/jawHttp.js';
import { RECOVERY_MANAGER_ADDRESS } from '../constants.js';
import { readRecoveryRequest, readRecoveryRequestNetworks, type Ceremony } from './recovery.js';
import { RECOVERY_MANAGER_ABI } from './recoveryAbi.js';

vi.mock('../utils/jawHttp.js', () => ({ jawHttp: vi.fn() }));

const ACCOUNT = '0x1111111111111111111111111111111111111111' as const;
const REQUEST_ID = `0x${'cd'.repeat(32)}` as const;
/** 2026-11-02T00:00:00Z */
const EXECUTE_AT = 1_793_577_600n;

/** What each network's manager holds for the request; a network not listed holds none. */
let held: Map<number, { account: Address; executeAt: bigint; subject: Hex } | 'fails' | 'no data'>;
let calls: Array<{ url: string | undefined; to: Address; functionName: string; args: readonly unknown[] }>;

beforeEach(() => {
    held = new Map();
    calls = [];
    const fake = (url?: string) => {
        const chainId = Number(new URL(url ?? 'https://invalid').searchParams.get('chainId'));
        return custom({
            request: async ({ method, params }: { method: string; params: unknown }) => {
                if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
                const [{ to, data }] = params as [{ to: Address; data: Hex }];
                const { functionName, args } = decodeFunctionData({ abi: RECOVERY_MANAGER_ABI, data });
                calls.push({ url, to, functionName, args: args ?? [] });

                const answer = held.get(chainId);
                if (answer === 'fails') throw new Error('rpc down');
                if (answer === 'no data') return '0x';
                return encodeFunctionResult({
                    abi: RECOVERY_MANAGER_ABI,
                    functionName: 'recoveryRequest',
                    result: answer ?? { account: zeroAddress, executeAt: 0n, subject: '0x' },
                });
            },
        });
    };
    vi.mocked(jawHttp).mockImplementation(fake as unknown as typeof jawHttp);
});

describe('readRecoveryRequest', () => {
    it("reads recoveryRequest(requestId) from the manager on the named network, through JAW's RPC", async () => {
        await readRecoveryRequest(REQUEST_ID, 10, 'api-key');

        expect(calls).toEqual([
            {
                url: expect.stringMatching(/\?chainId=10&api-key=api-key$/),
                to: getAddress(RECOVERY_MANAGER_ADDRESS),
                functionName: 'recoveryRequest',
                args: [REQUEST_ID],
            },
        ]);
    });

    it('says the request is pending, and when it becomes executable, when the manager holds it', async () => {
        held.set(10, { account: ACCOUNT, executeAt: EXECUTE_AT, subject: `0x${'44'.repeat(64)}` });

        expect(await readRecoveryRequest(REQUEST_ID, 10)).toEqual({
            chainId: 10,
            pending: true,
            executeAt: '2026-11-02T00:00:00.000Z',
        });
    });

    it('says the request is not pending when the manager holds none by this id', async () => {
        expect(await readRecoveryRequest(REQUEST_ID, 10)).toEqual({ chainId: 10, pending: false, executeAt: null });
    });

    it.each([
        ['the network does not answer', 'fails' as const],
        ['the answer does not decode', 'no data' as const],
    ])('says nothing is known, never that it is not pending, when %s', async (_, answer) => {
        held.set(10, answer);

        expect(await readRecoveryRequest(REQUEST_ID, 10)).toEqual({ chainId: 10, pending: null, executeAt: null });
    });
});

describe('readRecoveryRequestNetworks', () => {
    const chain = (chainId: number, status: Ceremony['chains'][number]['status']) => ({
        chainId,
        status,
        executeAt: null,
        requestTxHash: null,
        executeTxHash: null,
        reason: null,
    });

    it('reads every network of the ceremony, whatever the backend says there, in the order it lists them', async () => {
        held.set(8453, { account: ACCOUNT, executeAt: EXECUTE_AT, subject: `0x${'44'.repeat(64)}` });
        held.set(42_161, 'fails');

        const read = await readRecoveryRequestNetworks({
            requestId: REQUEST_ID,
            chains: [chain(10, 'EXECUTED'), chain(8453, 'FAILED'), chain(42_161, 'NOT_INCLUDED')],
        });

        expect(read).toEqual([
            { chainId: 10, pending: false, executeAt: null },
            { chainId: 8453, pending: true, executeAt: '2026-11-02T00:00:00.000Z' },
            { chainId: 42_161, pending: null, executeAt: null },
        ]);
        // A network that does not answer is asked again by the transport's own retries.
        expect(new Set(calls.map(({ url }) => new URL(url ?? 'https://invalid').searchParams.get('chainId')))).toEqual(
            new Set(['10', '8453', '42161'])
        );
    });
});
