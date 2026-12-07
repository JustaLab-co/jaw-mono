/**
 * A recovery request as the manager on each network holds it. Only the
 * transport is faked: it answers `eth_call` as the manager and the account
 * would, through their ABIs, alone or folded into a Multicall3 `aggregate3`,
 * and the block number and a transaction's receipt as a node would, so the
 * reads and their decoding are the real ones.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
    custom,
    decodeFunctionData,
    encodeFunctionResult,
    getAddress,
    multicall3Abi,
    numberToHex,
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
    readRecoveryRequest,
    readRecoveryRequestNetworks,
    readRecoveryRequests,
    type Ceremony,
    type CeremonyChainStatus,
    type CeremonyListEntry,
    type RecoveryChainConfig,
} from './recovery.js';
import { RECOVERY_MANAGER_ABI } from './recoveryAbi.js';
import { abi as justanAccountAbi } from '../account/toJustanAccount.js';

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
/**
 * The block each network's node is at: `HEAD` unless a test says so; `fails` for a node that does
 * not answer. Multicall3 is deployed on every network read here long before it.
 */
let head: Map<number, bigint | 'fails'>;
/**
 * The block a transaction is in, as each node knows it, by `${chainId}:${hash}`; null for one the
 * node does not know yet. Ten blocks before `HEAD` for any other: a node in step with the network.
 */
let landedIn: Map<string, bigint | null>;
/** Whether a key is an owner of the account, by `${chainId}:${ownerBytes}` in lowercase; not an owner when unset. */
let owners: Map<string, boolean | 'fails'>;
/** The block a node is at unless a test says otherwise. */
const HEAD = 40_000_000n;
/** Every read of whether a key is an owner, and the block it was read at. */
let ownerCalls: Array<{ chainId: number; ownerBytes: Hex; block: string }>;
/** Every receipt read. */
let receiptCalls: Array<{ chainId: number; hash: Hex }>;
/** Networks whose node answers a read pinned to a block with "header not found", as a node behind it does. */
let behind: Set<number>;

/** The account's answer to `isOwnerBytes` on a network, at `block`. */
function accountAnswer(chainId: number, data: Hex, block: string): Hex {
    const { functionName, args } = decodeFunctionData({ abi: justanAccountAbi, data });
    if (functionName !== 'isOwnerBytes') throw new Error(`unexpected account call ${functionName}`);
    const ownerBytes = (args as readonly [Hex])[0];
    ownerCalls.push({ chainId, ownerBytes, block });
    const owner = owners.get(`${chainId}:${ownerBytes.toLowerCase()}`) ?? false;
    if (owner === 'fails') throw new Error('rpc down');
    return encodeFunctionResult({ abi: justanAccountAbi, functionName: 'isOwnerBytes', result: owner });
}

/** One call on a network: the account's or the manager's. */
function callAnswer(url: string | undefined, chainId: number, to: Address, data: Hex, block: string): Hex {
    return getAddress(to) === getAddress(ACCOUNT)
        ? accountAnswer(chainId, data, block)
        : managerAnswer(url, chainId, to, data);
}

