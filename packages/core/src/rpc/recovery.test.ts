import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';
import { hashTypedData, keccak256, recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
    AdminOpType,
    addRecoveryOp,
    approveCeremony,
    buildAddRecoveryCall,
    approveRecovery,
    assertCeremonyForRequest,
    computeRecoveryId,
    computeRequestId,
    createCeremony,
    diffRecoveryConfig,
    getAdminBatch,
    getCeremony,
    getRecoveryConfig,
    handleGetRecoveryRequest,
    handleGetRecoveryStatusRequest,
    isFirstRecoverySetup,
    isRecoveryApprovalRecorded,
    listAllCeremonies,
    listCeremonies,
    MAX_CEREMONY_LIST_PAGES,
    minimumRecoveryDelay,
    normalizeCancelRecoveryParams,
    normalizeRecoveryRequestParams,
    normalizeSetupRecoveryParams,
    normalizeStartRecoveryParams,
    planRecoveryChanges,
    recoverTypedData,
    recoveryAdminTypedData,
    recoveryCancelNetworks,
    recoveryCancelOwnershipChainIds,
    RecoveryListIncompleteError,
    recoveryRequestCode,
    submitAdminBatch,
    toOwnerBytes,
    type Ceremony,
    type CeremonyChain,
    type CeremonyListEntry,
    type ReachableRecoveryChainConfig,
    type RecoveryChainConfig,
    type RecoveryRequestOnChain,
} from './recovery.js';
import { RECOVERY_MANAGER_ADDRESS, SIGNATURE_RECOVERY_PROVIDER_ADDRESS } from '../constants.js';
import { restCall } from '../api/index.js';

vi.mock('../api/index.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../api/index.js')>();
    return {
        ...actual,
        restCall: vi.fn(),
    };
});

// The chain, for the reads of each request on each network: a manager that holds no request,
// answering each read alone or folded into one Multicall3 call. Only the transport is faked.
vi.mock('../utils/jawHttp.js', async () => {
    const viem = await vi.importActual<typeof import('viem')>('viem');
    const { RECOVERY_MANAGER_ABI } = await vi.importActual<typeof import('./recoveryAbi.js')>('./recoveryAbi.js');
    const none = () =>
        viem.encodeFunctionResult({
            abi: RECOVERY_MANAGER_ABI,
            functionName: 'recoveryRequest',
            result: { account: viem.zeroAddress, executeAt: 0n, subject: '0x' },
        });
    return {
        jawHttp: () =>
            viem.custom({
                request: async ({ method, params }: { method: string; params: unknown }) => {
                    if (method !== 'eth_call') throw new Error(`unexpected ${method}`);
                    const [{ data }] = params as [{ data: Hex }];
                    if (!data.startsWith(viem.toFunctionSelector('aggregate3((address,bool,bytes)[])'))) return none();
                    const { args } = viem.decodeFunctionData({ abi: viem.multicall3Abi, data });
                    return viem.encodeFunctionResult({
                        abi: viem.multicall3Abi,
                        functionName: 'aggregate3',
                        result: (args[0] as readonly unknown[]).map(() => ({ success: true, returnData: none() })),
                    });
                },
            }),
    };
});

const ACCOUNT = '0x1111111111111111111111111111111111111111' as const;
const PROVIDER = SIGNATURE_RECOVERY_PROVIDER_ADDRESS;
const ID = `0x${'ab'.repeat(32)}` as const;
const SUBJECT = `0x${'44'.repeat(64)}` as const;
const KEY = 'api-key';

function sentCall() {
    return vi.mocked(restCall).mock.calls.at(-1) as unknown[];
}

describe('the backend client', () => {
    beforeEach(() => {
        vi.mocked(restCall).mockReset();
        // A body each read accepts: the configs read needs its chains, the list its ceremonies.
        vi.mocked(restCall).mockResolvedValue({ chains: [], ceremonies: [], nextCursor: null } as never);
    });

    test('Given an API key, When the configs are read, Then the account is a path param and the key a header', async () => {
        await getRecoveryConfig(ACCOUNT, KEY);

        expect(sentCall()).toEqual(['GET_RECOVERY_CONFIG', 'GET', {}, { 'x-api-key': KEY }, { account: ACCOUNT }]);
    });

    test('Given no API key, When a route is called, Then no key header travels', async () => {
        await getRecoveryConfig(ACCOUNT);

        expect(sentCall()[3]).toEqual({});
    });

    test('Given a signed batch, When submitted, Then the body travels as it is', async () => {
        const batch = {
            account: ACCOUNT,
            ops: [addRecoveryOp({ commitment: SUBJECT, delay: 60 })],
            salt: ID,
            expiry: 2_000_000_000,
            ownerBytes: toOwnerBytes(ACCOUNT),
            proof: `0x${'cd'.repeat(65)}` as Hex,
            chainIds: [84_532, 10],
        };
        await submitAdminBatch(batch, KEY);

        expect(sentCall()).toEqual(['SUBMIT_ADMIN_BATCH', 'POST', batch, { 'x-api-key': KEY }]);
    });

    test('Given a batch id, When read, Then it is a path param', async () => {
        await getAdminBatch(ID, KEY);

        expect(sentCall()).toEqual(['GET_ADMIN_BATCH', 'GET', {}, { 'x-api-key': KEY }, { id: ID }]);
    });

    test('Given a new owner and a salt, When a ceremony is created, Then account, subject and salt are posted', async () => {
        await createCeremony({ account: ACCOUNT, subject: SUBJECT, salt: ID }, KEY);

        expect(sentCall()).toEqual([
            'CREATE_CEREMONY',
            'POST',
            { account: ACCOUNT, subject: SUBJECT, salt: ID },
            { 'x-api-key': KEY },
        ]);
    });

    test("Given a guardian's proof, When posted, Then it travels under the request id", async () => {
        const proof = `0x${'ef'.repeat(65)}` as Hex;
        await approveCeremony(ID, { recoveryId: ID, proof }, KEY);

        expect(sentCall()).toEqual([
            'APPROVE_CEREMONY',
            'POST',
            { recoveryId: ID, proof },
            { 'x-api-key': KEY },
            { requestId: ID },
        ]);
    });

    test('Given a request id, When the ceremony is read, Then it is a path param', async () => {
        await getCeremony(ID, KEY);

        expect(sentCall()).toEqual(['GET_CEREMONY', 'GET', {}, { 'x-api-key': KEY }, { requestId: ID }]);
    });

    test('Given an executed filter, When ceremonies are listed, Then it travels as the string the backend reads and the page comes back with its cursor', async () => {
        const entry = {
            requestId: ID,
            account: ACCOUNT,
            subject: SUBJECT,
            expiry: '2026-11-01T00:00:00.000Z',
            chains: [],
        };
        vi.mocked(restCall).mockResolvedValue({ ceremonies: [entry], nextCursor: 'next-page' } as never);

        const page = await listCeremonies(ACCOUNT, { executed: false }, KEY);

        expect(sentCall()).toEqual([
            'LIST_CEREMONIES',
            'GET',
            { account: ACCOUNT, executed: 'false' },
            { 'x-api-key': KEY },
        ]);
        expect(page).toEqual({ ceremonies: [entry], nextCursor: 'next-page' });
    });

    test('Given a subject and a cursor, When ceremonies are listed, Then both travel as the backend reads them', async () => {
        await listCeremonies(ACCOUNT, { pending: true, subject: SUBJECT, before: 'MTc5NTc5NDMyMjMyNDoweGFi' }, KEY);

        expect(sentCall()[2]).toEqual({
            account: ACCOUNT,
            pending: 'true',
            subject: SUBJECT,
            before: 'MTc5NTc5NDMyMjMyNDoweGFi',
        });
    });

    test('Given no filter, When ceremonies are listed, Then only the account travels', async () => {
        await listCeremonies(ACCOUNT, undefined, KEY);

        expect(sentCall()[2]).toEqual({ account: ACCOUNT });
    });

    test.each([
        [true, 'true'],
        [false, 'false'],
    ])('Given a pending filter of %s, When ceremonies are listed, Then it travels as %s', async (pending, query) => {
        await listCeremonies(ACCOUNT, { pending }, KEY);

        expect(sentCall()).toEqual([
            'LIST_CEREMONIES',
            'GET',
            { account: ACCOUNT, pending: query },
            { 'x-api-key': KEY },
        ]);
    });

    test('Given an executed filter of true, When ceremonies are listed, Then it travels as true', async () => {
        await listCeremonies(ACCOUNT, { executed: true }, KEY);

        expect(sentCall()[2]).toEqual({ account: ACCOUNT, executed: 'true' });
    });

    test('Given both filters, When ceremonies are listed, Then both travel', async () => {
        await listCeremonies(ACCOUNT, { executed: false, pending: true }, KEY);

        expect(sentCall()[2]).toEqual({ account: ACCOUNT, executed: 'false', pending: 'true' });
    });
});

/** A ceremony list entry, told apart by its request id. */
function listed(n: number): CeremonyListEntry {
    return {
        requestId: `0x${n.toString(16).padStart(64, '0')}`,
        account: ACCOUNT,
        subject: SUBJECT,
        expiry: '2030-01-01T00:00:00.000Z',
        createdAt: '2029-12-01T00:00:00.000Z',
        chains: [],
    };
}

/** A backend that serves `pages` in order, each page's cursor naming the next and the last none. */
function servePages(pages: CeremonyListEntry[][]) {
    vi.mocked(restCall).mockImplementation((async (route: string, _method: string, query: { before?: string }) => {
        if (route !== 'LIST_CEREMONIES') return { chains: [] };
        const index = query.before === undefined ? 0 : Number(query.before.replace('page-', ''));
        return { ceremonies: pages[index], nextCursor: index + 1 < pages.length ? `page-${index + 1}` : null };
    }) as never);
}

