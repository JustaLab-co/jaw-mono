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
    MAX_RECENT_REQUEST_PAGES,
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

        expect(await readRecoveryRequests(ACCOUNT, CONFIG)).toEqual({
            pending: [],
            closedWithValidApprovals: [],
            recentIncomplete: false,
        });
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

    /**
     * A backend that holds `all`, newest first, and serves it as the real one does: 50 a page
     * unfiltered; through the `pending` filter, the pending ones among the next 500 it reads, with
     * a cursor while any are left. A page in `failing` (by the cursor it answers) fails.
     */
    function backendHolding(all: CeremonyListEntry[], failing: { pending?: boolean; recent?: boolean } = {}) {
        const PENDING: CeremonyChainStatus[] = [
            'COLLECTING',
            'QUEUE_BLOCKED',
            'PENDING',
            'REQUESTED',
            'DISABLED',
            'CANCEL_NOT_DELIVERED',
        ];
        vi.mocked(restCall).mockImplementation((async (
            _route: string,
            _method: string,
            query: { before?: string; pending?: string }
        ) => {
            const from = query.before === undefined ? 0 : Number(query.before);
            if (query.pending === 'true') {
                if (failing.pending) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
                const scanned = all.slice(from, from + 500);
                const next = from + scanned.length;
                return {
                    ceremonies: scanned.filter((entry) => entry.chains.some((chain) => PENDING.includes(chain.status))),
                    nextCursor: next < all.length ? String(next) : null,
                };
            }
            if (failing.recent) throw Object.assign(new Error('Service Unavailable'), { status: 503 });
            const next = from + 50;
            return { ceremonies: all.slice(from, next), nextCursor: next < all.length ? String(next) : null };
        }) as never);
    }

    /** The cursors each read asked for, in order: the open requests' and the recent ones'. */
    function listReads() {
        const queries = vi.mocked(restCall).mock.calls.map((call) => call[2] as { before?: string; pending?: string });
        return {
            pending: queries.filter((query) => query.pending === 'true').map((query) => query.before),
            recent: queries.filter((query) => query.pending === undefined).map((query) => query.before),
        };
    }

    /** A request opened `days` ago, its approvals valid for 30 days from then. */
    const opened = (n: number, days: number, chains: CeremonyListEntry['chains']): CeremonyListEntry => ({
        ...entry(n, new Date(NOW - days * 86_400_000 + 30 * 86_400_000).toISOString(), chains),
        createdAt: new Date(NOW - days * 86_400_000).toISOString(),
    });

    it('reads the open requests through the backend’s pending filter, following every cursor', async () => {
        lists([entry(1, VALID, [network(10, 'COLLECTING')])], [entry(2, VALID, [network(10, 'COLLECTING')])]);

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG, 'api-key');

        expect(pending.map((request) => request.requestId).sort()).toEqual([id(1), id(2)]);
        expect(
            vi
                .mocked(restCall)
                .mock.calls.map((call) => call[2])
                .filter((query) => (query as { pending?: string }).pending === 'true')
        ).toEqual([
            { account: ACCOUNT, pending: 'true' },
            { account: ACCOUNT, pending: 'true', before: '1' },
        ]);
    });

    it('lists the one open request among 1,200 older ones, with the recent requests read in full', async () => {
        const old = Array.from({ length: 1_200 }, (_, i) => opened(100 + i, 40 + i, [network(10, 'EXPIRED')]));
        backendHolding([...old.slice(0, 700), opened(1, 45, [network(10, 'REQUESTED', HASH)]), ...old.slice(700)]);

        const { pending, closedWithValidApprovals, recentIncomplete } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(closedWithValidApprovals).toEqual([]);
        expect(recentIncomplete).toBe(false);
        // The open requests take three pages of the filter; the recent ones end at the first,
        // older than the approvals' lifetime.
        expect(listReads()).toEqual({ pending: [undefined, '500', '1000'], recent: [undefined] });
    });

    it('stops reading the recent requests at the first page that holds one opened longer ago than the approvals last', async () => {
        const recent = Array.from({ length: 60 }, (_, i) => opened(1 + i, 1, [network(10, 'CANCELLED', HASH)]));
        const old = Array.from({ length: 100 }, (_, i) => opened(200 + i, 31, [network(10, 'CANCELLED', HASH)]));
        backendHolding([...recent, ...old]);

        const { closedWithValidApprovals, recentIncomplete } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(closedWithValidApprovals.map((request) => request.requestId)).toEqual(recent.map((r) => r.requestId));
        expect(recentIncomplete).toBe(false);
        expect(listReads().recent).toEqual([undefined, '50']);
    });

    it(`says the recent requests could not be read in full, and still lists every open request, when they are still paging after ${MAX_RECENT_REQUEST_PAGES} pages`, async () => {
        const recent = Array.from({ length: 50 * MAX_RECENT_REQUEST_PAGES + 10 }, (_, i) =>
            opened(10 + i, 1, [network(10, 'CANCELLED', HASH)])
        );
        backendHolding([...recent, opened(1, 2, [network(10, 'COLLECTING')])]);

        const { pending, recentIncomplete } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(recentIncomplete).toBe(true);
        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(listReads().recent).toHaveLength(MAX_RECENT_REQUEST_PAGES);
    });

    it('says the recent requests could not be read in full, and still lists every open request, when they cannot be read', async () => {
        backendHolding([opened(1, 2, [network(10, 'COLLECTING')])], { recent: true });

        const { pending, recentIncomplete } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(recentIncomplete).toBe(true);
        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
    });

    it('fails, rather than say nothing is open, when the open requests cannot be read', async () => {
        backendHolding([opened(1, 2, [network(10, 'COLLECTING')])], { pending: true });

        await expect(readRecoveryRequests(ACCOUNT, CONFIG)).rejects.toMatchObject({
            name: 'RecoveryBackendError',
        });
    });

    it('lists, as open, a request with valid approvals that landed on a network that could not be read, naming that network', async () => {
        lists([entry(1, VALID, [network(10, 'FAILED', HASH)])]);
        held.set(10, 'fails');

        const { pending, closedWithValidApprovals } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(pending[0].uncheckedChainIds).toEqual([10]);
        expect(closedWithValidApprovals).toEqual([]);
    });

    it('lists, as open, a cancelled request with valid approvals when a network where it was never opened could not be read', async () => {
        lists([entry(1, VALID, [network(10, 'CANCELLED', HASH)])]);
        held.set(42_161, 'fails');

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(pending[0].uncheckedChainIds).toEqual([42_161]);
    });

    it('keeps a request closed when only a network where it can no longer be held could not be read', async () => {
        lists([entry(1, EXPIRED, [network(10, 'CANCELLED', HASH), network(8453, 'EXPIRED')])]);
        held.set(8453, 'fails');

        expect(await readRecoveryRequests(ACCOUNT, CONFIG)).toEqual({
            pending: [],
            closedWithValidApprovals: [],
            recentIncomplete: false,
        });
    });

    it('keeps a request whose expiry cannot be read as one whose approvals may be valid, never as expired', async () => {
        lists([entry(1, 'not a date', [network(10, 'CANCELLED', HASH)])]);

        const { pending, closedWithValidApprovals } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending).toEqual([]);
        expect(closedWithValidApprovals.map((request) => request.requestId)).toEqual([id(1)]);
    });

    it('lists, as open, a request whose expiry cannot be read when a network where it may be held could not be read', async () => {
        lists([entry(1, 'not a date', [network(10, 'CANCELLED', HASH)])]);
        held.set(8453, 'fails');

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(pending[0].uncheckedChainIds).toEqual([8453]);
    });

    it('checks the expiries against the time it is given', async () => {
        lists([entry(1, VALID, [network(10, 'CANCELLED', HASH)])]);

        const later = Date.parse(VALID) + 1;
        expect((await readRecoveryRequests(ACCOUNT, CONFIG, undefined, later)).closedWithValidApprovals).toEqual([]);
        expect((await readRecoveryRequests(ACCOUNT, CONFIG, undefined, NOW)).closedWithValidApprovals).toHaveLength(1);
    });

    it(`rejects with RecoveryListIncompleteError past ${MAX_CEREMONY_LIST_PAGES} pages, rather than answer with part`, async () => {
        vi.mocked(restCall).mockResolvedValue({ ceremonies: [], nextCursor: 'again' } as never);

        await expect(readRecoveryRequests(ACCOUNT, CONFIG)).rejects.toBeInstanceOf(RecoveryListIncompleteError);
    });
});