/** A receipt for a transaction in `block`, with what viem's formatter reads. */
const receiptOf = (hash: Hex, block: bigint) => ({
    transactionHash: hash,
    transactionIndex: '0x0',
    blockHash: `0x${'22'.repeat(32)}`,
    blockNumber: numberToHex(block),
    from: '0x3333333333333333333333333333333333333333',
    to: RECOVERY_MANAGER_ADDRESS,
    cumulativeGasUsed: '0x1',
    gasUsed: '0x1',
    effectiveGasPrice: '0x1',
    contractAddress: null,
    logs: [],
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x1',
    type: '0x2',
});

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
    head = new Map();
    landedIn = new Map();
    owners = new Map();
    ownerCalls = [];
    receiptCalls = [];
    behind = new Set();
    vi.mocked(restCall).mockReset();
    const fake = (url?: string) => {
        const chainId = Number(new URL(url ?? 'https://invalid').searchParams.get('chainId'));
        return custom({
            request: async ({ method, params }: { method: string; params: unknown }) => {
                if (method === 'eth_blockNumber') {
                    const at = head.get(chainId) ?? HEAD;
                    if (at === 'fails') throw Object.assign(new Error('header not found'), { code: -32000 });
                    return numberToHex(at);
                }
                if (method === 'eth_getTransactionReceipt') {
                    const [hash] = params as [Hex];
                    receiptCalls.push({ chainId, hash });
                    const key = `${chainId}:${hash.toLowerCase()}`;
                    const block = landedIn.has(key) ? landedIn.get(key) : HEAD - 10n;
                    return block === null || block === undefined ? null : receiptOf(hash, block);
                }
                if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
                const [{ to, data }, block = 'latest'] = params as [{ to: Address; data: Hex }, string | undefined];
                if (block !== 'latest' && behind.has(chainId)) {
                    throw Object.assign(new Error('header not found'), { code: -32000 });
                }
                if (!data.startsWith(AGGREGATE3)) {
                    sent.push({ chainId, batched: false });
                    return callAnswer(url, chainId, to, data, block);
                }
                sent.push({ chainId, batched: true });
                if (held.get(chainId) === 'fails') throw new Error('rpc down');
                const { args } = decodeFunctionData({ abi: multicall3Abi, data });
                const folded = args?.[0] as ReadonlyArray<{ target: Address; callData: Hex }>;
                const results = folded.map((call) => {
                    try {
                        return {
                            success: true,
                            returnData: callAnswer(url, chainId, call.target, call.callData, block),
                        };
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
            account: ACCOUNT,
            subject: `0x${'44'.repeat(64)}`,
            chains: [chain(10, 'EXECUTED'), chain(8453, 'FAILED'), chain(42_161, 'NOT_INCLUDED')],
        });

        expect(read).toEqual([
            { chainId: 10, pending: false, executeAt: null },
            { chainId: 8453, pending: true, executeAt: '2026-11-02T00:00:00.000Z' },
            { chainId: 42_161, pending: null, executeAt: null },
        ]);
        // Every network of the ceremony is asked, the one that does not answer included.
        expect(new Set(sent.map(({ chainId }) => chainId))).toEqual(new Set([10, 8453, 42_161]));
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
    /**
     * A request with this expiry, opened 30 days before it as the backend opens one; opened a day
     * ago when the expiry is not a date.
     */
    const entry = (n: number, expiry: string, chains: CeremonyListEntry['chains']): CeremonyListEntry => {
        const expires = Date.parse(expiry);
        return {
            requestId: id(n),
            account: ACCOUNT,
            subject: `0x${'44'.repeat(64)}`,
            expiry,
            createdAt: new Date(Number.isFinite(expires) ? expires - 30 * 86_400_000 : NOW - 86_400_000).toISOString(),
            chains,
        };
    };
    const config = (chainId: number): RecoveryChainConfig => ({
        chainId,
        status: 'OK',
        deployed: true,
        enrolled: true,
        threshold: 1,
        recoveries: [],
    });
    const CONFIG = [config(10), config(8453), config(42_161)];

    /** The statuses the backend's `pending` filter keeps a request for, on any of its networks. */
    const BACKEND_PENDING: readonly CeremonyChainStatus[] = [
        'COLLECTING',
        'QUEUE_BLOCKED',
        'PENDING',
        'REQUESTED',
        'DISABLED',
        'CANCEL_NOT_DELIVERED',
    ];

    /**
     * A backend that holds `all`, newest first, and pages it as the real one does: a page reads on
     * from its cursor 50 requests at a time, keeps those its filters keep, and ends once it keeps 50
     * or has read 500, with a cursor while any are left. A read named in `failing` fails.
     */
    function backendHolding(all: CeremonyListEntry[], failing: { pending?: boolean; recent?: boolean } = {}) {
        vi.mocked(restCall).mockImplementation((async (
            _route: string,
            _method: string,
            query: { before?: string; pending?: string; executed?: string }
        ) => {
            if (query.pending === undefined ? failing.recent : failing.pending) {
                throw Object.assign(new Error('Service Unavailable'), { status: 503 });
            }
            const keeps = (request: CeremonyListEntry) =>
                (query.pending === undefined ||
                    request.chains.some((chain) => BACKEND_PENDING.includes(chain.status)) ===
                        (query.pending === 'true')) &&
                (query.executed === undefined ||
                    request.chains.some((chain) => chain.status === 'EXECUTED') === (query.executed === 'true'));
            const ceremonies: CeremonyListEntry[] = [];
            let from = query.before === undefined ? 0 : Number(query.before);
            for (let scanned = 50; ; scanned += 50) {
                const chunk = all.slice(from, from + 50);
                for (const [i, request] of chunk.entries()) {
                    if (keeps(request)) ceremonies.push(request);
                    if (ceremonies.length === 50) {
                        const next = from + i + 1;
                        return { ceremonies, nextCursor: next < all.length ? String(next) : null };
                    }
                }
                from += chunk.length;
                if (from >= all.length) return { ceremonies, nextCursor: null };
                if (scanned >= 500) return { ceremonies, nextCursor: String(from) };
            }
        }) as never);
    }

    /** A backend that holds these requests, newest first. */
    const lists = (...all: CeremonyListEntry[]) => backendHolding(all);

    const holds = (chainId: number, n: number) =>
        heldById.set(`${chainId}:${id(n)}`, {
            account: ACCOUNT,
            executeAt: EXECUTE_AT,
            subject: `0x${'44'.repeat(64)}`,
        });

    it('lists, as open, a request the backend calls failed while a manager holds it, opened within the approval lifetime', async () => {
        lists(entry(1, VALID, [network(10, 'FAILED', HASH)]));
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

    // A request the backend lists as closed is read only while it is recent.
    it.fails('lists as open a request a network still holds after its approvals expired', async () => {
        lists(entry(1, EXPIRED, [network(10, 'FAILED', HASH)]));
        holds(10, 1);

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
    });

    it('lists, as open, a request the backend calls cancelled while the manager on another network of the config holds it', async () => {
        lists(entry(1, VALID, [network(10, 'CANCELLED', HASH)]));
        holds(42_161, 1);

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
    });

    it('lists a cancelled request whose approvals have not expired as closed with valid approvals, threshold reached', async () => {
        lists(entry(1, VALID, [network(10, 'CANCELLED', HASH), network(8453, 'NOT_INCLUDED')]));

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
        lists(entry(1, EXPIRED, [network(10, 'CANCELLED', HASH)]), entry(2, EXPIRED, [network(10, 'EXPIRED')]));

        expect(await readRecoveryRequests(ACCOUNT, CONFIG)).toEqual({
            pending: [],
            closedWithValidApprovals: [],
            pendingIncomplete: false,
            recentIncomplete: false,
        });
    });

    it('keeps listing, as open, a request the backend lists as pending, whatever its expiry', async () => {
        lists(entry(1, EXPIRED, [network(10, 'REQUESTED', HASH)]));
        holds(10, 1);

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
    });

    // A cancel sent straight to the manager leaves the backend reporting the network as REQUESTED
    // until the wait would have ended there, and SKIPPED after.
    it('leaves out of the open requests one whose only network the backend reports as waiting out its delay while the manager there holds no request', async () => {
        lists(entry(1, VALID, [network(10, 'REQUESTED', HASH)]));

        const { pending, closedWithValidApprovals } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending).toEqual([]);
        expect(closedWithValidApprovals).toEqual([
            {
                ...entry(1, VALID, [network(10, 'REQUESTED', HASH)]),
                onChain: [
                    { chainId: 10, pending: false, executeAt: null },
                    { chainId: 8453, pending: false, executeAt: null },
                    { chainId: 42_161, pending: false, executeAt: null },
                ],
                thresholdReached: true,
            },
        ]);
    });

    it('leaves out a request the backend reports as waiting out its delay on every network while no manager holds it, whatever its expiry', async () => {
        lists(entry(1, EXPIRED, [network(10, 'REQUESTED', HASH), network(8453, 'REQUESTED', HASH)]));

        expect(await readRecoveryRequests(ACCOUNT, CONFIG)).toEqual({
            pending: [],
            closedWithValidApprovals: [],
            pendingIncomplete: false,
            recentIncomplete: false,
        });
    });

    it('keeps open a request whose manager holds nothing on one network while the manager on another holds it', async () => {
        lists(entry(1, VALID, [network(10, 'REQUESTED', HASH), network(8453, 'REQUESTED', HASH)]));
        holds(8453, 1);

        const { pending, closedWithValidApprovals } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(pending[0].onChain).toContainEqual({ chainId: 10, pending: false, executeAt: null });
        expect(closedWithValidApprovals).toEqual([]);
    });

    it.each(['COLLECTING', 'QUEUE_BLOCKED', 'PENDING', 'DISABLED', 'CANCEL_NOT_DELIVERED'] as const)(
        'keeps open a request the backend reports as %s, still to be sent, on a network whose manager holds nothing yet',
        async (status) => {
            lists(entry(1, VALID, [network(10, status)]));

            const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

            expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        }
    );

    it('keeps open, as one it could not check there, a request the backend reports as waiting out its delay on a network that could not be read', async () => {
        lists(entry(1, VALID, [network(10, 'REQUESTED', HASH)]));
        held.set(10, 'fails');

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(pending[0].uncheckedChainIds).toEqual([10]);
    });

    // A request the backend lists as closed is read only while it is recent.
    it.fails(
        'lists as open a request that landed on a network that cannot be read after its approvals expired',
        async () => {
            lists(entry(1, EXPIRED, [network(10, 'FAILED', HASH)]));
            held.set(10, 'fails');

            const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

            expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
            expect(pending[0].onChain?.[0]).toEqual({ chainId: 10, pending: null, executeAt: null });
        }
    );

    it('reads every request on its own networks and every network of the config, in one call per network', async () => {
        lists(
            entry(1, VALID, [network(10, 'COLLECTING')]),
            entry(2, VALID, [network(8453, 'CANCELLED', HASH)]),
            entry(3, VALID, [network(10, 'SKIPPED', HASH)])
        );

        await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(sent.map(({ chainId }) => chainId).sort()).toEqual([10, 42_161, 8453]);
        expect(sent.every(({ batched }) => batched)).toBe(true);
        expect(calls).toHaveLength(9);
    });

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
        const open = Array.from({ length: 60 }, (_, i) => opened(1 + i, 40, [network(10, 'REQUESTED', HASH)]));
        backendHolding(open);
        // Each landed: the manager holds every one of them.
        held.set(10, { account: ACCOUNT, executeAt: EXECUTE_AT, subject: `0x${'44'.repeat(64)}` });

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG, 'api-key');

        expect(pending.map((request) => request.requestId)).toEqual(open.map((request) => request.requestId));
        expect(
            vi
                .mocked(restCall)
                .mock.calls.map((call) => call[2])
                .filter((query) => (query as { pending?: string }).pending === 'true')
        ).toEqual([
            { account: ACCOUNT, pending: 'true' },
            { account: ACCOUNT, pending: 'true', before: '50' },
        ]);
    });

    it('lists the one open request among 1,200 older ones, with the recent requests read in full', async () => {
        const old = Array.from({ length: 1_200 }, (_, i) => opened(100 + i, 40 + i, [network(10, 'EXPIRED')]));
        backendHolding([...old.slice(0, 700), opened(1, 45, [network(10, 'REQUESTED', HASH)]), ...old.slice(700)]);
        holds(10, 1);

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
        lists(entry(1, VALID, [network(10, 'FAILED', HASH)]));
        held.set(10, 'fails');

        const { pending, closedWithValidApprovals } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(pending[0].uncheckedChainIds).toEqual([10]);
        expect(closedWithValidApprovals).toEqual([]);
    });

    it('lists, as open, a cancelled request with valid approvals when a network where it was never opened could not be read', async () => {
        lists(entry(1, VALID, [network(10, 'CANCELLED', HASH)]));
        held.set(42_161, 'fails');

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(pending[0].uncheckedChainIds).toEqual([42_161]);
    });

    it('keeps a request closed when only a network where it can no longer be held could not be read', async () => {
        lists(entry(1, VALID, [network(10, 'CANCELLED', HASH), network(8453, 'CANCELLED', HASH)]));
        held.set(8453, 'fails');

        const { pending, closedWithValidApprovals } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending).toEqual([]);
        expect(closedWithValidApprovals.map((request) => request.requestId)).toEqual([id(1)]);
    });

    it('keeps a request whose expiry cannot be read as one whose approvals may be valid, never as expired', async () => {
        lists(entry(1, 'not a date', [network(10, 'CANCELLED', HASH)]));

        const { pending, closedWithValidApprovals } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending).toEqual([]);
        expect(closedWithValidApprovals.map((request) => request.requestId)).toEqual([id(1)]);
    });

    it('lists, as open, a request whose expiry cannot be read when a network where it may be held could not be read', async () => {
        lists(entry(1, 'not a date', [network(10, 'CANCELLED', HASH)]));
        held.set(8453, 'fails');

        const { pending } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(pending[0].uncheckedChainIds).toEqual([8453]);
    });

    it('checks the expiries against the time it is given', async () => {
        lists(entry(1, VALID, [network(10, 'CANCELLED', HASH)]));

        const later = Date.parse(VALID) + 1;
        expect((await readRecoveryRequests(ACCOUNT, CONFIG, undefined, later)).closedWithValidApprovals).toEqual([]);
        expect((await readRecoveryRequests(ACCOUNT, CONFIG, undefined, NOW)).closedWithValidApprovals).toHaveLength(1);
    });

    it(`says the open requests could not all be read, and lists the ones read, when they are still paging after ${MAX_CEREMONY_LIST_PAGES} pages`, async () => {
        // The pending filter reads 500 requests a page, so the cap ends it after 10,000.
        const old = Array.from({ length: 500 * MAX_CEREMONY_LIST_PAGES + 20 }, (_, i) =>
            opened(100 + i, 40 + i / 1_000, [network(10, 'EXPIRED')])
        );
        const first = opened(1, 41, [network(10, 'REQUESTED', HASH)]);
        const past = opened(2, 60, [network(10, 'REQUESTED', HASH)]);
        backendHolding([...old.slice(0, 1_000), first, ...old.slice(1_000), past]);
        holds(10, 1);
        holds(10, 2);

        const { pending, pendingIncomplete, recentIncomplete } = await readRecoveryRequests(ACCOUNT, CONFIG);

        expect(pendingIncomplete).toBe(true);
        expect(recentIncomplete).toBe(false);
        expect(pending.map((request) => request.requestId)).toEqual([id(1)]);
        expect(listReads().pending).toHaveLength(MAX_CEREMONY_LIST_PAGES);
    });
});