describe('listAllCeremonies', () => {
    beforeEach(() => {
        vi.mocked(restCall).mockReset();
    });

    it('follows nextCursor to the last page, sending each back as before with the same filters', async () => {
        servePages([[listed(1), listed(2)], [listed(3)], [listed(4)]]);

        const all = await listAllCeremonies(ACCOUNT, { pending: true }, KEY);

        expect(all).toEqual([listed(1), listed(2), listed(3), listed(4)]);
        expect(vi.mocked(restCall).mock.calls.map((call) => call[2])).toEqual([
            { account: ACCOUNT, pending: 'true' },
            { account: ACCOUNT, pending: 'true', before: 'page-1' },
            { account: ACCOUNT, pending: 'true', before: 'page-2' },
        ]);
    });

    it('reads one page when the first carries no cursor', async () => {
        servePages([[listed(1)]]);

        expect(await listAllCeremonies(ACCOUNT, undefined, KEY)).toEqual([listed(1)]);
        expect(restCall).toHaveBeenCalledTimes(1);
    });

    it(`reads every page of a list exactly ${MAX_CEREMONY_LIST_PAGES} pages long`, async () => {
        servePages(Array.from({ length: MAX_CEREMONY_LIST_PAGES }, (_, i) => [listed(i)]));

        const all = await listAllCeremonies(ACCOUNT, { pending: true }, KEY);

        expect(all).toHaveLength(MAX_CEREMONY_LIST_PAGES);
        expect(restCall).toHaveBeenCalledTimes(MAX_CEREMONY_LIST_PAGES);
    });

    it(`stops after ${MAX_CEREMONY_LIST_PAGES} pages from a backend that never stops paging, and fails rather than answer with part of the list`, async () => {
        vi.mocked(restCall).mockResolvedValue({ ceremonies: [listed(1)], nextCursor: 'the-same-again' } as never);

        await expect(listAllCeremonies(ACCOUNT, { pending: true }, KEY)).rejects.toMatchObject({
            code: -32603,
            message: expect.stringContaining(`${MAX_CEREMONY_LIST_PAGES} pages`),
        });
        expect(restCall).toHaveBeenCalledTimes(MAX_CEREMONY_LIST_PAGES);
    });

    it('fails past the page cap with a RecoveryListIncompleteError naming the account, so a screen can say it could not check', async () => {
        vi.mocked(restCall).mockResolvedValue({ ceremonies: [], nextCursor: 'the-same-again' } as never);

        const error = await listAllCeremonies(ACCOUNT, { pending: true }, KEY).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RecoveryListIncompleteError);
        expect((error as RecoveryListIncompleteError).account).toBe(ACCOUNT);
        expect(error).toMatchObject({
            name: 'RecoveryListIncompleteError',
            code: -32603,
            data: { name: 'RecoveryListIncompleteError', account: ACCOUNT },
        });
    });
});

describe('handleGetRecoveryRequest past the page cap', () => {
    it('answers with what it read and says the open requests could not all be read, never that none is pending', async () => {
        vi.mocked(restCall).mockReset();
        vi.mocked(restCall).mockImplementation((async (route: string) =>
            route === 'GET_RECOVERY_CONFIG'
                ? { chains: [] }
                : { ceremonies: [], nextCursor: 'the-same-again' }) as never);

        await expect(
            handleGetRecoveryRequest({ method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] }, KEY)
        ).resolves.toMatchObject({ pending: [], pendingIncomplete: true, recentIncomplete: true });
        const filtered = vi
            .mocked(restCall)
            .mock.calls.filter((call) => (call[2] as { pending?: string }).pending === 'true');
        expect(filtered).toHaveLength(MAX_CEREMONY_LIST_PAGES);
    });
});

describe('what the reads say about each method', () => {
    beforeEach(() => {
        vi.mocked(restCall).mockReset();
    });

    /** A method as the backend sends it: no `recognized`. */
    function sent(provider: Hex, commitment: Hex) {
        return { recoveryId: computeRecoveryId(ACCOUNT, provider, commitment), provider, commitment, delay: 60 };
    }

    it("marks a config's methods recognized only when the signature provider verifies them, and keeps the others", async () => {
        const official = sent(PROVIDER, toOwnerBytes(GUARDIAN));
        const other = sent(OTHER_PROVIDER, toOwnerBytes(GUARDIAN));
        const unreachable = {
            chainId: 10,
            status: 'UNREACHABLE',
            deployed: null,
            enrolled: null,
            threshold: null,
            recoveries: null,
        };
        vi.mocked(restCall).mockResolvedValue({
            chains: [
                {
                    chainId: 84_532,
                    status: 'OK',
                    deployed: true,
                    enrolled: true,
                    threshold: 1,
                    recoveries: [official, other],
                },
                unreachable,
            ],
        } as never);

        const { chains } = await getRecoveryConfig(ACCOUNT, KEY);

        expect(chains).toEqual([
            {
                chainId: 84_532,
                status: 'OK',
                deployed: true,
                enrolled: true,
                threshold: 1,
                recoveries: [
                    { ...official, recognized: true },
                    { ...other, recognized: false },
                ],
            },
            unreachable,
        ]);
    });

    it("marks a ceremony's guardians the same way", async () => {
        const official = { ...sent(PROVIDER, toOwnerBytes(GUARDIAN)), approvedAt: null };
        const other = { ...sent(OTHER_PROVIDER, toOwnerBytes(GUARDIAN)), approvedAt: null };
        vi.mocked(restCall).mockResolvedValue({ requestId: ID, guardians: [official, other] } as never);

        const { guardians } = await getCeremony(ID, KEY);

        expect(guardians).toEqual([
            { ...official, recognized: true },
            { ...other, recognized: false },
        ]);
    });

    it('keeps a ceremony whose guardians could not be read as null', async () => {
        vi.mocked(restCall).mockResolvedValue({ requestId: ID, guardians: null } as never);

        expect((await getCeremony(ID, KEY)).guardians).toBeNull();
    });
});

describe('the typed data the owner and the guardians sign', () => {
    it('carries no chainId in either domain, so one signature serves every chain', () => {
        const admin = recoveryAdminTypedData({ account: ACCOUNT, ops: [], salt: ID, expiry: 2_000_000_000 });
        const recover = recoverTypedData({ account: ACCOUNT, subject: SUBJECT, salt: ID, expiry: 2_000_000_000 });

        expect(admin.domain).toEqual({
            name: 'JustaRecoveryManager',
            version: '1',
            verifyingContract: RECOVERY_MANAGER_ADDRESS,
        });
        expect(recover.domain).toEqual({
            name: 'SignatureRecoveryProvider',
            version: '1',
            verifyingContract: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
        });
    });

    it("names the recovery manager in a guardian's approval, so it verifies only when that manager submits it", () => {
        const recover = recoverTypedData({ account: ACCOUNT, subject: SUBJECT, salt: ID, expiry: 2_000_000_000 });

        expect(recover.message).toEqual({
            manager: RECOVERY_MANAGER_ADDRESS,
            account: ACCOUNT,
            subject: SUBJECT,
            salt: ID,
            expiry: 2_000_000_000n,
        });
    });

    it('binds the manager and provider it is given in place of the SDK constants', () => {
        const manager = '0x3c6219F33Ac8932c211a2A72c2B6fF71Ee40336c';
        const provider = '0xB84BEC6336b50E30FAE68eA676F6343bAD9Ca865';

        const recover = recoverTypedData(
            { account: ACCOUNT, subject: SUBJECT, salt: ID, expiry: 2_000_000_000 },
            { manager, provider }
        );
        const admin = recoveryAdminTypedData(
            { account: ACCOUNT, ops: [], salt: ID, expiry: 2_000_000_000 },
            { manager }
        );

        expect(recover.message.manager).toBe(manager);
        expect(recover.domain?.verifyingContract).toBe(provider);
        expect(admin.domain?.verifyingContract).toBe(manager);
    });

    it('hashes the ISO expiry the backend returns and the unix seconds it signed over to the same digest', () => {
        const seconds = 2_000_000_000;
        const iso = new Date(seconds * 1000).toISOString();

        expect(hashTypedData(recoverTypedData({ account: ACCOUNT, subject: SUBJECT, salt: ID, expiry: iso }))).toBe(
            hashTypedData(recoverTypedData({ account: ACCOUNT, subject: SUBJECT, salt: ID, expiry: seconds }))
        );
    });
});

/** Every input that is neither an address nor a passkey public key. */
const REJECTED: [name: string, value: unknown][] = [
    ['missing', undefined],
    ['empty string', ''],
    ['bare 0x', '0x'],
    ['19 bytes', `0x${'ab'.repeat(19)}`],
    ['21 bytes', `0x${'ab'.repeat(21)}`],
    ['63 bytes', `0x${'ab'.repeat(63)}`],
    ['65 bytes', `0x${'ab'.repeat(65)}`],
    ['no 0x prefix', 'ab'.repeat(20)],
    ['non-hex characters', `0x${'zz'.repeat(20)}`],
];

describe('toOwnerBytes', () => {
    it('pads an address and keeps a public key', () => {
        expect(toOwnerBytes(ACCOUNT)).toBe(`0x${'00'.repeat(12)}${ACCOUNT.slice(2)}`);
        expect(toOwnerBytes(SUBJECT)).toBe(SUBJECT);
    });

    it.each(REJECTED)('rejects %s with -32602', (_name, value) => {
        expect(() => toOwnerBytes(value as never)).toThrow(/20-byte address or a 64-byte public key/);
        try {
            toOwnerBytes(value as never);
        } catch (err) {
            expect((err as { code?: number }).code).toBe(-32602);
        }
    });
});

