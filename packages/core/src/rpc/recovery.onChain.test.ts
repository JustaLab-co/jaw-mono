/**
 * A recovery request as the manager on each network holds it. Only the
 * transport is faked: it answers `eth_call` as the manager would, through the
 * manager's ABI, alone or folded into a Multicall3 `aggregate3`, so the read
 * and its decoding are the real ones.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    custom,
    decodeFunctionData,
    encodeFunctionResult,
    getAddress,
    multicall3Abi,
    toFunctionSelector,
    zeroAddress,
    type Address,
    type Hex,
} from 'viem';

import { jawHttp } from '../utils/jawHttp.js';
import { restCall } from '../api/index.js';
import { RECOVERY_MANAGER_ADDRESS } from '../constants.js';
import {
    MAX_CEREMONY_LIST_PAGES,
    RecoveryListIncompleteError,
    readRecoveryRequest,
    readRecoveryRequestNetworks,
    readRecoveryRequests,
    type Ceremony,
    type CeremonyChainStatus,
    type CeremonyListEntry,
    type RecoveryChainConfig,
} from './recovery.js';
import { RECOVERY_MANAGER_ABI } from './recoveryAbi.js';

vi.mock('../utils/jawHttp.js', () => ({ jawHttp: vi.fn() }));
vi.mock('../api/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../api/index.js')>()),
    restCall: vi.fn(),
}));

const AGGREGATE3 = toFunctionSelector('aggregate3((address,bool,bytes)[])');

const ACCOUNT = '0x1111111111111111111111111111111111111111' as const;
const REQUEST_ID = `0x${'cd'.repeat(32)}` as const;
/** 2026-11-02T00:00:00Z */
const EXECUTE_AT = 1_793_577_600n;

/** What each network's manager holds for the request; a network not listed holds none. */
let held: Map<number, { account: Address; executeAt: bigint; subject: Hex } | 'fails' | 'no data'>;
/** Requests a network's manager holds by id, on top of `held`, which answers for every id. */
let heldById: Map<string, { account: Address; executeAt: bigint; subject: Hex }>;
let calls: Array<{ url: string | undefined; to: Address; functionName: string; args: readonly unknown[] }>;
/** Every eth_call that reached a network: one per call, a folded batch counting once. */
let sent: Array<{ chainId: number; batched: boolean }>;

/** The manager's answer to one call on a network. */
function managerAnswer(url: string | undefined, chainId: number, to: Address, data: Hex): Hex {
    const { functionName, args } = decodeFunctionData({ abi: RECOVERY_MANAGER_ABI, data });
    calls.push({ url, to, functionName, args: args ?? [] });

    const answer = held.get(chainId);
    if (answer === 'fails') throw new Error('rpc down');
    if (answer === 'no data') return '0x';
    const byId = heldById.get(`${chainId}:${String((args ?? [])[0]).toLowerCase()}`);
    return encodeFunctionResult({
        abi: RECOVERY_MANAGER_ABI,
        functionName: 'recoveryRequest',
        result: byId ?? answer ?? { account: zeroAddress, executeAt: 0n, subject: '0x' },
    });
}