describe('a network where the backend says the request landed and the manager holds none', () => {
    const NOW = Date.now();
    const VALID = new Date(NOW + 7 * 86_400_000).toISOString();
    const SUBJECT = `0x${'44'.repeat(64)}` as Hex;
    const LANDED_TX = `0x${'77'.repeat(32)}` as Hex;
    const EXECUTE_AT_ISO = '2026-11-02T00:00:00.000Z';
    const CHAIN = 8453;
    const config = (chainId: number): RecoveryChainConfig => ({
        chainId,
        status: 'OK',
        deployed: true,
        enrolled: true,
        threshold: 1,
        recoveries: [],
    });

    /**
     * The backend's word for the network: its status, and whether the request landed there by it
     * (an execute time, which the backend sets only once the request landed).
     */
    const STATUSES = [
        { name: 'REQUESTED', status: 'REQUESTED', landed: true },
        { name: 'DISABLED after it landed', status: 'DISABLED', landed: true },
        { name: 'CANCEL_NOT_DELIVERED after it landed', status: 'CANCEL_NOT_DELIVERED', landed: true },
        { name: 'DISABLED before it landed', status: 'DISABLED', landed: false },
        { name: 'CANCEL_NOT_DELIVERED before it landed', status: 'CANCEL_NOT_DELIVERED', landed: false },
        { name: 'PENDING', status: 'PENDING', landed: false },
        { name: 'QUEUE_BLOCKED', status: 'QUEUE_BLOCKED', landed: false },
        { name: 'COLLECTING', status: 'COLLECTING', landed: false },
    ] as const;
    const MANAGER = ['holds', 'holds nothing', 'unread'] as const;
    const NEW_KEY = ['is an owner', 'is not an owner', 'unread'] as const;
    /**
     * The transaction that landed the request, as the backend names it and the node knows it: in
     * the block read or an earlier one, in a later block, not known to the node, or not named.
     */
    const EVIDENCE = ['at or before the read block', 'after the read block', 'unknown to the node', 'absent'] as const;

    type Row = {
        status: (typeof STATUSES)[number];
        manager: (typeof MANAGER)[number];
        newKey: (typeof NEW_KEY)[number];
        evidence: (typeof EVIDENCE)[number];
    };
    const rows: Row[] = STATUSES.flatMap((status) =>
        MANAGER.flatMap((manager) =>
            NEW_KEY.flatMap((newKey) => EVIDENCE.map((evidence) => ({ status, manager, newKey, evidence })))
        )
    );

    /** The request as the backend lists it, and the network as the node answers, for one row. */
    function arrange(row: Row): CeremonyListEntry {
        if (row.manager === 'holds') {
            held.set(CHAIN, { account: ACCOUNT, executeAt: EXECUTE_AT, subject: SUBJECT });
        } else if (row.manager === 'unread') {
            heldById.set(`${CHAIN}:${REQUEST_ID}`, 'fails' as never);
        }
        if (row.manager === 'unread') held.set(CHAIN, 'no data');
        if (row.newKey !== 'is not an owner') {
            owners.set(`${CHAIN}:${SUBJECT}`, row.newKey === 'is an owner' ? true : 'fails');
        }
        const hash = row.evidence === 'absent' ? null : LANDED_TX;
        if (hash) {
            landedIn.set(
                `${CHAIN}:${hash}`,
                row.evidence === 'at or before the read block'
                    ? HEAD - 3n
                    : row.evidence === 'after the read block'
                      ? HEAD + 2n
                      : null
            );
        }
        const entry: CeremonyListEntry = {
            requestId: REQUEST_ID,
            account: ACCOUNT,
            subject: SUBJECT,
            expiry: VALID,
            createdAt: new Date(NOW - 86_400_000).toISOString(),
            chains: [
                {
                    chainId: CHAIN,
                    status: row.status.status,
                    executeAt: row.status.landed ? EXECUTE_AT_ISO : null,
                    requestTxHash: hash,
                    executeTxHash: null,
                    reason: null,
                },
            ],
        };
        vi.mocked(restCall).mockResolvedValue({ ceremonies: [entry], nextCursor: null } as never);
        return entry;
    }

    /**
     * What the rule says of a row, written from it rather than from the code:
     * - `held`: the manager holds the request: open there.
     * - `still to send`: the backend has yet to land it there: open whatever the manager holds.
     * - `completed`: it landed, the manager holds none and the new key is an owner: executed there.
     * - `closed`: it landed, the manager holds none, the new key is not an owner, and the transaction
     *   that landed it is in the block read or an earlier one: closed there.
     * - `could not check`: anything else where it landed: open, as a network it could not check.
     */
    function outcome(row: Row): 'held' | 'still to send' | 'completed' | 'closed' | 'could not check' {
        if (row.manager === 'holds') return 'held';
        if (!row.status.landed) return 'still to send';
        if (row.manager === 'unread') return 'could not check';
        if (row.newKey === 'is an owner') return 'completed';
        if (row.newKey === 'unread') return 'could not check';
        return row.evidence === 'at or before the read block' ? 'closed' : 'could not check';
    }

    it.each(rows.map((row) => [row.status.name, row.manager, row.newKey, row.evidence, row] as const))(
        'backend %s, manager %s, new key %s, landing transaction %s',
        async (_status, _manager, _newKey, _evidence, row) => {
            const entry = arrange(row);

            const [mark] = await readRecoveryRequestNetworks({ ...entry, chains: entry.chains });
            const { pending, closedWithValidApprovals } = await readRecoveryRequests(ACCOUNT, [config(CHAIN)]);

            const listed = pending.find((request) => request.requestId === REQUEST_ID);
            switch (outcome(row)) {
                case 'held':
                    expect(mark).toEqual({ chainId: CHAIN, pending: true, executeAt: EXECUTE_AT_ISO });
                    expect(listed?.uncheckedChainIds).toBeUndefined();
                    break;
                case 'still to send':
                    expect(mark.executed).toBeUndefined();
                    expect(listed).toBeDefined();
                    break;
                case 'completed':
                    expect(mark).toEqual({ chainId: CHAIN, pending: false, executeAt: null, executed: true });
                    expect(listed).toBeUndefined();
                    expect(closedWithValidApprovals.map((request) => request.requestId)).toEqual([REQUEST_ID]);
                    break;
                case 'closed':
                    expect(mark).toEqual({ chainId: CHAIN, pending: false, executeAt: null });
                    expect(listed).toBeUndefined();
                    expect(closedWithValidApprovals.map((request) => request.requestId)).toEqual([REQUEST_ID]);
                    break;
                case 'could not check':
                    expect(mark).toEqual({ chainId: CHAIN, pending: null, executeAt: null });
                    expect(listed?.uncheckedChainIds).toEqual([CHAIN]);
                    break;
            }
        }
    );

    it('reads the manager and the new key together, in one call at the block the node names, then the landing receipt', async () => {
        arrange({
            status: STATUSES[0],
            manager: 'holds nothing',
            newKey: 'is not an owner',
            evidence: 'at or before the read block',
        });

        await readRecoveryRequests(ACCOUNT, [config(CHAIN)]);

        expect(sent).toEqual([{ chainId: CHAIN, batched: true }]);
        expect(calls).toHaveLength(1);
        expect(ownerCalls).toEqual([{ chainId: CHAIN, ownerBytes: SUBJECT, block: numberToHex(HEAD) }]);
        expect(receiptCalls).toEqual([{ chainId: CHAIN, hash: LANDED_TX }]);
    });

    it('reads no new key and no receipt where the manager holds the request', async () => {
        arrange({
            status: STATUSES[0],
            manager: 'holds',
            newKey: 'is not an owner',
            evidence: 'at or before the read block',
        });

        await readRecoveryRequests(ACCOUNT, [config(CHAIN)]);

        expect(receiptCalls).toEqual([]);
    });

    it.each([
        ['holds the request', 'holds', { chainId: 8453, pending: true, executeAt: '2026-11-02T00:00:00.000Z' }],
        ['holds nothing', 'holds nothing', { chainId: 8453, pending: null, executeAt: null }],
    ] as const)(
        'reads again at the latest block when the node fails the read pinned to the block it named, and the manager %s there',
        async (_, manager, expected) => {
            const entry = arrange({
                status: STATUSES[0],
                manager,
                newKey: 'is not an owner',
                evidence: 'at or before the read block',
            });
            behind.add(CHAIN);

            expect(await readRecoveryRequestNetworks(entry)).toEqual([expected]);
            expect(calls.length).toBeGreaterThan(0);
        }
    );

    it('still says the recovery completed from the read at the latest block, when the pinned one fails', async () => {
        const entry = arrange({
            status: STATUSES[0],
            manager: 'holds nothing',
            newKey: 'is an owner',
            evidence: 'absent',
        });
        behind.add(CHAIN);

        expect(await readRecoveryRequestNetworks(entry)).toEqual([
            { chainId: CHAIN, pending: false, executeAt: null, executed: true },
        ]);
        expect(ownerCalls.map(({ block }) => block)).toEqual(['latest']);
    });

    it('answers a network where the request has not landed from the read at the latest block, as before any pin, when the pinned one fails', async () => {
        const entry = arrange({
            status: STATUSES[5],
            manager: 'holds nothing',
            newKey: 'is not an owner',
            evidence: 'absent',
        });
        behind.add(CHAIN);

        expect(await readRecoveryRequestNetworks(entry)).toEqual([{ chainId: CHAIN, pending: false, executeAt: null }]);
    });

    it('says nothing is known, never closed, when the node does not name the block it is at', async () => {
        const entry = arrange({
            status: STATUSES[0],
            manager: 'holds nothing',
            newKey: 'is not an owner',
            evidence: 'at or before the read block',
        });
        head.set(CHAIN, 'fails');

        const [mark] = await readRecoveryRequestNetworks(entry);

        expect(mark).toEqual({ chainId: CHAIN, pending: null, executeAt: null });
    });

    it('still says the recovery completed when the node does not name its block, from the new key read at the latest one', async () => {
        const entry = arrange({
            status: STATUSES[0],
            manager: 'holds nothing',
            newKey: 'is an owner',
            evidence: 'absent',
        });
        head.set(CHAIN, 'fails');

        expect(await readRecoveryRequestNetworks(entry)).toEqual([
            { chainId: CHAIN, pending: false, executeAt: null, executed: true },
        ]);
    });

    it.each(['SKIPPED', 'FAILED'] as const)(
        'says the recovery completed where the backend reports %s after the request landed and the new key is an owner',
        async (status) => {
            const entry = arrange({
                status: STATUSES[0],
                manager: 'holds nothing',
                newKey: 'is an owner',
                evidence: 'absent',
            });

            expect(await readRecoveryRequestNetworks({ ...entry, chains: [{ ...entry.chains[0], status }] })).toEqual([
                { chainId: CHAIN, pending: false, executeAt: null, executed: true },
            ]);
        }
    );

    it.each(['EXECUTED', 'CANCELLED'] as const)(
        'reads no new key where the backend reports %s: its own word for how the request ended there',
        async (status) => {
            const entry = arrange({
                status: STATUSES[0],
                manager: 'holds nothing',
                newKey: 'is an owner',
                evidence: 'absent',
            });

            expect(await readRecoveryRequestNetworks({ ...entry, chains: [{ ...entry.chains[0], status }] })).toEqual([
                { chainId: CHAIN, pending: false, executeAt: null },
            ]);
            expect(ownerCalls).toEqual([]);
        }
    );

    /** Every status the backend can send for a network. */
    const ALL_STATUSES = [
        'COLLECTING',
        'QUEUE_BLOCKED',
        'NOT_INCLUDED',
        'PENDING',
        'REQUESTED',
        'EXECUTED',
        'CANCELLED',
        'CANCEL_NOT_DELIVERED',
        'EXPIRED',
        'FAILED',
        'SKIPPED',
        'DISABLED',
    ] as const satisfies readonly CeremonyChainStatus[];

    it('never reports a network where the new key is an owner as closed, nor an unread or unproven one as closed', async () => {
        await fc.assert(
            fc.asyncProperty(
                fc.constantFrom(...ALL_STATUSES),
                fc.boolean(),
                fc.constantFrom(...MANAGER),
                fc.constantFrom(...NEW_KEY),
                fc.constantFrom(...EVIDENCE),
                fc.boolean(),
                async (status, landed, manager, newKey, evidence, headAnswers) => {
                    held = new Map();
                    heldById = new Map();
                    owners = new Map();
                    landedIn = new Map();
                    head = new Map();
                    const entry = arrange({
                        status: { name: status, status, landed } as never,
                        manager,
                        newKey,
                        evidence,
                    });
                    if (!headAnswers) head.set(CHAIN, 'fails');
                    const chain = { ...entry.chains[0], status };

                    const [mark] = await readRecoveryRequestNetworks({ ...entry, chains: [chain] });
                    const { pending } = await readRecoveryRequests(ACCOUNT, [config(CHAIN)]);
                    const listed = pending.some((request) => request.requestId === REQUEST_ID);

                    const landedNotEnded =
                        status === 'REQUESTED' ||
                        (chain.executeAt !== null && status !== 'EXECUTED' && status !== 'CANCELLED');
                    const listedOpenThere =
                        status === 'REQUESTED' ||
                        ((status === 'DISABLED' || status === 'CANCEL_NOT_DELIVERED') && chain.executeAt !== null);
                    // The new key an owner where the request landed and the manager holds none: completed, never closed.
                    if (landedNotEnded && manager === 'holds nothing' && newKey === 'is an owner') {
                        expect(mark).toEqual({ chainId: CHAIN, pending: false, executeAt: null, executed: true });
                    }
                    // A manager read that failed is never "holds none".
                    if (manager === 'unread') expect(mark.pending).toBeNull();
                    // Where the backend keeps a landed request open, "holds none" without proof is never closed.
                    const proven =
                        manager === 'holds nothing' &&
                        newKey === 'is not an owner' &&
                        evidence === 'at or before the read block' &&
                        headAnswers;
                    if (listedOpenThere && !proven && mark.executed !== true) {
                        expect(mark.pending).not.toBe(false);
                        expect(listed).toBe(true);
                    }
                }
            ),
            { numRuns: 300 }
        );
    }, 60_000);
});