const A = toOwnerBytes('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
const B = toOwnerBytes('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
const C = toOwnerBytes('0xcccccccccccccccccccccccccccccccccccccccc');

function registered(commitment: Hex, delay = 60) {
    return {
        recoveryId: computeRecoveryId(ACCOUNT, PROVIDER, commitment),
        provider: PROVIDER,
        commitment,
        delay,
        recognized: true,
    };
}

/** Three guardians, any two approve: the config the demo account carries. */
const ON_CHAIN: ReachableRecoveryChainConfig = {
    chainId: 84_532,
    status: 'OK',
    deployed: true,
    enrolled: true,
    threshold: 2,
    recoveries: [registered(A), registered(B), registered(C)],
};

const types = (ops: ReturnType<typeof diffRecoveryConfig>) => ops.map((op) => op.opType);

describe('addRecoveryOp and buildAddRecoveryCall', () => {
    const OTHER = '0x5555555555555555555555555555555555555555' as const;
    const METHOD = { commitment: toOwnerBytes('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), delay: 60 };

    it('encode the signature provider, whether the method names it in any case or leaves it out', () => {
        const lower = PROVIDER.toLowerCase() as `0x${string}`;

        expect(addRecoveryOp({ ...METHOD, provider: lower })).toEqual(addRecoveryOp(METHOD));
        expect(buildAddRecoveryCall(ACCOUNT, { ...METHOD, provider: lower })).toEqual(
            buildAddRecoveryCall(ACCOUNT, METHOD)
        );
    });

    it('refuse another provider with -32602, naming the one they accept as wallet_setupRecovery does', () => {
        const refusal = `must be the signature recovery provider ${PROVIDER}`;

        expect(() => addRecoveryOp({ ...METHOD, provider: OTHER })).toThrow(
            expect.objectContaining({ code: -32602, message: expect.stringContaining(refusal) })
        );
        expect(() => buildAddRecoveryCall(ACCOUNT, { ...METHOD, provider: OTHER })).toThrow(
            expect.objectContaining({ code: -32602, message: expect.stringContaining(refusal) })
        );
        expect(() =>
            normalizeSetupRecoveryParams([{ recoveries: [{ ...METHOD, provider: OTHER }], threshold: 1 }])
        ).toThrow(refusal);
    });

    it('take another provider only as the provider of the deployment they encode for, and default to it', () => {
        expect(addRecoveryOp(METHOD, { provider: OTHER })).toEqual(
            addRecoveryOp({ ...METHOD, provider: OTHER }, { provider: OTHER })
        );
        expect(() => addRecoveryOp({ ...METHOD, provider: PROVIDER }, { provider: OTHER })).toThrow(
            expect.objectContaining({ code: -32602, message: expect.stringContaining(OTHER) })
        );
    });
});

describe('diffRecoveryConfig', () => {
    it('emits nothing for the config already on chain', () => {
        const same = { recoveries: [A, B, C].map((commitment) => ({ commitment, delay: 60 })), threshold: 2 };

        expect(diffRecoveryConfig(ON_CHAIN, same)).toEqual([]);
    });

    it('adds a new method in one op', () => {
        const D = toOwnerBytes('0xdddddddddddddddddddddddddddddddddddddddd');
        const more = { recoveries: [A, B, C, D].map((commitment) => ({ commitment, delay: 60 })), threshold: 2 };

        expect(types(diffRecoveryConfig(ON_CHAIN, more))).toEqual([AdminOpType.ADD_RECOVERY]);
    });

    it('sets the threshold before the removals, so no removal drops below it', () => {
        const fewer = { recoveries: [{ commitment: A, delay: 60 }], threshold: 1 };

        expect(types(diffRecoveryConfig(ON_CHAIN, fewer))).toEqual([
            AdminOpType.SET_THRESHOLD,
            AdminOpType.REMOVE_RECOVERY,
            AdminOpType.REMOVE_RECOVERY,
        ]);
    });

    it('changes a delay as a remove and an add of the same commitment, behind a threshold of one', () => {
        const slower = {
            recoveries: [
                { commitment: A, delay: 3_600 },
                { commitment: B, delay: 60 },
                { commitment: C, delay: 60 },
            ],
            threshold: 2,
        };

        const ops = diffRecoveryConfig(ON_CHAIN, slower);

        expect(types(ops)).toEqual([
            AdminOpType.SET_THRESHOLD,
            AdminOpType.REMOVE_RECOVERY,
            AdminOpType.ADD_RECOVERY,
            AdminOpType.SET_THRESHOLD,
        ]);
        expect(ops[2]).toEqual(addRecoveryOp({ commitment: A, delay: 3_600 }));
    });

    it.each([0, 4])('refuses a threshold of %i for three methods with -32602', (threshold) => {
        const config = { recoveries: [A, B, C].map((commitment) => ({ commitment, delay: 60 })), threshold };

        expect(() => diffRecoveryConfig(ON_CHAIN, config)).toThrow(/between 1 and 3/);
        try {
            diffRecoveryConfig(ON_CHAIN, config);
        } catch (err) {
            expect((err as { code?: number }).code).toBe(-32602);
        }
    });
});

describe('planRecoveryChanges', () => {
    // The readable twin of diffRecoveryConfig: what the confirm screen lists is
    // what both doors apply, one entry per op, in the same order.
    it('names each change in the order the ops are signed', () => {
        const D = toOwnerBytes('0xdddddddddddddddddddddddddddddddddddddddd');
        const desired = {
            recoveries: [
                { commitment: A, delay: 3_600 },
                { commitment: B, delay: 60 },
                { commitment: D, delay: 60 },
            ],
            threshold: 1,
        };

        expect(planRecoveryChanges(ON_CHAIN, desired)).toEqual([
            { kind: 'add', method: { commitment: D, delay: 60, provider: PROVIDER } },
            { kind: 'threshold', threshold: 1 },
            { kind: 'remove', recoveryId: registered(A).recoveryId },
            { kind: 'add', method: { commitment: A, delay: 3_600, provider: PROVIDER } },
            { kind: 'threshold', threshold: 1 },
            { kind: 'remove', recoveryId: registered(C).recoveryId },
        ]);
    });

    it('lists one change per op diffRecoveryConfig signs', () => {
        const fewer = { recoveries: [{ commitment: A, delay: 60 }], threshold: 1 };

        expect(planRecoveryChanges(ON_CHAIN, fewer)).toHaveLength(diffRecoveryConfig(ON_CHAIN, fewer).length);
    });

    it('lists nothing for the config already on chain', () => {
        const same = { recoveries: [A, B, C].map((commitment) => ({ commitment, delay: 60 })), threshold: 2 };

        expect(planRecoveryChanges(ON_CHAIN, same)).toEqual([]);
    });

    describe('a method on chain whose provider is not the signature provider', () => {
        const ELSEWHERE = '0x5555555555555555555555555555555555555555' as const;
        const foreign = {
            recoveryId: computeRecoveryId(ACCOUNT, ELSEWHERE, A),
            provider: ELSEWHERE,
            commitment: A,
            delay: 60,
            recognized: false,
        };
        const withForeign = { ...ON_CHAIN, recoveries: [...ON_CHAIN.recoveries, foreign] };

        it('is removed by a change that leaves everything else as it is', () => {
            const same = { recoveries: [A, B, C].map((commitment) => ({ commitment, delay: 60 })), threshold: 2 };

            expect(planRecoveryChanges(withForeign, same)).toEqual([
                { kind: 'remove', recoveryId: foreign.recoveryId },
            ]);
        });

        it('is never added or kept: a desired method naming its provider is refused with -32602', () => {
            const keep = {
                recoveries: [
                    { commitment: A, delay: 60 },
                    { commitment: A, delay: 60, provider: ELSEWHERE },
                ],
                threshold: 1,
            };

            expect(() => planRecoveryChanges(withForeign, keep)).toThrow(
                /recoveries\[1\]\.provider must be the signature recovery provider/
            );
            expect(() => diffRecoveryConfig(ON_CHAIN, keep)).toThrow(/signature recovery provider/);
        });
    });

    it.each([
        ['that is not hex', 'guardian'],
        ['with an odd number of digits', '0xabc'],
        ['of 48 bytes', `0x${'ab'.repeat(48)}`],
    ])('refuses a desired commitment %s, naming the sizes the provider takes', (_, commitment) => {
        const config = { recoveries: [{ commitment: commitment as Hex, delay: 60 }], threshold: 1 };

        expect(() => planRecoveryChanges(ON_CHAIN, config)).toThrow(
            expect.objectContaining({
                code: -32602,
                message: 'recoveries[0].commitment must be a 32-byte padded address or a 64-byte public key',
            })
        );
    });

    it('refuses a desired commitment the provider could never verify, with -32602', () => {
        const dirty = { recoveries: [{ commitment: `0x${'ff'.repeat(32)}` as Hex, delay: 60 }], threshold: 1 };

        expect(() => planRecoveryChanges(ON_CHAIN, dirty)).toThrow(/recoveries\[0\]\.commitment must be an address/);
    });
});

describe('isFirstRecoverySetup', () => {
    it('is a first setup where the manager is not an owner yet', () => {
        expect(isFirstRecoverySetup({ ...ON_CHAIN, enrolled: false, threshold: 1, recoveries: [] })).toBe(true);
    });

    it('is a first setup where the manager is an owner but holds no method', () => {
        expect(isFirstRecoverySetup({ ...ON_CHAIN, threshold: 1, recoveries: [] })).toBe(true);
    });

    it('is an edit where the account holds methods', () => {
        expect(isFirstRecoverySetup(ON_CHAIN)).toBe(false);
    });
});

describe('minimumRecoveryDelay', () => {
    const waits = (...delays: number[]) => delays.map((delay, i) => ({ commitment: [A, B, C][i], delay }));
    const HOUR = 3_600;

    it.each<[name: string, recoveries: ReturnType<typeof waits>, threshold: number, expected: number]>([
        ['one guardian alone', waits(48 * HOUR), 1, 48 * HOUR],
        ['the fastest of two when one approval is enough', waits(72 * HOUR, 24 * HOUR), 1, 24 * HOUR],
        ['the slower of two when both must approve', waits(24 * HOUR, 72 * HOUR), 2, 72 * HOUR],
        ['the threshold-th smallest wait of three', waits(7 * 24 * HOUR, 0, 48 * HOUR), 2, 48 * HOUR],
        ['zero when a guardian with no wait can recover alone', waits(0, 48 * HOUR), 1, 0],
    ])('is %s', (_name, recoveries, threshold, expected) => {
        expect(minimumRecoveryDelay(recoveries, threshold)).toBe(expected);
    });

    it('is null while the list cannot meet the threshold', () => {
        expect(minimumRecoveryDelay(waits(48 * HOUR), 2)).toBeNull();
        expect(minimumRecoveryDelay([], 1)).toBeNull();
    });

    it('is null for a threshold below one', () => {
        expect(minimumRecoveryDelay(waits(48 * HOUR), 0)).toBeNull();
    });

    it('does not reorder the list it is given', () => {
        const recoveries = waits(72 * HOUR, 24 * HOUR);
        minimumRecoveryDelay(recoveries, 1);

        expect(recoveries.map((method) => method.delay)).toEqual([72 * HOUR, 24 * HOUR]);
    });
});

describe('handleGetRecoveryRequest', () => {
    const CONNECTED = '0x2222222222222222222222222222222222222222' as const;
    const CHAIN: RecoveryChainConfig = {
        chainId: 84_532,
        status: 'OK',
        deployed: true,
        enrolled: true,
        threshold: 1,
        recoveries: [],
    };
    const collecting = (n: number): CeremonyListEntry => ({
        ...listed(n),
        chains: [
            {
                chainId: 84_532,
                status: 'COLLECTING',
                executeAt: null,
                requestTxHash: null,
                executeTxHash: null,
                reason: null,
            },
        ],
    });
    const PENDING = collecting(1);
    /** The manager on the config's network holds no request: what each pending request reads there. */
    const NOT_HELD: RecoveryRequestOnChain = { chainId: 84_532, pending: false, executeAt: null };

    beforeEach(() => {
        vi.mocked(restCall).mockReset();
        vi.mocked(restCall).mockImplementation(async (route: string) =>
            route === 'GET_RECOVERY_CONFIG'
                ? ({ chains: [CHAIN] } as never)
                : ({ ceremonies: [PENDING], nextCursor: null } as never)
        );
    });

    function reads() {
        return vi.mocked(restCall).mock.calls.map((call) => [...call]);
    }

    test('Given an address in params, When handled, Then every read is for it: the open requests through the pending filter, the recent ones unfiltered, and the state is composed', async () => {
        const state = await handleGetRecoveryRequest(
            { method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] },
            KEY
        );

        expect(state).toEqual({
            chains: [CHAIN],
            pending: [{ ...PENDING, onChain: [NOT_HELD] }],
            closedWithValidApprovals: [],
            pendingIncomplete: false,
            recentIncomplete: false,
        });
        // The open requests come through the backend's own filter, so how many were ever opened
        // does not decide whether they are read; the recent ones come unfiltered, since one the
        // backend calls failed or cancelled can still be held on chain while its approvals are valid.
        expect(reads()).toEqual([
            ['GET_RECOVERY_CONFIG', 'GET', {}, { 'x-api-key': KEY }, { account: ACCOUNT }],
            ['LIST_CEREMONIES', 'GET', { account: ACCOUNT, pending: 'true' }, { 'x-api-key': KEY }],
            ['LIST_CEREMONIES', 'GET', { account: ACCOUNT }, { 'x-api-key': KEY }],
        ]);
    });

    test('Given a list longer than a page, When handled, Then every page is read', async () => {
        vi.mocked(restCall).mockImplementation((async (route: string, _method: string, query: { before?: string }) => {
            if (route === 'GET_RECOVERY_CONFIG') return { chains: [CHAIN] };
            return query.before === undefined
                ? { ceremonies: [collecting(1)], nextCursor: 'page-1' }
                : { ceremonies: [collecting(2)], nextCursor: null };
        }) as never);

        const state = await handleGetRecoveryRequest(
            { method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] },
            KEY
        );

        expect(state.pending).toEqual([
            { ...collecting(1), onChain: [NOT_HELD] },
            { ...collecting(2), onChain: [NOT_HELD] },
        ]);
    });

    test('Given no address but a connected account, When handled, Then the connected address is injected', async () => {
        await handleGetRecoveryRequest({ method: 'wallet_getRecovery', params: [] }, KEY, CONNECTED);

        expect(reads().map((call) => call[4] ?? call[2])).toEqual([
            { account: CONNECTED },
            { account: CONNECTED, pending: 'true' },
            { account: CONNECTED },
        ]);
    });

    test('Given no params at all and a connected account, When handled, Then the connected account is read', async () => {
        await handleGetRecoveryRequest({ method: 'wallet_getRecovery' }, KEY, CONNECTED);

        expect(reads()[0][4]).toEqual({ account: CONNECTED });
    });

    test('Given an address in params and a connected account, When handled, Then the params win', async () => {
        await handleGetRecoveryRequest(
            { method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] },
            KEY,
            CONNECTED
        );

        expect(reads()[0][4]).toEqual({ account: ACCOUNT });
    });

    // The documented shape is `[{ address }]` or `[]`. An address sent another way is refused
    // rather than dropped, which would read the connected account in its place.
    test.each<[string, unknown]>([
        ['a bare object', { address: ACCOUNT }],
        ['a bare address', ACCOUNT],
        ['an array holding an address', [ACCOUNT]],
        ['an array holding null', [null]],
    ])(
        'Given params as %s, When handled, Then it rejects with invalid params and nothing is read',
        async (_, params) => {
            await expect(
                handleGetRecoveryRequest({ method: 'wallet_getRecovery', params } as never, KEY, CONNECTED)
            ).rejects.toMatchObject({
                code: -32602,
                message: 'wallet_getRecovery: expected a single object parameter',
            });

            expect(restCall).not.toHaveBeenCalled();
        }
    );

    test('Given no address and no connected account, When handled, Then it rejects with invalid params and nothing is read', async () => {
        await expect(handleGetRecoveryRequest({ method: 'wallet_getRecovery', params: [] }, KEY)).rejects.toMatchObject(
            { code: -32602, message: expect.stringContaining('address') }
        );

        expect(restCall).not.toHaveBeenCalled();
    });

    test('Given a malformed address, When handled, Then the refusal names the field', async () => {
        await expect(
            handleGetRecoveryRequest({ method: 'wallet_getRecovery', params: [{ address: '0xabc' }] }, KEY)
        ).rejects.toMatchObject({ message: 'wallet_getRecovery: address must be a 20-byte hex address' });
    });

    test('Given a malformed address, When handled, Then it rejects before anything is read', async () => {
        await expect(
            handleGetRecoveryRequest({ method: 'wallet_getRecovery', params: [{ address: '0xabc' }] }, KEY, CONNECTED)
        ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('address') });

        expect(restCall).not.toHaveBeenCalled();
    });
});