beforeEach(() => {
    held = new Map();
    heldById = new Map();
    calls = [];
    sent = [];
    vi.mocked(restCall).mockReset();
    const fake = (url?: string) => {
        const chainId = Number(new URL(url ?? 'https://invalid').searchParams.get('chainId'));
        return custom({
            request: async ({ method, params }: { method: string; params: unknown }) => {
                if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
                const [{ to, data }] = params as [{ to: Address; data: Hex }];
                if (!data.startsWith(AGGREGATE3)) {
                    sent.push({ chainId, batched: false });
                    return managerAnswer(url, chainId, to, data);
                }
                sent.push({ chainId, batched: true });
                if (held.get(chainId) === 'fails') throw new Error('rpc down');
                const { args } = decodeFunctionData({ abi: multicall3Abi, data });
                const folded = args?.[0] as ReadonlyArray<{ target: Address; callData: Hex }>;
                const results = folded.map((call) => {
                    try {
                        return { success: true, returnData: managerAnswer(url, chainId, call.target, call.callData) };
                    } catch {
                        return { success: false, returnData: '0x' as Hex };
                    }
                });
                return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: results });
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

describe('readRecoveryRequests', () => {
    const NOW = Date.now();
    const VALID = new Date(NOW + 7 * 86_400_000).toISOString();
    const EXPIRED = new Date(NOW - 86_400_000).toISOString();
    const HASH = `0x${'77'.repeat(32)}` as Hex;
    const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;

    const network = (chainId: number, status: CeremonyChainStatus, requestTxHash: Hex | null = null) => ({
        chainId,
        status,
        executeAt: null,
        requestTxHash,
        executeTxHash: null,
        reason: null,
    });
    const entry = (n: number, expiry: string, chains: CeremonyListEntry['chains']): CeremonyListEntry => ({
        requestId: id(n),
        account: ACCOUNT,
        subject: `0x${'44'.repeat(64)}`,
        expiry,
        createdAt: '2026-11-01T00:00:00.000Z',
        chains,
    });
    const config = (chainId: number): RecoveryChainConfig => ({
        chainId,
        status: 'OK',
        deployed: true,
        enrolled: true,
        threshold: 1,
        recoveries: [],
    });
    const CONFIG = [config(10), config(8453), config(42_161)];

    /** A backend whose list holds `pages`, one after the other. */
    function lists(...pages: CeremonyListEntry[][]) {
        vi.mocked(restCall).mockImplementation((async (_route: string, _method: string, query: { before?: string }) => {
            const page = query.before === undefined ? 0 : Number(query.before);
            return { ceremonies: pages[page], nextCursor: page + 1 < pages.length ? String(page + 1) : null };
        }) as never);
    }

    const holds = (chainId: number, n: number) =>
        heldById.set(`${chainId}:${id(n)}`, {
            account: ACCOUNT,
            executeAt: EXECUTE_AT,
            subject: `0x${'44'.repeat(64)}`,
        });

    it('lists, as open, a request the backend calls failed while a manager holds it', async () => {
        lists([entry(1, EXPIRED, [network(10, 'FAILED', HASH)])]);
        holds(10, 1);

        const { pending, closedWithValidApprovals } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(pending[0].onChain).toContainEqual({
            chainId: 10,
            pending: true,
            executeAt: '2026-11-02T00:00:00.000Z',
        });
        expect(closedWithValidApprovals).toEqual([]);
    });

    it('lists, as open, a request the backend calls cancelled while the manager on another network of the config holds it', async () => {
        lists([entry(1, VALID, [network(10, 'CANCELLED', HASH)])]);
        holds(42_161, 1);

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
    });

    it('lists a cancelled request whose approvals have not expired as closed with valid approvals, threshold reached', async () => {
        lists([entry(1, VALID, [network(10, 'CANCELLED', HASH), network(8453, 'NOT_INCLUDED')])]);

        const { pending, closedWithValidApprovals } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending).toEqual([]);
        expect(closedWithValidApprovals).toEqual([
            {
                ...entry(1, VALID, [network(10, 'CANCELLED', HASH), network(8453, 'NOT_INCLUDED')]),
                onChain: [
                    { chainId: 10, pending: false, executeAt: null },
                    { chainId: 8453, pending: false, executeAt: null },
                    { chainId: 42_161, pending: false, executeAt: null },
                ],
                thresholdReached: true,
            },
        ]);
    });

    it('leaves out a closed request whose approvals expired and that no manager holds', async () => {
        lists([entry(1, EXPIRED, [network(10, 'CANCELLED', HASH)]), entry(2, EXPIRED, [network(10, 'EXPIRED')])]);

        expect(await readRecoveryRequests(ACCOUNT, CONFIG)).toEqual({ pending: [], closedWithValidApprovals: [] });
    });

    it('keeps listing, as open, a request the backend lists as pending, whatever its expiry', async () => {
        lists([entry(1, EXPIRED, [network(10, 'REQUESTED', HASH)])]);

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
    });

    it('lists, as open, a request that landed where it may still be held when that network cannot be read', async () => {
        lists([entry(1, EXPIRED, [network(10, 'FAILED', HASH)])]);
        held.set(10, 'fails');

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(pending[0].onChain?.[0]).toEqual({ chainId: 10, pending: null, executeAt: null });
    });

    it('reads every request on its own networks and every network of the config, in one call per network', async () => {
        lists([
            entry(1, VALID, [network(10, 'COLLECTING')]),
            entry(2, VALID, [network(8453, 'CANCELLED', HASH)]),
            entry(3, VALID, [network(10, 'SKIPPED', HASH)]),
        ]);

        await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(sent.map(({ chainId }) => chainId).sort()).toEqual([10, 42_161, 8453]);
        expect(sent.every(({ batched }) => batched)).toBe(true);
        expect(calls).toHaveLength(9);
    });

    it('reads the list with no filter, every page of it', async () => {
        lists([entry(1, VALID, [network(10, 'COLLECTING')])], [entry(2, VALID, [network(10, 'COLLECTING')])]);

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG, 'api-key');

        expect(pending.map((request) => request.requestId)).toEqual([id(1), id(2)]);
        expect(vi.mocked(restCall).mock.calls.map((call) => call[2])).toEqual([
            { account: ACCOUNT },
            { account: ACCOUNT, before: '1' },
        ]);
    });

    it(`rejects with RecoveryListIncompleteError past ${MAX_CEREMONY_LIST_PAGES} pages, rather than answer with part`, async () => {
        vi.mocked(restCall).mockResolvedValue({ ceremonies: [], nextCursor: 'again' } as never);

        await expect(readRecoveryRequests(ACCOUNT, CONFIG)).rejects.toBeInstanceOf(RecoveryListIncompleteError);
    });
});