describe('recoveryCancelNetworks', () => {
    const EXECUTE_AT = '2026-11-02T00:00:00.000Z';
    const network = (chainId: number, status: CeremonyChain['status'], executeAt: string | null = null) => ({
        chainId,
        status,
        executeAt,
        requestTxHash: null,
        executeTxHash: null,
        reason: null,
    });
    const on = (chainId: number, deployed = true): RecoveryChainConfig => ({
        chainId,
        status: 'OK',
        deployed,
        enrolled: deployed,
        threshold: 1,
        recoveries: [],
    });
    const held = (chainId: number): RecoveryRequestOnChain => ({ chainId, pending: true, executeAt: EXECUTE_AT });
    const gone = (chainId: number): RecoveryRequestOnChain => ({ chainId, pending: false, executeAt: null });
    const unread = (chainId: number): RecoveryRequestOnChain => ({ chainId, pending: null, executeAt: null });

    it('includes a network where the request waits and the key owns the account, and says why each other is left out', () => {
        const ceremony = {
            chains: [
                network(1, 'REQUESTED', EXECUTE_AT),
                network(10, 'REQUESTED', EXECUTE_AT),
                network(8453, 'REQUESTED', EXECUTE_AT),
                network(42_161, 'EXECUTED'),
                network(137, 'DISABLED', EXECUTE_AT),
            ],
        };
        const onChain = [held(1), held(10), held(8453), gone(42_161), held(137)];
        const configs = [on(1), on(10), on(8453), on(42_161)];

        expect(recoveryCancelOwnershipChainIds(ceremony, onChain, configs)).toEqual([1, 10, 8453]);
        expect(
            recoveryCancelNetworks(
                ceremony,
                onChain,
                configs,
                new Map([
                    [1, true],
                    [10, false],
                    [8453, null],
                ])
            )
        ).toEqual([
            { chainId: 1, status: 'cancel-requested' },
            { chainId: 10, status: 'skipped', reason: 'not-owner' },
            { chainId: 8453, status: 'skipped', reason: 'unreachable' },
            { chainId: 42_161, status: 'skipped', reason: 'nothing-to-cancel' },
            { chainId: 137, status: 'skipped', reason: 'switched-off' },
        ]);
    });

    it('never includes a network whose ownership was not read', () => {
        const ceremony = { chains: [network(1, 'REQUESTED', EXECUTE_AT)] };

        expect(recoveryCancelNetworks(ceremony, [held(1)], [on(1)], new Map())).toEqual([
            { chainId: 1, status: 'skipped', reason: 'unreachable' },
        ]);
    });

    it('never takes a network it could not read on chain as having nothing to cancel', () => {
        const ceremony = { chains: [network(1, 'FAILED'), network(10, 'REQUESTED', EXECUTE_AT)] };

        expect(recoveryCancelOwnershipChainIds(ceremony, [unread(1), unread(10)], [on(1), on(10)])).toEqual([10]);
        expect(
            recoveryCancelNetworks(ceremony, [unread(1), unread(10)], [on(1), on(10)], new Map([[10, true]]))
        ).toEqual([
            { chainId: 1, status: 'skipped', reason: 'unreachable' },
            { chainId: 10, status: 'cancel-requested' },
        ]);
    });

    it('leaves out a network where the account has no code, as one where the key owns nothing, without reading it', () => {
        const ceremony = { chains: [network(1, 'PENDING')] };

        expect(recoveryCancelOwnershipChainIds(ceremony, [gone(1)], [on(1, false)])).toEqual([]);
        expect(recoveryCancelNetworks(ceremony, [gone(1)], [on(1, false)], new Map())).toEqual([
            { chainId: 1, status: 'skipped', reason: 'not-owner' },
        ]);
    });

    // A network the config read could not reach.
    const unreached = (chainId: number): RecoveryChainConfig => ({
        chainId,
        status: 'UNREACHABLE',
        deployed: null,
        enrolled: null,
        threshold: null,
        recoveries: null,
    });

    it.each<[label: string, chain: CeremonyChain, onChain: RecoveryRequestOnChain[], expected: unknown]>([
        [
            'a cancel that did not land, before the request landed, though the manager holds nothing yet',
            network(1, 'CANCEL_NOT_DELIVERED'),
            [gone(1)],
            { chainId: 1, status: 'cancel-requested' },
        ],
        [
            'a cancel that did not land, after the request landed and left the manager',
            network(1, 'CANCEL_NOT_DELIVERED', EXECUTE_AT),
            [gone(1)],
            { chainId: 1, status: 'skipped', reason: 'nothing-to-cancel' },
        ],
        [
            'a request held while recovery is switched off there, before it landed',
            network(1, 'DISABLED'),
            [gone(1)],
            { chainId: 1, status: 'skipped', reason: 'switched-off' },
        ],
        [
            'a request switched off there after it landed and left the manager',
            network(1, 'DISABLED', EXECUTE_AT),
            [gone(1)],
            { chainId: 1, status: 'skipped', reason: 'nothing-to-cancel' },
        ],
        [
            'a request whose job is in flight, though the manager holds nothing yet',
            network(1, 'PENDING'),
            [gone(1)],
            { chainId: 1, status: 'cancel-requested' },
        ],
        [
            'a request whose job is in flight, on a network the chain read did not reach',
            network(1, 'PENDING'),
            [unread(1)],
            { chainId: 1, status: 'cancel-requested' },
        ],
        [
            'a cancel that did not land, on a network the chain read did not reach',
            network(1, 'CANCEL_NOT_DELIVERED'),
            [unread(1)],
            { chainId: 1, status: 'cancel-requested' },
        ],
        [
            'a request switched off there, on a network the chain read did not reach',
            network(1, 'DISABLED'),
            [unread(1)],
            { chainId: 1, status: 'skipped', reason: 'switched-off' },
        ],
        [
            'a request still collecting approvals, on a network the chain read did not reach',
            network(1, 'COLLECTING'),
            [unread(1)],
            { chainId: 1, status: 'skipped', reason: 'unreachable' },
        ],
        [
            'a request waiting out its delay, with no chain read for the network at all',
            network(1, 'REQUESTED', EXECUTE_AT),
            [],
            { chainId: 1, status: 'cancel-requested' },
        ],
        [
            'a request still collecting approvals, with no chain read for the network at all',
            network(1, 'COLLECTING'),
            [],
            { chainId: 1, status: 'skipped', reason: 'unreachable' },
        ],
    ])('decides %s', (_, chain, onChain, expected) => {
        const ceremony = { chains: [chain] };

        expect(recoveryCancelNetworks(ceremony, onChain, [on(1)], new Map([[1, true]]))).toEqual([expected]);
    });

    it('leaves out a network the config read could not reach, and one it does not list, whatever the chain says', () => {
        const ceremony = { chains: [network(1, 'REQUESTED', EXECUTE_AT), network(10, 'REQUESTED', EXECUTE_AT)] };
        const owned = new Map([
            [1, true],
            [10, true],
        ]);

        expect(recoveryCancelOwnershipChainIds(ceremony, [held(1), held(10)], [unreached(1)])).toEqual([]);
        expect(recoveryCancelNetworks(ceremony, [held(1), held(10)], [unreached(1)], owned)).toEqual([
            { chainId: 1, status: 'skipped', reason: 'unreachable' },
            { chainId: 10, status: 'skipped', reason: 'switched-off' },
        ]);
    });

    it('matches the config of each network by chain id, whatever order the config read lists them in', () => {
        const ceremony = { chains: [network(1, 'REQUESTED', EXECUTE_AT), network(10, 'REQUESTED', EXECUTE_AT)] };

        expect(recoveryCancelOwnershipChainIds(ceremony, [held(1), held(10)], [unreached(10), on(1)])).toEqual([1]);
    });

    it('matches the request on each network by chain id, whatever order the reads come in', () => {
        const ceremony = { chains: [network(1, 'REQUESTED', EXECUTE_AT), network(10, 'EXECUTED')] };

        expect(recoveryCancelNetworks(ceremony, [gone(10), held(1)], [on(10), on(1)], new Map([[1, true]]))).toEqual([
            { chainId: 1, status: 'cancel-requested' },
            { chainId: 10, status: 'skipped', reason: 'nothing-to-cancel' },
        ]);
    });
});

/** Every input that must be refused before a signing window opens. */
const REJECTED_IDS: [name: string, id: unknown][] = [
    ['missing', undefined],
    ['null', null],
    ['empty string', ''],
    ['bare 0x', '0x'],
    ['too short', `0x${'ab'.repeat(31)}`],
    ['too long', `0x${'ab'.repeat(33)}`],
    ['no 0x prefix', 'ab'.repeat(32)],
    ['non-hex characters', `0x${'zz'.repeat(32)}`],
    ['a number', 1],
    ['an object', {}],
    // A BigInt must not crash the validator itself: a message that interpolated
    // JSON.stringify(value) would throw on one, and `request` is in-process, so
    // the dapp would see that TypeError instead of -32602.
    ['a bigint', 1n],
];

describe('normalizeCancelRecoveryParams', () => {
    it('accepts a 32-byte request id and passes the capabilities through', () => {
        expect(normalizeCancelRecoveryParams([{ requestId: ID, capabilities: { foo: 1 } }])).toEqual({
            requestId: ID,
            capabilities: { foo: 1 },
        });
    });

    it('leaves capabilities undefined when the dapp omits them', () => {
        expect(normalizeCancelRecoveryParams([{ requestId: ID }])).toEqual({
            requestId: ID,
            capabilities: undefined,
        });
    });

    it('accepts a lowercase, non-checksummed request id', () => {
        const lower = `0x${'AB'.repeat(32)}`.toLowerCase();
        expect(normalizeCancelRecoveryParams([{ requestId: lower }]).requestId).toBe(lower);
    });

    // The veto is about one ceremony, so a request that names no usable request
    // id cannot succeed and must never open a dialog over nothing.
    it.each(REJECTED_IDS)('rejects a request id that is %s with -32602', (_name, requestId) => {
        expect(() => normalizeCancelRecoveryParams([{ requestId }])).toThrow(/must be a 32-byte hex value/);
        try {
            normalizeCancelRecoveryParams([{ requestId }]);
        } catch (err) {
            expect((err as { code?: number }).code).toBe(-32602);
        }
    });

    it('names the field it refuses', () => {
        expect(() => normalizeCancelRecoveryParams([{ requestId: '0x' }])).toThrow(
            'wallet_cancelRecovery: requestId must be a 32-byte hex value'
        );
    });

    it('rejects a malformed envelope', () => {
        for (const params of [undefined, null, [], [null], ['0x'], {}]) {
            expect(() => normalizeCancelRecoveryParams(params)).toThrow(/expected a single object parameter/);
        }
    });
});

describe('normalizeStartRecoveryParams', () => {
    // The account is optional: without one, the screen asks which account to recover.
    it.each([
        ['no params', undefined],
        ['an empty params list', []],
        ['an empty object', [{}]],
        ['a null account', [{ account: null }]],
    ])('accepts %s as naming no account', (_name, params) => {
        expect(normalizeStartRecoveryParams(params)).toEqual({});
    });

    it('checksums the account the app names', () => {
        const lower = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';
        expect(normalizeStartRecoveryParams([{ account: lower }])).toEqual({
            account: '0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD',
        });
    });

    it('does not read keys other than the account', () => {
        expect(normalizeStartRecoveryParams([{ account: ACCOUNT, approveUrl: 'https://evil.example' }])).toEqual({
            account: ACCOUNT,
        });
    });

    it.each([
        ['truncated', '0xabc'],
        ['not hex', `0x${'zz'.repeat(20)}`],
        ['a number', 1],
        ['an empty string', ''],
    ])('rejects an account that is %s with -32602', (_name, account) => {
        expect(() => normalizeStartRecoveryParams([{ account }])).toThrow(/wallet_startRecovery: account/);
        try {
            normalizeStartRecoveryParams([{ account }]);
        } catch (err) {
            expect((err as { code?: number }).code).toBe(-32602);
        }
    });

    it('rejects a malformed envelope', () => {
        for (const params of [null, [null], ['0x'], {}]) {
            expect(() => normalizeStartRecoveryParams(params)).toThrow(/expected a single object parameter/);
        }
    });
});

describe('normalizeRecoveryRequestParams', () => {
    const METHODS = ['wallet_approveRecovery', 'wallet_getRecoveryStatus'] as const;

    it.each(METHODS)('%s: accepts a 32-byte request id and reads nothing else', (method) => {
        expect(normalizeRecoveryRequestParams([{ requestId: ID, capabilities: { foo: 1 } }], method)).toEqual({
            requestId: ID,
        });
    });

    // Both are about one ceremony, so a request that names no usable request id
    // cannot succeed: no screen opens and nothing is read for it.
    describe.each(METHODS)('%s', (method) => {
        it.each(REJECTED_IDS)('rejects a request id that is %s with -32602', (_name, requestId) => {
            expect(() => normalizeRecoveryRequestParams([{ requestId }], method)).toThrow(
                `${method}: requestId must be a 32-byte hex value`
            );
            try {
                normalizeRecoveryRequestParams([{ requestId }], method);
            } catch (err) {
                expect((err as { code?: number }).code).toBe(-32602);
            }
        });

        it('rejects a malformed envelope', () => {
            for (const params of [undefined, null, [], [null], ['0x'], {}]) {
                expect(() => normalizeRecoveryRequestParams(params, method)).toThrow(
                    /expected a single object parameter/
                );
            }
        });
    });
});

describe('handleGetRecoveryStatusRequest', () => {
    const CEREMONY = { requestId: ID, account: ACCOUNT, subject: SUBJECT, collected: 1, threshold: 2 };

    beforeEach(() => {
        vi.mocked(restCall).mockReset();
        vi.mocked(restCall).mockResolvedValue(CEREMONY as never);
    });

    test('Given a request id, When handled, Then the ceremony it names is read with the key and returned', async () => {
        const result = await handleGetRecoveryStatusRequest(
            { method: 'wallet_getRecoveryStatus', params: [{ requestId: ID }] },
            KEY
        );

        expect(result).toEqual(CEREMONY);
        expect(vi.mocked(restCall).mock.calls).toEqual([
            ['GET_CEREMONY', 'GET', {}, { 'x-api-key': KEY }, { requestId: ID }],
        ]);
    });

    test('Given a malformed request id, When handled, Then it rejects before anything is read', async () => {
        await expect(
            handleGetRecoveryStatusRequest({ method: 'wallet_getRecoveryStatus', params: [{ requestId: '0xab' }] }, KEY)
        ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('requestId') });

        expect(restCall).not.toHaveBeenCalled();
    });
});

const GUARDIAN = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as const;
const PADDED_GUARDIAN = `0x${'00'.repeat(12)}${GUARDIAN.slice(2)}` as const;
const PADDED_OTHER = `0x${'00'.repeat(12)}${'44'.repeat(20)}` as const;
const OTHER_PROVIDER = '0x5555555555555555555555555555555555555555' as const;
/** The P-256 generator point: the public key of private key 1, a key the provider can verify. */
const PASSKEY =
    '0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5' as const;

/** A valid proposed method, with overrides for the field under test. */
function method(overrides: Record<string, unknown> = {}) {
    return { commitment: GUARDIAN, delay: 60, ...overrides };
}

describe('normalizeSetupRecoveryParams', () => {
    // The screen only displays and approves, as for permissions: the dApp passes the whole end
    // state, so a request without it has nothing to show and is refused before any screen opens.
    it.each([
        ['no params', undefined],
        ['null params', null],
        ['an empty list', []],
        ['a null entry', [null]],
        ['an empty object', [{}]],
    ])('refuses %s with -32602: there is nothing to show', (_name, params) => {
        expect(() => normalizeSetupRecoveryParams(params)).toThrow();
        try {
            normalizeSetupRecoveryParams(params);
        } catch (err) {
            expect((err as { code?: number }).code).toBe(-32602);
        }
    });

    it('passes a proposal through, padding an address commitment to the 32 bytes the provider compares', () => {
        const capabilities = { paymasterService: { url: 'https://pm.example' } };

        expect(
            normalizeSetupRecoveryParams([
                {
                    recoveries: [
                        { commitment: GUARDIAN, delay: 172_800 },
                        { commitment: PASSKEY, delay: 0 },
                        { commitment: PADDED_OTHER, delay: 60, provider: PROVIDER },
                    ],
                    threshold: 2,
                    capabilities,
                },
            ])
        ).toEqual({
            recoveries: [
                { commitment: PADDED_GUARDIAN, delay: 172_800 },
                { commitment: PASSKEY, delay: 0 },
                { commitment: PADDED_OTHER, delay: 60, provider: PROVIDER },
            ],
            threshold: 2,
            capabilities,
        });
    });

    it('accepts a threshold equal to the number of methods proposed', () => {
        const params = [{ recoveries: [method(), method({ commitment: PASSKEY })], threshold: 2 }];
        expect(normalizeSetupRecoveryParams(params).threshold).toBe(2);
    });

    it('accepts the longest delay the manager stores, a uint32', () => {
        const params = [{ recoveries: [method({ delay: 2 ** 32 - 1 })], threshold: 1 }];
        expect(normalizeSetupRecoveryParams(params).recoveries[0].delay).toBe(2 ** 32 - 1);
    });

    it('accepts the signature provider named in any case', () => {
        const params = [{ recoveries: [method({ provider: PROVIDER.toLowerCase() })], threshold: 1 }];
        expect(normalizeSetupRecoveryParams(params).recoveries).toHaveLength(1);
    });

    it('does not read keys that are not part of the proposal', () => {
        const normalized = normalizeSetupRecoveryParams([
            { recoveries: [method()], threshold: 1, address: ACCOUNT, chainId: '0x1', editable: false },
        ]);

        expect(normalized).not.toHaveProperty('address');
        expect(normalized).not.toHaveProperty('chainId');
        expect(normalized).not.toHaveProperty('editable');
    });

    it.each<[name: string, params: unknown, reason: RegExp]>([
        ['an envelope that is not a list', {}, /expected a single object parameter/],
        ['an entry that is not an object', ['0x'], /expected a single object parameter/],
        ['recoveries that is not a list', [{ recoveries: 'nope' }], /recoveries must be an array/],
        ['an empty recoveries list', [{ recoveries: [] }], /recoveries must not be empty/],
        ['a method that is not an object', [{ recoveries: [1] }], /recoveries\[0\] must be an object/],
        ['a missing commitment', [{ recoveries: [method({ commitment: undefined })] }], /commitment must be/],
        [
            'a commitment of 19 bytes',
            [{ recoveries: [method({ commitment: `0x${'ab'.repeat(19)}` })] }],
            /commitment must be/,
        ],
        [
            'a commitment of 21 bytes',
            [{ recoveries: [method({ commitment: `0x${'ab'.repeat(21)}` })] }],
            /commitment must be/,
        ],
        [
            'a commitment of 33 bytes',
            [{ recoveries: [method({ commitment: `0x${'ab'.repeat(33)}` })] }],
            /commitment must be/,
        ],
        [
            'a commitment of 65 bytes',
            [{ recoveries: [method({ commitment: `0x${'ab'.repeat(65)}` })] }],
            /commitment must be/,
        ],
        [
            'a commitment that is not hex',
            [{ recoveries: [method({ commitment: `0x${'zz'.repeat(20)}` })] }],
            /commitment must be/,
        ],
        ['a commitment that is a number', [{ recoveries: [method({ commitment: 1 })] }], /commitment must be/],
        ['a missing delay', [{ recoveries: [method({ delay: undefined })] }], /delay must be/],
        ['a negative delay', [{ recoveries: [method({ delay: -1 })] }], /delay must be/],
        ['a fractional delay', [{ recoveries: [method({ delay: 1.5 })] }], /delay must be/],
        ['a delay that is a string', [{ recoveries: [method({ delay: '60' })] }], /delay must be/],
        ['a delay that is a bigint', [{ recoveries: [method({ delay: 60n })] }], /delay must be/],
        ['a delay above uint32', [{ recoveries: [method({ delay: 2 ** 32 })] }], /delay must be/],
        [
            'a provider that is not an address',
            [{ recoveries: [method({ provider: '0xabc' })] }],
            /provider must be a 20-byte hex address/,
        ],
        // The manager takes any contract as a provider; one that accepts any proof would let
        // whoever proposed it recover the account.
        [
            'a provider other than the signature provider',
            [{ recoveries: [method({ provider: OTHER_PROVIDER })], threshold: 1 }],
            /recoveries\[0\]\.provider must be the signature recovery provider/,
        ],
        // The provider reads a 32-byte commitment as a whole word and needs it to fit an address.
        [
            'a 32-byte commitment whose upper 12 bytes are not zero',
            [{ recoveries: [method({ commitment: `0x${'01'}${'00'.repeat(11)}${'ab'.repeat(20)}` })], threshold: 1 }],
            /commitment must be an address padded with 12 zero bytes/,
        ],
        [
            'the zero address as 20 bytes',
            [{ recoveries: [method({ commitment: `0x${'00'.repeat(20)}` })], threshold: 1 }],
            /commitment must not be the zero address/,
        ],
        [
            'the zero address padded to 32 bytes',
            [{ recoveries: [method({ commitment: `0x${'00'.repeat(32)}` })], threshold: 1 }],
            /commitment must not be the zero address/,
        ],
        [
            'an all-zero 64-byte public key',
            [{ recoveries: [method({ commitment: `0x${'00'.repeat(64)}` })], threshold: 1 }],
            /commitment must not be an all-zero public key/,
        ],
        [
            'a 64-byte value that is not a point on P-256',
            [{ recoveries: [method({ commitment: SUBJECT })], threshold: 1 }],
            /commitment must be a public key on the P-256 curve/,
        ],
        [
            'a commitment of an odd number of hex digits',
            [{ recoveries: [method({ commitment: `0x${'ab'.repeat(32)}a` })], threshold: 1 }],
            /commitment must be/,
        ],
        ['the same method twice', [{ recoveries: [method(), method()] }], /recoveries\[1\] repeats an earlier method/],
        [
            'the same method spelled padded',
            [{ recoveries: [method(), method({ commitment: PADDED_GUARDIAN })] }],
            /repeats an earlier method/,
        ],
        [
            'the same method in another case',
            [{ recoveries: [method(), method({ commitment: `0x${GUARDIAN.slice(2).toUpperCase()}` })] }],
            /repeats an earlier method/,
        ],
        [
            'the same method with the default provider made explicit',
            [{ recoveries: [method(), method({ provider: PROVIDER })] }],
            /repeats an earlier method/,
        ],
        ['missing recoveries', [{ threshold: 1 }], /recoveries is required/],
        ['null recoveries', [{ recoveries: null, threshold: 1 }], /recoveries is required/],
        ['a missing threshold', [{ recoveries: [method()] }], /threshold is required/],
        ['a null threshold', [{ recoveries: [method()], threshold: null }], /threshold is required/],
        ['a threshold of zero', [{ recoveries: [method()], threshold: 0 }], /threshold must be a positive integer/],
        ['a negative threshold', [{ recoveries: [method()], threshold: -1 }], /threshold must be a positive integer/],
        [
            'a fractional threshold',
            [{ recoveries: [method()], threshold: 1.5 }],
            /threshold must be a positive integer/,
        ],
        [
            'a threshold that is a string',
            [{ recoveries: [method()], threshold: '1' }],
            /threshold must be a positive integer/,
        ],
        [
            'a threshold above the methods proposed',
            [{ recoveries: [method()], threshold: 2 }],
            /threshold 2 exceeds the 1 recovery methods proposed/,
        ],
    ])('rejects %s with -32602', (_name, params, reason) => {
        expect(() => normalizeSetupRecoveryParams(params)).toThrow(reason);
        try {
            normalizeSetupRecoveryParams(params);
        } catch (err) {
            expect((err as { code?: number }).code).toBe(-32602);
        }
    });

    it('refuses a second method that differs from the first only by naming another provider', () => {
        const params = [{ recoveries: [method(), method({ provider: OTHER_PROVIDER })], threshold: 1 }];
        expect(() => normalizeSetupRecoveryParams(params)).toThrow(
            /recoveries\[1\]\.provider must be the signature recovery provider/
        );
    });
});

describe('approveRecovery', () => {
    // anvil's third and fourth default keys
    const GUARDIAN = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
    const STRANGER = privateKeyToAccount('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6');
    const SALT = `0x${'22'.repeat(32)}` as const;
    const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
    const OTHER_GUARDIAN = toOwnerBytes('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    function guardian(commitment: Hex, provider: Hex = PROVIDER) {
        return {
            recoveryId: computeRecoveryId(ACCOUNT, provider, commitment),
            provider,
            commitment,
            delay: 60,
            recognized: provider === PROVIDER,
            approvedAt: null,
        };
    }

    let ceremony: Ceremony;

    // Half a day into the ceremony below, which expires a day after it opened.
    const NOW = new Date('2029-12-31T12:00:00.000Z');

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(NOW);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    beforeEach(() => {
        ceremony = {
            requestId: REQUEST_ID,
            account: ACCOUNT,
            subject: SUBJECT,
            salt: SALT,
            expiry: '2030-01-01T00:00:00.000Z',
            createdAt: '2029-12-31T00:00:00.000Z',
            configChainId: 84_532,
            threshold: 2,
            collected: 0,
            guardians: [guardian(OTHER_GUARDIAN), guardian(toOwnerBytes(GUARDIAN.address))],
            chains: [],
        };
        vi.mocked(restCall).mockReset();
        vi.mocked(restCall).mockImplementation((async (route: string) => {
            if (route === 'GET_CEREMONY') return ceremony;
            if (route === 'APPROVE_CEREMONY') return { collected: 1, threshold: 2, queued: false };
            throw new Error(`unexpected route ${route}`);
        }) as never);
    });

    /** The approval posted to the backend, if any. */
    function posted() {
        const call = vi.mocked(restCall).mock.calls.find(([route]) => route === 'APPROVE_CEREMONY');
        return call && { body: call[2] as { recoveryId: Hex; proof: Hex }, pathParams: call[4] };
    }

    /** A signer that records whether it was asked to sign. */
    function spied(account: typeof GUARDIAN) {
        return { address: account.address, signTypedData: vi.fn(account.signTypedData) };
    }

    it('signs the ceremony the backend holds, as its guardian, and posts the proof under the request id', async () => {
        const approval = await approveRecovery({ requestId: REQUEST_ID, signer: GUARDIAN, apiKey: KEY });

        expect(approval).toEqual({ collected: 1, threshold: 2, queued: false });
        const approved = posted();
        expect(approved?.pathParams).toEqual({ requestId: REQUEST_ID });
        expect(approved?.body.recoveryId).toBe(computeRecoveryId(ACCOUNT, PROVIDER, toOwnerBytes(GUARDIAN.address)));
        const signer = await recoverTypedDataAddress({
            ...recoverTypedData({ account: ACCOUNT, subject: SUBJECT, salt: SALT, expiry: ceremony.expiry }),
            signature: approved?.body.proof ?? '0x',
        });
        expect(signer).toBe(GUARDIAN.address);
    });

    it('reads the ceremony with the api key', async () => {
        await approveRecovery({ requestId: REQUEST_ID, signer: GUARDIAN, apiKey: KEY });

        expect(vi.mocked(restCall).mock.calls[0]).toEqual([
            'GET_CEREMONY',
            'GET',
            {},
            { 'x-api-key': KEY },
            { requestId: REQUEST_ID },
        ]);
    });

    it.each([
        ['a signer that is no guardian', () => spied(STRANGER), () => undefined],
        [
            'a guardian whose method uses another provider',
            () => spied(GUARDIAN),
            () => {
                ceremony.guardians = [guardian(toOwnerBytes(GUARDIAN.address), OTHER_PROVIDER)];
            },
        ],
    ])('refuses %s before anything is signed or posted', async (_, signer, arrange) => {
        arrange();
        const guardianSigner = signer();

        await expect(approveRecovery({ requestId: REQUEST_ID, signer: guardianSigner })).rejects.toMatchObject({
            code: -32602,
        });

        expect(guardianSigner.signTypedData).not.toHaveBeenCalled();
        expect(posted()).toBeUndefined();
    });

    it('tells a signer that is no guardian which request it is not a guardian of', async () => {
        await expect(approveRecovery({ requestId: REQUEST_ID, signer: STRANGER })).rejects.toMatchObject({
            code: -32602,
            message: `This signer is not a guardian of recovery request ${REQUEST_ID}`,
        });
    });

    it('refuses when the network its guardians are read from did not answer, before anything is signed or posted', async () => {
        ceremony = { ...ceremony, threshold: null, collected: null, guardians: null };
        const signer = spied(GUARDIAN);

        await expect(approveRecovery({ requestId: REQUEST_ID, signer })).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('chain 84532 did not answer'),
        });

        expect(signer.signTypedData).not.toHaveBeenCalled();
        expect(posted()).toBeUndefined();
    });

    it.each([
        ['a salt its id does not hash from', { salt: `0x${'33'.repeat(32)}` as Hex }],
        ['a subject its id does not hash from', { subject: `0x${'55'.repeat(64)}` as Hex }],
        ['another request id', { requestId: `0x${'ee'.repeat(32)}` as Hex }],
    ])('refuses a ceremony that comes back with %s, before anything is signed', async (_, change) => {
        ceremony = { ...ceremony, ...change };
        const signer = spied(GUARDIAN);

        await expect(approveRecovery({ requestId: REQUEST_ID, signer })).rejects.toMatchObject({ code: -32602 });

        expect(signer.signTypedData).not.toHaveBeenCalled();
        expect(posted()).toBeUndefined();
    });

    describe('with the ceremony the guardian was shown', () => {
        it('signs that ceremony and reads nothing from the backend', async () => {
            const shown = { ...ceremony };
            ceremony = { ...ceremony, expiry: '2030-01-02T00:00:00.000Z' };

            await approveRecovery({ requestId: REQUEST_ID, signer: GUARDIAN, apiKey: KEY, ceremony: shown });

            expect(vi.mocked(restCall).mock.calls.map(([route]) => route)).toEqual(['APPROVE_CEREMONY']);
            const signer = await recoverTypedDataAddress({
                ...recoverTypedData({ account: ACCOUNT, subject: SUBJECT, salt: SALT, expiry: shown.expiry }),
                signature: posted()?.body.proof ?? '0x',
            });
            expect(signer).toBe(GUARDIAN.address);
        });

        it.each([
            ['a salt its id does not hash from', { salt: `0x${'33'.repeat(32)}` as Hex }],
            ['a subject its id does not hash from', { subject: `0x${'55'.repeat(64)}` as Hex }],
            ['an account its id does not hash from', { account: '0x2222222222222222222222222222222222222222' as Hex }],
            ['another request id', { requestId: `0x${'ee'.repeat(32)}` as Hex }],
        ])('refuses one with %s, before anything is signed or read', async (_, change) => {
            const signer = spied(GUARDIAN);

            await expect(
                approveRecovery({ requestId: REQUEST_ID, signer, ceremony: { ...ceremony, ...change } })
            ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('does not match') });

            expect(signer.signTypedData).not.toHaveBeenCalled();
            expect(restCall).not.toHaveBeenCalled();
        });
    });

    describe('the expiry it signs', () => {
        const DAY = 86_400_000;

        it.each<[name: string, expiry: string]>([
            ['has passed', '2029-12-31T11:59:59.000Z'],
            ['is now', NOW.toISOString()],
        ])('refuses one that %s, with -32602, before anything is signed', async (_, expiry) => {
            ceremony = { ...ceremony, expiry };
            const signer = spied(GUARDIAN);

            await expect(approveRecovery({ requestId: REQUEST_ID, signer })).rejects.toMatchObject({
                code: -32602,
                message: expect.stringContaining('can no longer be approved'),
            });

            expect(signer.signTypedData).not.toHaveBeenCalled();
            expect(posted()).toBeUndefined();
        });

        it.each<[name: string, expiry: string]>([
            ['a year ahead', new Date(NOW.getTime() + 365 * DAY).toISOString()],
            ['a second past 31 days ahead', new Date(NOW.getTime() + 31 * DAY + 1_000).toISOString()],
        ])('refuses one %s, with -32602, before anything is signed', async (_, expiry) => {
            ceremony = { ...ceremony, expiry };
            const signer = spied(GUARDIAN);

            await expect(approveRecovery({ requestId: REQUEST_ID, signer })).rejects.toMatchObject({
                code: -32602,
                message: expect.stringContaining('more than 31 days ahead'),
            });

            expect(signer.signTypedData).not.toHaveBeenCalled();
        });

        it('refuses one a year ahead in the ceremony the guardian was shown too', async () => {
            const signer = spied(GUARDIAN);
            const shown = { ...ceremony, expiry: new Date(NOW.getTime() + 365 * DAY).toISOString() };

            await expect(approveRecovery({ requestId: REQUEST_ID, signer, ceremony: shown })).rejects.toMatchObject({
                code: -32602,
            });

            expect(signer.signTypedData).not.toHaveBeenCalled();
        });

        it('refuses one that is not a date', async () => {
            ceremony = { ...ceremony, expiry: 'soon' };
            const signer = spied(GUARDIAN);

            await expect(approveRecovery({ requestId: REQUEST_ID, signer })).rejects.toMatchObject({
                code: -32602,
                message: expect.stringContaining('no valid expiry'),
            });
            expect(signer.signTypedData).not.toHaveBeenCalled();
        });

        it('signs one exactly 31 days ahead, the most a 30-day ceremony can show', async () => {
            ceremony = { ...ceremony, expiry: new Date(NOW.getTime() + 31 * DAY).toISOString() };

            await expect(approveRecovery({ requestId: REQUEST_ID, signer: GUARDIAN })).resolves.toEqual({
                collected: 1,
                threshold: 2,
                queued: false,
            });
        });
    });
});

/**
 * The request code, computed apart from the implementation: the hash read as
 * one 256-bit number, its top 30 bits taken by a shift, then five bits per
 * symbol of Crockford base32.
 */
function expectedRequestCode(requestId: Hex): string {
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    const top = BigInt(keccak256(requestId)) >> 226n;
    let symbols = '';
    for (let shift = 25n; shift >= 0n; shift -= 5n) symbols += alphabet[Number((top >> shift) & 31n)];
    return `${symbols.slice(0, 3)}-${symbols.slice(3)}`;
}

describe('recoveryRequestCode', () => {
    it.each<[requestId: Hex, code: string]>([
        // keccak256 begins 0x290decd9: 00101 00100 00110 11110 11001 10110
        [`0x${'00'.repeat(32)}`, '546-YSP'],
        [`0x${'00'.repeat(31)}01`, 'P47-2TM'],
        [`0x${'ab'.repeat(32)}`, 'FMX-612'],
        [`0x${'cd'.repeat(32)}`, '3RR-PZM'],
        [`0x${'ff'.repeat(32)}`, 'N72-R81'],
    ])('gives %s the code %s', (requestId, code) => {
        expect(expectedRequestCode(requestId)).toBe(code);
        expect(recoveryRequestCode(requestId)).toBe(code);
    });

    it('gives the same code for a request id in either case', () => {
        const id = `0x${'ab'.repeat(32)}` as Hex;
        expect(recoveryRequestCode(id.toUpperCase().replace('0X', '0x') as Hex)).toBe(recoveryRequestCode(id));
    });

    it.each([
        ['31 bytes', `0x${'ab'.repeat(31)}`],
        ['33 bytes', `0x${'ab'.repeat(33)}`],
        ['an odd number of digits', `0x${'ab'.repeat(31)}abc`],
        ['not hex', `0x${'zz'.repeat(32)}`],
        ['other characters before it', `id:0x${'ab'.repeat(32)}`],
    ])('refuses a request id of %s with -32602', (_, requestId) => {
        expect(() => recoveryRequestCode(requestId as Hex)).toThrow(/32 bytes of hex/);
    });
});

describe('assertCeremonyForRequest', () => {
    const SALT = `0x${'22'.repeat(32)}` as const;
    const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
    const fetched = { requestId: REQUEST_ID, account: ACCOUNT, subject: SUBJECT, salt: SALT };

    it('accepts a ceremony whose id hashes from its own tuple and is the request id, in any case', () => {
        expect(() => assertCeremonyForRequest(fetched, REQUEST_ID)).not.toThrow();
        expect(() =>
            assertCeremonyForRequest(fetched, REQUEST_ID.toUpperCase().replace('0X', '0x') as Hex)
        ).not.toThrow();
    });

    it.each([
        ['another request id', { ...fetched }, `0x${'ee'.repeat(32)}` as Hex],
        ['a salt its id does not hash from', { ...fetched, salt: `0x${'33'.repeat(32)}` as Hex }, REQUEST_ID],
        ['a subject its id does not hash from', { ...fetched, subject: `0x${'55'.repeat(64)}` as Hex }, REQUEST_ID],
        ['an id other than the one requested', { ...fetched, requestId: `0x${'ee'.repeat(32)}` as Hex }, REQUEST_ID],
        ['a salt that is not 32 bytes', { ...fetched, salt: '0x1234' as Hex }, REQUEST_ID],
        ['no request id of its own', { ...fetched, requestId: undefined as unknown as Hex }, REQUEST_ID],
        ['a request id that is not a string', { ...fetched, requestId: 7 as unknown as Hex }, REQUEST_ID],
    ])('refuses a ceremony with %s with -32602', (_, ceremony, requestId) => {
        expect(() => assertCeremonyForRequest(ceremony, requestId)).toThrow(/does not match the ceremony/);
        try {
            assertCeremonyForRequest(ceremony, requestId);
        } catch (err) {
            expect((err as { code?: number }).code).toBe(-32602);
        }
    });
});

describe('isRecoveryApprovalRecorded', () => {
    const WALLET = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc' as const;
    const PASSKEY = `0x${'5a'.repeat(64)}` as const;

    function guardianOf(commitment: Hex, approvedAt: string | null, provider: Hex = PROVIDER) {
        return {
            recoveryId: computeRecoveryId(ACCOUNT, provider, commitment),
            provider,
            commitment,
            delay: 60,
            recognized: provider === PROVIDER,
            approvedAt,
        };
    }

    // A wallet guardian is stored by its address padded to 32 bytes, as approveRecovery finds it.
    const padded = `0x${'0'.repeat(24)}${WALLET.slice(2).toLowerCase()}` as Hex;

    it('says an approval is recorded when the guardian approved', () => {
        const ceremony = { guardians: [guardianOf(padded, '2030-01-01T00:00:00.000Z')] };

        expect(isRecoveryApprovalRecorded(ceremony, WALLET)).toBe(true);
    });

    it('says an approval is not recorded yet when the guardian is listed and has not approved', () => {
        const ceremony = { guardians: [guardianOf(padded, null)] };

        expect(isRecoveryApprovalRecorded(ceremony, WALLET)).toBe(false);
    });

    it('cannot tell when the guardians could not be read', () => {
        expect(isRecoveryApprovalRecorded({ guardians: null }, WALLET)).toBeNull();
    });

    it('cannot tell for a key that is none of the guardians', () => {
        const ceremony = { guardians: [guardianOf(padded, '2030-01-01T00:00:00.000Z')] };

        expect(isRecoveryApprovalRecorded(ceremony, '0x00000000000000000000000000000000000000aa')).toBeNull();
    });

    it('finds an address guardian by its padded commitment, in any case', () => {
        const ceremony = { guardians: [guardianOf(padded.toUpperCase().replace('0X', '0x') as Hex, '2030-01-01')] };

        expect(isRecoveryApprovalRecorded(ceremony, WALLET.toLowerCase() as Hex)).toBe(true);
    });

    it('finds a passkey guardian by its 64-byte public key', () => {
        const ceremony = {
            guardians: [guardianOf(padded, null), guardianOf(PASSKEY, '2030-01-01T00:00:00.000Z')],
        };

        expect(isRecoveryApprovalRecorded(ceremony, PASSKEY)).toBe(true);
        expect(isRecoveryApprovalRecorded(ceremony, WALLET)).toBe(false);
    });

    it('does not count a guardian of another provider, whose approvals this signer cannot give', () => {
        const other = '0x00000000000000000000000000000000000000cc' as const;
        const ceremony = { guardians: [guardianOf(PASSKEY, '2030-01-01T00:00:00.000Z', other)] };

        expect(isRecoveryApprovalRecorded(ceremony, PASSKEY)).toBeNull();
    });

    it.each([
        ['a 32-byte value', `0x${'11'.repeat(32)}` as Hex],
        ['a value that is not hex', 'guardian' as Hex],
        ['an empty value', '0x' as Hex],
    ])('cannot tell for %s, and never throws', (_, key) => {
        const ceremony = { guardians: [guardianOf(padded, '2030-01-01T00:00:00.000Z')] };

        expect(() => isRecoveryApprovalRecorded(ceremony, key)).not.toThrow();
        expect(isRecoveryApprovalRecorded(ceremony, key)).toBeNull();
    });
});
