/**
 * Where each recovery operation is relayed and what leaves the account: one
 * signed batch, to the networks that can take it. The real planner and the
 * real signer run; only the backend, the chain reads and the device's passkey
 * prompt are faked, so the proof inside a relayed batch or an approval is a
 * signature this test recovers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    decodeAbiParameters,
    decodeFunctionData,
    getAddress,
    parseAbiParameters,
    recoverTypedDataAddress,
    size,
    type Address,
    type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Account, OwnerNotRemovedError, RecoveryPasskeyNotLinkedError } from './Account.js';
import { sendTransaction, sendTransactionForResult } from './smartAccount.js';
import { restCall } from '../api/index.js';
import {
    PERMISSIONS_MANAGER_ADDRESS,
    RECOVERY_MANAGER_ADDRESS,
    SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
} from '../constants.js';
import { abi as justanAccountAbi } from './toJustanAccount.js';
import { createMemoryStorage } from '../storage-manager/index.js';
import { createPasskeyUtils } from '../passkey-manager/utils.js';
import { RecoveryBackendError } from '../errors/recoveryBackendError.js';
import { deriveAccountRecordV1, deriveAccountRecordV2, type AccountRecord } from './accountRecord.js';
import {
    AdminOpType,
    addRecoveryOp,
    computeRecoveryId,
    computeRequestId,
    handleGetRecoveryRequest,
    MAX_CEREMONY_LIST_PAGES,
    MAX_RECENT_REQUEST_PAGES,
    MAX_RECOVERY_APPROVER_READS,
    normalizeSetupRecoveryParams,
    readRecoveryRequestNetworks,
    RecoveryConfigMismatchError,
    RecoverySyncIncompleteError,
    RecoveryNetworkCancelError,
    buildCancelRecoveryRequestCall,
    recoveryCancelNetworks,
    recoveryCancelOwnershipChainIds,
    recoverTypedData,
    recoveryAdminTypedData,
    toOwnerBytes,
    type Ceremony,
    type CeremonyChainStatus,
    type CeremonyListEntry,
    type CreateCeremonyRequest,
    type ReachableRecoveryChainConfig,
    type RecoveryChainConfig,
    type SubmitAdminBatchRequest,
    type UnreachableRecoveryChainConfig,
} from '../rpc/recovery.js';

const { ACCOUNT, TX_HASH } = vi.hoisted(() => ({
    ACCOUNT: '0x1f4201aED7443a59a3f849E6A07dbF438FFB6C62' as const,
    TX_HASH: `0x${'aa'.repeat(32)}` as const,
}));

// A passkey account deploys from its record, so its factory data is the record's own.
vi.mock('./smartAccount.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./smartAccount.js')>()),
    createSmartAccount: vi.fn(async (_owner: unknown, _client: unknown, record?: AccountRecord) => {
        const { accountRecordFactoryData } = await import('./accountRecord.js');
        return {
            address: ACCOUNT,
            getAddress: async () => ACCOUNT,
            getFactoryArgs: async () =>
                record
                    ? { factory: record.factory, factoryData: accountRecordFactoryData(record) }
                    : { factory: undefined, factoryData: undefined },
        };
    }),
    createSmartAccountEip7702: vi.fn(async () => ({ address: ACCOUNT, getAddress: async () => ACCOUNT })),
    sendTransaction: vi.fn(async () => TX_HASH),
    sendTransactionForResult: vi.fn(async () => ({ transactionHash: TX_HASH, success: true })),
    getBundlerClient: vi.fn().mockReturnValue({}),
}));

vi.mock('../analytics/index.js', () => ({ logAccountIssuance: vi.fn() }));

// The device's passkey prompt: what the authenticator hands back for a new passkey.
vi.mock('../passkey-manager/utils.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../passkey-manager/utils.js')>()),
    createPasskeyUtils: vi.fn(),
}));

// The chain reads: whether the signing key owns the account on each network,
// the code at a guardian's address, the manager's pending request, and the
// account's owner slots. Only the client is faked; the requests it is asked to
// make are checked below.
const { ownerReads, codeReads, requestReads, slotReads, managerReads } = vi.hoisted(() => ({
    ownerReads: {
        owned: new Map<number, boolean | Error>(),
        asked: [] as Array<{ chainId: number; args: unknown; blockNumber?: bigint }>,
    },
    codeReads: {
        /** By `${chainId}:${address}`, lowercase; no entry is an address with no code */
        code: new Map<string, `0x${string}` | Error>(),
        asked: [] as Array<{ chainId: number; address: string }>,
    },
    requestReads: {
        /** By chain id: when the request the manager holds there executes, or a failed read; none pending when unset */
        held: new Map<number, bigint | Error>(),
        /** The newest block the node has; a read at a later block fails, as on a node behind it */
        head: undefined as bigint | undefined,
        asked: [] as Array<{ chainId: number; address: string; args: unknown; blockNumber?: bigint }>,
    },
    slotReads: {
        /** `ownerAtIndex` for each slot of the connected network, '0x' for a removed one */
        slots: [] as `0x${string}`[],
        error: undefined as Error | undefined,
        asked: [] as Array<{ chainId: number; address: string; functionName: string; args: unknown }>,
    },
    managerReads: {
        /**
         * The guardians and threshold each network's manager holds, as the config read last
         * served them; `overrides` replaces a network's, or fails its read
         */
        served: new Map<
            number,
            { recoveries: Array<{ provider: string; commitment: string; delay: number }>; threshold: number }
        >(),
        overrides: new Map<
            number,
            { recoveries: Array<{ provider: string; commitment: string; delay: number }>; threshold: number } | Error
        >(),
        asked: [] as Array<{ chainId: number; functionName: string; args: unknown }>,
    },
}));
vi.mock('viem', async (importOriginal) => {
    const actual = await importOriginal<typeof import('viem')>();
    return {
        ...actual,
        createPublicClient: vi.fn(({ chain }: { chain: { id: number } }) => ({
            readContract: async ({
                address,
                functionName,
                args,
                blockNumber,
            }: {
                address: string;
                functionName: string;
                args: unknown;
                blockNumber?: bigint;
            }) => {
                switch (functionName) {
                    case 'isOwnerBytes': {
                        ownerReads.asked.push({
                            chainId: chain.id,
                            args,
                            ...(blockNumber === undefined ? {} : { blockNumber }),
                        });
                        const owned = ownerReads.owned.get(chain.id) ?? false;
                        if (owned instanceof Error) throw owned;
                        return owned;
                    }
                    case 'recoveryRequest': {
                        requestReads.asked.push({
                            chainId: chain.id,
                            address,
                            args,
                            ...(blockNumber === undefined ? {} : { blockNumber }),
                        });
                        if (
                            blockNumber !== undefined &&
                            requestReads.head !== undefined &&
                            blockNumber > requestReads.head
                        ) {
                            throw new Error('header not found');
                        }
                        const held = requestReads.held.get(chain.id);
                        if (held instanceof Error) throw held;
                        return held === undefined
                            ? { account: actual.zeroAddress, executeAt: 0n, subject: '0x' }
                            : { account: ACCOUNT, executeAt: held, subject: `0x${'bb'.repeat(32)}` };
                    }
                    case 'getRecoveries':
                    case 'recoveryThreshold': {
                        managerReads.asked.push({ chainId: chain.id, functionName, args });
                        const holds = managerReads.overrides.get(chain.id) ?? managerReads.served.get(chain.id);
                        if (holds instanceof Error) throw holds;
                        if (!holds) throw new Error(`no manager on chain ${chain.id}`);
                        return functionName === 'getRecoveries' ? holds.recoveries : BigInt(holds.threshold);
                    }
                    case 'nextOwnerIndex':
                    case 'ownerAtIndex': {
                        slotReads.asked.push({ chainId: chain.id, address, functionName, args });
                        if (slotReads.error) throw slotReads.error;
                        return functionName === 'nextOwnerIndex'
                            ? BigInt(slotReads.slots.length)
                            : slotReads.slots[Number((args as [bigint])[0])];
                    }
                    default:
                        throw new Error(`unexpected read ${functionName}`);
                }
            },
            getCode: async ({ address }: { address: string }) => {
                codeReads.asked.push({ chainId: chain.id, address });
                const code = codeReads.code.get(`${chain.id}:${address.toLowerCase()}`);
                if (code instanceof Error) throw code;
                return code;
            },
        })),
    };
});

// Only the calls that reach the backend are faked. The planner, the typed data
// and the signature stay real, so a test that asserts on a batch is asserting
// on the bytes the relayer would receive.
vi.mock('../api/index.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../api/index.js')>()),
    restCall: vi.fn(),
}));

// anvil's second default key, so a wrong recovered address reads as an address
const OWNER = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const PROVIDER = SIGNATURE_RECOVERY_PROVIDER_ADDRESS;
const G1 = toOwnerBytes('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
const G2 = toOwnerBytes('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
const CEREMONY_SALT = `0x${'22'.repeat(32)}` as const;
/** The request id the ceremony's own tuple hashes to */
const REQUEST_ID = computeRequestId(ACCOUNT, G2, CEREMONY_SALT);
/** When a request the manager holds becomes executable: 2026-11-02T00:00:00Z */
const EXECUTE_AT = 1_793_577_600n;
const BATCH_ID = `0x${'11'.repeat(32)}` as const;
const CONNECTED = 84_532;
/** The block a transaction sent from the account lands in */
const RECEIPT_BLOCK = 1_000n;

function method(commitment: Hex, delay = 60) {
    return {
        recoveryId: computeRecoveryId(ACCOUNT, PROVIDER, commitment),
        provider: PROVIDER,
        commitment,
        delay,
        recognized: true,
    };
}

function chain(chainId: number, overrides: Partial<ReachableRecoveryChainConfig> = {}): ReachableRecoveryChainConfig {
    return {
        chainId,
        status: 'OK',
        deployed: true,
        enrolled: true,
        threshold: 1,
        recoveries: [method(G1)],
        ...overrides,
    };
}

/** A network that did not answer the backend's config read. */
function unreachable(chainId: number): UnreachableRecoveryChainConfig {
    return { chainId, status: 'UNREACHABLE', deployed: null, enrolled: null, threshold: null, recoveries: null };
}

/** The account has no code there; the manager still answers its default threshold of 1. */
const NOT_DEPLOYED = { deployed: false, enrolled: false, threshold: 1, recoveries: [] };

function ceremony(statuses: Array<[number, CeremonyChainStatus]>): Ceremony {
    return {
        requestId: REQUEST_ID,
        account: ACCOUNT,
        subject: G2,
        salt: CEREMONY_SALT,
        expiry: '2026-11-01T00:00:00.000Z',
        createdAt: '2026-10-31T00:00:00.000Z',
        configChainId: CONNECTED,
        threshold: 1,
        collected: 1,
        guardians: [],
        chains: statuses.map(([chainId, status]) => ({
            chainId,
            status,
            executeAt: null,
            requestTxHash: null,
            executeTxHash: null,
            reason: null,
        })),
    };
}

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
 * One page of `all`, newest first, as the backend's list route pages it: it reads on from the
 * cursor 50 requests at a time, keeps those the `pending` filter keeps, and ends once it keeps 50
 * or has read 500, with a cursor while any are left.
 */
function listPageOf(
    all: readonly CeremonyListEntry[],
    { before, pending }: { before?: string; pending?: string }
): { ceremonies: CeremonyListEntry[]; nextCursor: string | null } {
    const keeps = (entry: CeremonyListEntry) =>
        pending === undefined ||
        entry.chains.some((chain) => BACKEND_PENDING.includes(chain.status)) === (pending === 'true');
    const ceremonies: CeremonyListEntry[] = [];
    let from = before === undefined ? 0 : Number(before);
    for (let scanned = 50; ; scanned += 50) {
        const chunk = all.slice(from, from + 50);
        for (const [i, entry] of chunk.entries()) {
            if (keeps(entry)) ceremonies.push(entry);
            if (ceremonies.length === 50) {
                const next = from + i + 1;
                return { ceremonies, nextCursor: next < all.length ? String(next) : null };
            }
        }
        from += chunk.length;
        if (from >= all.length) return { ceremonies, nextCursor: null };
        if (scanned >= 500) return { ceremonies, nextCursor: String(from) };
    }
}

/** The account's whole list, newest first, served as the backend's list route serves it. */
function holdsList(all: readonly CeremonyListEntry[]) {
    const served = vi.mocked(restCall).getMockImplementation();
    vi.mocked(restCall).mockImplementation((async (...args: Parameters<typeof restCall>) =>
        args[0] === 'LIST_CEREMONIES'
            ? listPageOf(all, args[2] as { before?: string; pending?: string })
            : await served?.(...args)) as typeof restCall);
}

/** What the backend holds for the account, and what it received. */
let backend: {
    chains: RecoveryChainConfig[];
    ceremony: Ceremony;
    /**
     * The account's whole list, newest first, page by page; one page holding the ceremony when
     * unset. A read through the `pending` filter keeps, on each page, the requests the backend
     * calls pending, and follows the same cursors.
     */
    pages?: CeremonyListEntry[][];
    submitted: SubmitAdminBatchRequest[];
    /** A failure the passkey link answers with, when set */
    linkError?: Error;
};

beforeEach(() => {
    backend = {
        chains: [chain(CONNECTED), chain(10), chain(8453, NOT_DEPLOYED)],
        ceremony: ceremony([
            [CONNECTED, 'REQUESTED'],
            [10, 'PENDING'],
            [8453, 'EXECUTED'],
        ]),
        submitted: [],
    };
    ownerReads.owned = new Map([
        [CONNECTED, true],
        [10, true],
    ]);
    ownerReads.asked = [];
    codeReads.code = new Map();
    codeReads.asked = [];
    // The request landed on the connected network, which the backend reports as REQUESTED.
    requestReads.held = new Map([[CONNECTED, EXECUTE_AT]]);
    requestReads.head = undefined;
    requestReads.asked = [];
    slotReads.slots = [];
    slotReads.error = undefined;
    slotReads.asked = [];
    managerReads.served = new Map();
    managerReads.overrides = new Map();
    managerReads.asked = [];
    vi.mocked(sendTransaction).mockClear();
    // A cancel sent from the account lands, and the manager no longer holds the request.
    vi.mocked(sendTransactionForResult).mockReset();
    vi.mocked(sendTransactionForResult).mockImplementation(async () => {
        requestReads.held.delete(CONNECTED);
        return { transactionHash: TX_HASH, success: true, blockNumber: RECEIPT_BLOCK };
    });
    vi.mocked(restCall).mockReset();
    vi.mocked(restCall).mockImplementation((async (route: string, _method: string, request: unknown) => {
        switch (route) {
            case 'GET_RECOVERY_CONFIG':
                // The managers hold what the backend answers, unless a test says otherwise.
                for (const served of backend.chains) {
                    if (served.status !== 'OK') continue;
                    managerReads.served.set(served.chainId, {
                        recoveries: served.recoveries.map(({ provider, commitment, delay }) => ({
                            provider,
                            commitment,
                            delay,
                        })),
                        threshold: served.threshold,
                    });
                }
                return { chains: backend.chains };
            case 'SUBMIT_ADMIN_BATCH': {
                const batch = request as SubmitAdminBatchRequest;
                backend.submitted.push(batch);
                return {
                    id: BATCH_ID,
                    expiry: new Date(batch.expiry * 1000).toISOString(),
                    chains: batch.chainIds.map((chainId) => ({ chainId, status: 'PENDING', txHash: null })),
                };
            }
            case 'GET_CEREMONY':
                return backend.ceremony;
            case 'LIST_CEREMONIES': {
                const pages = backend.pages ?? [[backend.ceremony]];
                const { before, pending } = request as { before?: string; pending?: string };
                const page = before === undefined ? 0 : Number(before);
                const kept =
                    pending === 'true'
                        ? pages[page].filter((entry) =>
                              entry.chains.some((chain) => BACKEND_PENDING.includes(chain.status))
                          )
                        : pages[page];
                return { ceremonies: kept, nextCursor: page + 1 < pages.length ? String(page + 1) : null };
            }
            case 'CREATE_CEREMONY': {
                const { account, subject, salt } = request as CreateCeremonyRequest;
                return {
                    requestId: computeRequestId(account, subject, salt),
                    account,
                    subject,
                    salt,
                    expiry: '2026-11-08T00:00:00.000Z',
                };
            }
            case 'APPROVE_CEREMONY':
                return { collected: 1, threshold: 2, queued: false };
            case 'ADD_ACCOUNT_PASSKEY':
                if (backend.linkError) throw backend.linkError;
                return undefined;
            default:
                throw new Error(`unexpected route ${route}`);
        }
    }) as never);
});

async function account(options?: { eip7702?: boolean }) {
    return await Account.fromLocalAccount({ chainId: CONNECTED, apiKey: 'api-key' }, OWNER, options);
}

const PUBLIC_KEY =
    '0x885d083da109f4ea0b626025ee5886d869f51817afad5a380f2b1fa9a35bccf8d52b9347c47495158ef458c338cdd15f7a902d357541d0e19d0b19e8f7ea0fd8' as Hex;

/** A passkey account opened from this device's entry, created from `record`. */
async function passkeyAccount(record: AccountRecord) {
    const storage = createMemoryStorage();
    storage.setItem('accounts', [
        {
            username: 'alice',
            credentialId: 'cred-1',
            publicKey: PUBLIC_KEY,
            address: ACCOUNT,
            account: record,
            creationDate: '2026-10-29T00:00:00.000Z',
            isImported: false,
        },
    ]);
    return await Account.restore({ chainId: CONNECTED, apiKey: 'api-key', storage }, 'cred-1', PUBLIC_KEY);
}

async function signerOf(batch: SubmitAdminBatchRequest): Promise<Address> {
    return await recoverTypedDataAddress({
        ...recoveryAdminTypedData({ account: ACCOUNT, ops: batch.ops, salt: batch.salt, expiry: batch.expiry }),
        signature: batch.proof,
    });
}

const TWO_OF_TWO = {
    recoveries: [
        { commitment: G1, delay: 60 },
        { commitment: G2, delay: 60 },
    ],
    threshold: 2,
};

describe('setupRecovery', () => {
    it('relays one signed batch to every deployed and enrolled chain when the connected chain has a config', async () => {
        const result = await (await account()).setupRecovery(TWO_OF_TWO);

        expect(sendTransaction).not.toHaveBeenCalled();
        const [batch] = backend.submitted;
        expect(batch.account).toBe(ACCOUNT);
        expect(batch.chainIds).toEqual([CONNECTED, 10]);
        expect(batch.ops.map((op) => op.opType)).toEqual([AdminOpType.ADD_RECOVERY, AdminOpType.SET_THRESHOLD]);
        expect(batch.ownerBytes).toBe(toOwnerBytes(OWNER.address));
        expect(await signerOf(batch)).toBe(OWNER.address);
        expect(result).toEqual({
            door: 'relay',
            batchId: BATCH_ID,
            chains: [
                { chainId: CONNECTED, status: 'PENDING', txHash: null },
                { chainId: 10, status: 'PENDING', txHash: null },
            ],
            skipped: [],
        });
    });

    it('signs a config change that stays submittable for ten minutes, inside the window the backend accepts', async () => {
        const before = Math.floor(Date.now() / 1000);
        await (await account()).setupRecovery(TWO_OF_TWO);
        const after = Math.floor(Date.now() / 1000);

        const [batch] = backend.submitted;
        expect(batch.expiry).toBeGreaterThanOrEqual(before + 600);
        expect(batch.expiry).toBeLessThanOrEqual(after + 600);
    });

    /** The connected network's guardian plus `count` new ones, any one approving. */
    function withNewGuardians(count: number) {
        const added = Array.from({ length: count }, (_, i) => ({
            commitment: toOwnerBytes(`0x${(i + 1).toString(16).padStart(40, '0')}`),
            delay: 60,
        }));
        return { recoveries: [{ commitment: G1, delay: 60 }, ...added], threshold: 1 };
    }

    it('relays a change of exactly 16 operations', async () => {
        await (await account()).setupRecovery(withNewGuardians(16));

        expect(backend.submitted[0].ops).toHaveLength(16);
    });

    it('refuses a change of more than 16 operations before anything is signed or sent', async () => {
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(opened.setupRecovery(withNewGuardians(17))).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('needs 17 operations'),
        });

        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    /** `count` networks where the change can land. */
    function readyNetworks(count: number) {
        const chainIds = Array.from({ length: count }, (_, i) => 1_000 + i);
        backend.chains = chainIds.map((chainId) => chain(chainId));
        ownerReads.owned = new Map(chainIds.map((chainId) => [chainId, true]));
        return chainIds;
    }

    it('relays a change to exactly 32 networks', async () => {
        const chainIds = readyNetworks(32);

        await (await account()).setupRecovery(TWO_OF_TWO);

        expect(backend.submitted[0].chainIds).toEqual(chainIds);
    });

    it('refuses a change for more than 32 networks before anything is signed or sent', async () => {
        readyNetworks(33);
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(opened.setupRecovery(TWO_OF_TWO)).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('targets 33 networks'),
        });

        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    it('leaves out a network that did not answer, and asks it nothing', async () => {
        backend.chains.push(unreachable(42_161));
        ownerReads.owned.set(42_161, true);

        await (await account()).setupRecovery(TWO_OF_TWO);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED, 10]);
        expect(ownerReads.asked.map(({ chainId }) => chainId)).not.toContain(42_161);
    });

    it('names the networks that did not answer when none that answered can take the change', async () => {
        backend.chains = [unreachable(CONNECTED), chain(10, NOT_DEPLOYED)];

        await expect((await account()).setupRecovery(TWO_OF_TWO)).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining(`chain ${CONNECTED} did not answer`),
        });

        expect(backend.submitted).toEqual([]);
    });

    it('says only that no network can take the change when every network answered', async () => {
        backend.chains = [chain(CONNECTED, NOT_DEPLOYED)];

        await expect((await account()).setupRecovery(TWO_OF_TWO)).rejects.toMatchObject({
            code: -32602,
            message:
                'No network can take this recovery change: the account must be deployed on a network where recovery is available and this key is an owner',
        });
    });

    it('names every network that did not answer when none that answered can take the change', async () => {
        backend.chains = [unreachable(CONNECTED), unreachable(10), chain(8453, NOT_DEPLOYED)];

        await expect((await account()).setupRecovery(TWO_OF_TWO)).rejects.toMatchObject({
            message: expect.stringMatching(new RegExp(`; chain ${CONNECTED}, 10 did not answer, try again$`)),
        });
    });

    it('sends nothing when the chain already holds the config', async () => {
        const same = { recoveries: [{ commitment: G1, delay: 60 }], threshold: 1 };

        const result = await (await account()).setupRecovery(same);

        expect(result).toEqual({ door: 'relay', chains: [], skipped: [] });
        expect(backend.submitted).toEqual([]);
        expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('relays a first setup as one signed batch, with no transaction', async () => {
        backend.chains = [
            chain(CONNECTED, { threshold: 1, recoveries: [] }),
            chain(10, { threshold: 1, recoveries: [] }),
            chain(8453, NOT_DEPLOYED),
        ];

        const result = await (await account()).setupRecovery(TWO_OF_TWO);

        expect(sendTransaction).not.toHaveBeenCalled();
        const [batch] = backend.submitted;
        expect(batch.chainIds).toEqual([CONNECTED, 10]);
        expect(batch.ops.map((op) => op.opType)).toEqual([
            AdminOpType.ADD_RECOVERY,
            AdminOpType.ADD_RECOVERY,
            AdminOpType.SET_THRESHOLD,
        ]);
        expect(await signerOf(batch)).toBe(OWNER.address);
        expect(result.door).toBe('relay');
    });

    it('relays an EIP-7702 account too, signed by its key as an owner', async () => {
        await (await account({ eip7702: true })).setupRecovery(TWO_OF_TWO);

        expect(sendTransaction).not.toHaveBeenCalled();
        const [batch] = backend.submitted;
        expect(batch.chainIds).toEqual([CONNECTED, 10]);
        expect(batch.ownerBytes).toBe(toOwnerBytes(OWNER.address));
        expect(await signerOf(batch)).toBe(OWNER.address);
    });

    /**
     * The owner reads split by what they ask: whether the signing key is an owner, and whether the
     * new key of a request the backend says landed is one (read with the manager's answer).
     */
    const ownerReadsOf = () => {
        const signing = (read: { args: unknown }) =>
            (read.args as readonly string[])[0]?.toLowerCase() === toOwnerBytes(OWNER.address).toLowerCase();
        return {
            signingKey: ownerReads.asked.filter(signing),
            requestKey: ownerReads.asked.filter((read) => !signing(read)),
        };
    };

    it('asks each deployed network with the manager whether the signing key is an owner, and no other', async () => {
        await (await account()).setupRecovery(TWO_OF_TWO);

        expect(ownerReadsOf()).toEqual({
            signingKey: [
                { chainId: CONNECTED, args: [toOwnerBytes(OWNER.address)] },
                { chainId: 10, args: [toOwnerBytes(OWNER.address)] },
            ],
            // The request the backend reports as waiting out its delay there: its new key, read with the manager.
            requestKey: [{ chainId: CONNECTED, args: [G2] }],
        });
    });

    it('does not ask a network where the manager is not an owner whether the signing key is one', async () => {
        backend.chains[1] = chain(10, { enrolled: false, threshold: 1, recoveries: [] });

        await (await account()).setupRecovery(TWO_OF_TWO);

        expect(ownerReadsOf()).toEqual({
            signingKey: [{ chainId: CONNECTED, args: [toOwnerBytes(OWNER.address)] }],
            requestKey: [{ chainId: CONNECTED, args: [G2] }],
        });
    });

    it('leaves out a network where the manager is not an owner', async () => {
        backend.chains[1] = chain(10, { enrolled: false, threshold: 1, recoveries: [] });

        await (await account()).setupRecovery(TWO_OF_TWO);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
    });

    it('leaves out a network where the signing key is not an owner', async () => {
        ownerReads.owned.set(10, false);

        await (await account()).setupRecovery(TWO_OF_TWO);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
    });

    it('leaves out a network whose guardians differ, so the same change cannot fail it', async () => {
        backend.chains[1] = chain(10, { recoveries: [method(G2)] });

        await (await account()).setupRecovery(TWO_OF_TWO);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
    });

    it('plans from the first ready network when the connected one has no account', async () => {
        backend.chains[0] = chain(CONNECTED, NOT_DEPLOYED);
        backend.chains[1] = chain(10, { recoveries: [method(G1), method(G2)], threshold: 2 });

        const result = await (await account()).setupRecovery(TWO_OF_TWO);

        expect(result).toEqual({ door: 'relay', chains: [], skipped: [] });
        expect(backend.submitted).toEqual([]);
    });

    it('relays to the networks with recovery even when the connected one has none', async () => {
        backend.chains = [chain(10), chain(8453)];
        ownerReads.owned.set(8453, true);

        await (await account()).setupRecovery(TWO_OF_TWO);

        expect(backend.submitted[0].chainIds).toEqual([10, 8453]);
    });

    it('refuses when no network can take the change, before anything is signed or sent', async () => {
        backend.chains = [chain(CONNECTED, NOT_DEPLOYED)];

        await expect((await account()).setupRecovery(TWO_OF_TWO)).rejects.toMatchObject({ code: -32602 });

        expect(backend.submitted).toEqual([]);
        expect(sendTransaction).not.toHaveBeenCalled();
    });

    // One network whose owner read fails is not a reason to fail the others: it is unreachable,
    // left out of the batch so it cannot reject it, and named for the owner to try again.
    it('leaves out, as unreachable, a network whose owner read fails, and relays to the others', async () => {
        ownerReads.owned.set(10, new Error('rpc down'));

        const result = await (await account()).setupRecovery(TWO_OF_TWO);

        expect(backend.submitted.map((batch) => batch.chainIds)).toEqual([[CONNECTED]]);
        expect(result.skipped).toEqual([{ chainId: 10, reason: 'unreachable' }]);
    });

    it('refuses a method with another provider before anything is read, signed or sent', async () => {
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(
            opened.setupRecovery({
                recoveries: [{ commitment: G2, delay: 60, provider: '0x5555555555555555555555555555555555555555' }],
                threshold: 1,
            })
        ).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('recoveries[0].provider must be the signature recovery provider'),
        });

        expect(restCall).not.toHaveBeenCalled();
        expect(sign).not.toHaveBeenCalled();
        sign.mockRestore();
    });

    it('refuses a commitment with dirty upper bytes before anything is read, signed or sent', async () => {
        const dirty = `0x${'ff'.repeat(12)}${'bb'.repeat(20)}` as Hex;

        await expect(
            (await account()).setupRecovery({ recoveries: [{ commitment: dirty, delay: 60 }], threshold: 1 })
        ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('recoveries[0].commitment') });

        expect(restCall).not.toHaveBeenCalled();
    });

    // The same rules as wallet_setupRecovery: a config it refuses is refused here before any read
    // or signature, so the encoder never sees a wait it cannot hold and the manager never sees a
    // second add of the same guardian.
    it.each([
        ['a wait above what the manager stores', { recoveries: [{ commitment: G1, delay: 2 ** 32 }], threshold: 1 }],
        ['a negative wait', { recoveries: [{ commitment: G1, delay: -1 }], threshold: 1 }],
        [
            'a wait that is not a whole number of seconds',
            { recoveries: [{ commitment: G1, delay: 1.5 }], threshold: 1 },
        ],
        [
            'the same guardian twice',
            {
                recoveries: [
                    { commitment: G1, delay: 60 },
                    { commitment: G1, delay: 3_600 },
                ],
                threshold: 1,
            },
        ],
        [
            'the same guardian as an address and padded',
            {
                recoveries: [
                    { commitment: G1, delay: 60 },
                    { commitment: `0x${G1.slice(26)}` as Hex, delay: 60 },
                ],
                threshold: 1,
            },
        ],
        ['a threshold that is not a whole number', { recoveries: [{ commitment: G1, delay: 60 }], threshold: 0.5 }],
        ['a threshold that is not a number', { recoveries: [{ commitment: G1, delay: 60 }], threshold: Number.NaN }],
        ['no guardians', { recoveries: [], threshold: 1 }],
    ])('refuses %s with -32602 before anything is read, signed or sent', async (_, config) => {
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        const refusal = await opened.setupRecovery(config).catch((error: unknown) => error);

        expect(refusal).toMatchObject({ code: -32602, message: expect.stringMatching(/^Account\.setupRecovery: /) });
        expect(restCall).not.toHaveBeenCalled();
        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    it('refuses a config with the words wallet_setupRecovery refuses it with, naming the field', async () => {
        const config = { recoveries: [{ commitment: G1, delay: 2 ** 32 }], threshold: 1 };
        let rpc: unknown;
        try {
            normalizeSetupRecoveryParams([config]);
        } catch (error) {
            rpc = error;
        }

        const headless = await (await account()).setupRecovery(config).catch((error: unknown) => error);

        expect((headless as Error).message).toBe(
            (rpc as Error).message.replace(/^wallet_setupRecovery: /, 'Account.setupRecovery: ')
        );
        expect((headless as Error).message).toContain('recoveries[0].delay must be a whole number of seconds');
    });

    it('takes a guardian given as a 20-byte address and adds it padded, as wallet_setupRecovery does', async () => {
        const address = `0x${G2.slice(26)}` as Hex;

        await (
            await account()
        ).setupRecovery({
            recoveries: [
                { commitment: G1, delay: 60 },
                { commitment: address, delay: 60 },
            ],
            threshold: 2,
        });

        const [batch] = backend.submitted;
        expect(batch.ops).toContainEqual(addRecoveryOp({ commitment: G2, delay: 60 }));
    });

    it('reports the networks it left as they are: behind, out of sync, not an owner, not answering', async () => {
        backend.chains = [
            chain(CONNECTED),
            chain(10, { threshold: 1, recoveries: [] }),
            chain(8453, { recoveries: [method(G2)] }),
            chain(42_161),
            unreachable(137),
            chain(1, NOT_DEPLOYED),
        ];
        ownerReads.owned = new Map([
            [CONNECTED, true],
            [10, true],
            [8453, true],
            [42_161, false],
        ]);

        const result = await (await account()).setupRecovery(TWO_OF_TWO);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
        expect(result.skipped).toEqual([
            { chainId: 10, reason: 'behind' },
            { chainId: 8453, reason: 'out-of-sync' },
            { chainId: 42_161, reason: 'not-owner' },
            { chainId: 137, reason: 'unreachable' },
        ]);
    });

    it('reports a network that is behind even when the change sends nothing, so the caller can offer to repair it', async () => {
        backend.chains = [chain(CONNECTED), chain(10, { threshold: 1, recoveries: [] })];

        const result = await (
            await account()
        ).setupRecovery({ recoveries: [{ commitment: G1, delay: 60 }], threshold: 1 });

        expect(result).toEqual({ door: 'relay', chains: [], skipped: [{ chainId: 10, reason: 'behind' }] });
        expect(backend.submitted).toEqual([]);
    });

    it('plans from the network that holds the guardians when the connected one holds none, and never repairs it', async () => {
        backend.chains = [chain(CONNECTED, { threshold: 1, recoveries: [] }), chain(10)];

        const result = await (await account()).setupRecovery(TWO_OF_TWO);

        const [batch] = backend.submitted;
        expect(backend.submitted).toHaveLength(1);
        expect(batch.chainIds).toEqual([10]);
        // From chain 10's guardian G1: add G2 and raise the threshold, not add both.
        expect(batch.ops).toEqual([
            addRecoveryOp({ commitment: G2, delay: 60 }),
            expect.objectContaining({ opType: AdminOpType.SET_THRESHOLD }),
        ]);
        expect(result.skipped).toEqual([{ chainId: CONNECTED, reason: 'behind' }]);
    });

    // The provider verifies an address guardian with plain ecrecover, which a contract never passes.
    describe('a guardian added by address', () => {
        const G2_ADDRESS = getAddress('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
        const where = (chainId: number) => `${chainId}:${G2_ADDRESS.toLowerCase()}`;

        it('is read for code on every network the change goes to, and only the ones it adds', async () => {
            await (await account()).setupRecovery(TWO_OF_TWO);

            expect(codeReads.asked).toEqual([
                { chainId: CONNECTED, address: G2_ADDRESS },
                { chainId: 10, address: G2_ADDRESS },
            ]);
            expect(backend.submitted).toHaveLength(1);
        });

        it('is refused, naming it and the network, when it is a contract on one of them; nothing is signed or sent', async () => {
            codeReads.code.set(where(10), '0x6080604052');
            const opened = await account();
            const sign = vi.spyOn(OWNER, 'sign');

            await expect(opened.setupRecovery(TWO_OF_TWO)).rejects.toMatchObject({
                code: -32602,
                message: expect.stringMatching(
                    new RegExp(
                        `${G2_ADDRESS} is a contract on chain 10: a smart account cannot be a guardian by address`
                    )
                ),
            });

            expect(sign).not.toHaveBeenCalled();
            expect(backend.submitted).toEqual([]);
            sign.mockRestore();
        });

        it('is accepted when its code reads as empty bytes, as a key with no code', async () => {
            codeReads.code.set(where(CONNECTED), '0x');
            codeReads.code.set(where(10), '0x');

            await (await account()).setupRecovery(TWO_OF_TWO);

            expect(backend.submitted).toHaveLength(1);
        });

        it('is accepted when it is an EIP-7702 delegated key, whose code is a delegation', async () => {
            codeReads.code.set(where(CONNECTED), `0xef0100${'12'.repeat(20)}`);
            codeReads.code.set(where(10), `0xEF0100${'34'.repeat(20)}`);

            await (await account()).setupRecovery(TWO_OF_TWO);

            expect(backend.submitted).toHaveLength(1);
        });

        it('is refused with a retryable error when its code cannot be read, rather than taken as a key', async () => {
            codeReads.code.set(where(10), new Error('rpc down'));

            await expect((await account()).setupRecovery(TWO_OF_TWO)).rejects.toMatchObject({
                code: -32603,
                message: expect.stringContaining(
                    `Could not check whether guardian ${G2_ADDRESS} is a contract on chain 10; try again`
                ),
            });

            expect(backend.submitted).toEqual([]);
        });

        it('is not read when the change only removes guardians or changes the threshold', async () => {
            backend.chains = [chain(CONNECTED, { recoveries: [method(G1), method(G2)], threshold: 2 })];

            await (await account()).setupRecovery({ recoveries: [{ commitment: G1, delay: 60 }], threshold: 1 });

            expect(codeReads.asked).toEqual([]);
            expect(backend.submitted).toHaveLength(1);
        });

        it('is not read for a passkey guardian', async () => {
            const passkey =
                '0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5' as Hex;

            await (
                await account()
            ).setupRecovery({
                recoveries: [
                    { commitment: G1, delay: 60 },
                    { commitment: passkey, delay: 60 },
                ],
                threshold: 1,
            });

            expect(codeReads.asked).toEqual([]);
            expect(backend.submitted).toHaveLength(1);
        });
    });
});

describe('syncRecovery', () => {
    const EMPTY = { threshold: 1, recoveries: [] };

    it("copies the base network's guardians to a network that is behind, with one signature", async () => {
        backend.chains = [chain(CONNECTED), chain(10, EMPTY), chain(8453, NOT_DEPLOYED)];
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        const result = await opened.syncRecovery();

        expect(sign).toHaveBeenCalledTimes(1);
        const [batch] = backend.submitted;
        expect(backend.submitted).toHaveLength(1);
        expect(batch.chainIds).toEqual([10]);
        expect(batch.ops).toEqual([addRecoveryOp({ commitment: G1, delay: 60 })]);
        expect(await signerOf(batch)).toBe(OWNER.address);
        expect(result).toEqual({
            batches: [
                { batchId: BATCH_ID, chainIds: [10], chains: [{ chainId: 10, status: 'PENDING', txHash: null }] },
            ],
            skipped: [],
        });
        sign.mockRestore();
    });

    it('signs one batch for each group of networks that differ from the base the same way', async () => {
        backend.chains = [
            chain(CONNECTED),
            chain(10, EMPTY),
            chain(8453, { recoveries: [method(G2)] }),
            chain(42_161, EMPTY),
        ];
        ownerReads.owned = new Map([CONNECTED, 10, 8453, 42_161].map((chainId) => [chainId, true]));
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        const result = await opened.syncRecovery();

        expect(sign).toHaveBeenCalledTimes(2);
        expect(backend.submitted.map((batch) => batch.chainIds)).toEqual([[10, 42_161], [8453]]);
        expect(backend.submitted[1].ops).toEqual([
            addRecoveryOp({ commitment: G1, delay: 60 }),
            expect.objectContaining({ opType: AdminOpType.REMOVE_RECOVERY }),
        ]);
        expect(result.batches.map(({ chainIds }) => chainIds)).toEqual([[10, 42_161], [8453]]);
        sign.mockRestore();
    });

    it('repairs only the networks asked for', async () => {
        backend.chains = [chain(CONNECTED), chain(10, EMPTY), chain(8453, EMPTY)];
        ownerReads.owned.set(8453, true);

        await (await account()).syncRecovery({ chainIds: [8453] });

        expect(backend.submitted.map((batch) => batch.chainIds)).toEqual([[8453]]);
    });

    it('signs and sends nothing when every network already holds the base config', async () => {
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        const result = await opened.syncRecovery();

        expect(result).toEqual({ batches: [], skipped: [] });
        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    it('leaves a network where the key is not an owner, and one that did not answer, as they are and says so', async () => {
        backend.chains = [chain(CONNECTED), chain(10, EMPTY), unreachable(8453)];
        ownerReads.owned.set(10, false);

        const result = await (await account()).syncRecovery();

        expect(result).toEqual({
            batches: [],
            skipped: [
                { chainId: 10, reason: 'not-owner' },
                { chainId: 8453, reason: 'unreachable' },
            ],
        });
        expect(backend.submitted).toEqual([]);
    });

    it('refuses before any signature when an address guardian it copies is a contract on a network it goes to', async () => {
        backend.chains = [chain(CONNECTED), chain(10, EMPTY)];
        codeReads.code.set(`10:${getAddress(`0x${G1.slice(26)}`).toLowerCase()}`, '0x6080604052');
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(opened.syncRecovery()).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('is a contract on chain 10'),
        });

        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });
});

describe('getRecoveryNetworks', () => {
    it('says which networks a change would reach and why the others would not', async () => {
        backend.chains[1] = chain(10, { recoveries: [method(G2)] });

        const { base, networks } = await (await account()).getRecoveryNetworks();

        expect(base?.chainId).toBe(CONNECTED);
        expect(networks.map(({ chainId, status }) => [chainId, status])).toEqual([
            [CONNECTED, 'ready'],
            [10, 'out-of-sync'],
            [8453, 'not-deployed'],
        ]);
    });

    it('marks a network that did not answer as unreachable, not as undeployed or unenrolled, and no transaction fixes it', async () => {
        backend.chains = [chain(CONNECTED), unreachable(10)];

        const { networks } = await (await account({ eip7702: true })).getRecoveryNetworks();

        expect(networks.map(({ chainId, status }) => [chainId, status])).toEqual([
            [CONNECTED, 'ready'],
            [10, 'unreachable'],
        ]);
        expect(networks[1].enabledByTransaction).toBeUndefined();
    });

    it.each([
        [
            'a 7702 account, whose sends delegate it and add the manager and itself',
            () => account({ eip7702: true }),
            ['not-deployed', 'not-available', 'not-owner'],
        ],
        ['a local-key account, whose sends add the manager', () => account(), ['not-deployed', 'not-available']],
        [
            'a passkey account whose starting owners hold the manager',
            () => passkeyAccount(deriveAccountRecordV2(PUBLIC_KEY)),
            ['not-deployed'],
        ],
        ['a passkey account created before recovery', () => passkeyAccount(deriveAccountRecordV1(PUBLIC_KEY)), []],
    ])('marks the networks one transaction would fix, for %s', async (_, open, fixed) => {
        backend.chains = [
            chain(CONNECTED, NOT_DEPLOYED),
            chain(10, { enrolled: false, threshold: 1, recoveries: [] }),
            chain(8453),
            chain(42_161),
        ];
        ownerReads.owned = new Map([[42_161, true]]);

        const { networks } = await (await open()).getRecoveryNetworks();

        expect(networks.map(({ status }) => status)).toEqual(['not-deployed', 'not-available', 'not-owner', 'ready']);
        expect(networks.filter((network) => network.enabledByTransaction).map(({ status }) => status)).toEqual(fixed);
    });
});

describe('cancelRecovery', () => {
    it('relays one cancel op to the chains where the request is pending or requested', async () => {
        const result = await (await account()).cancelRecovery(REQUEST_ID);

        const [batch] = backend.submitted;
        expect(batch.chainIds).toEqual([CONNECTED, 10]);
        expect(batch.ops.map((op) => op.opType)).toEqual([AdminOpType.CANCEL_REQUEST]);
        expect(decodeAbiParameters(parseAbiParameters('bytes32 requestId'), batch.ops[0].data)[0]).toBe(REQUEST_ID);
        expect(await signerOf(batch)).toBe(OWNER.address);
        expect(result.door).toBe('relay');
        expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('signs a cancel that stays submittable a day less ten minutes, so a backend clock ten minutes behind still takes it', async () => {
        const before = Math.floor(Date.now() / 1000);
        await (await account()).cancelRecovery(REQUEST_ID);
        const after = Math.floor(Date.now() / 1000);

        const [batch] = backend.submitted;
        expect(batch.expiry).toBeGreaterThanOrEqual(before + 85_800);
        expect(batch.expiry).toBeLessThanOrEqual(after + 85_800);
        // The backend refuses an expiry more than 86,400 s after its own clock.
        expect(batch.expiry - before + 600).toBeLessThanOrEqual(86_400);
    });

    it('relays the cancel again to a network where an earlier cancel did not land', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'CANCEL_NOT_DELIVERED'],
            [10, 'CANCELLED'],
        ]);

        await (await account()).cancelRecovery(REQUEST_ID);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
        expect(backend.submitted[0].ops.map((op) => op.opType)).toEqual([AdminOpType.CANCEL_REQUEST]);
    });

    it.each<CeremonyChainStatus>(['COLLECTING', 'QUEUE_BLOCKED', 'NOT_INCLUDED', 'DISABLED'])(
        'leaves out a network where the request is %s, with nothing there to cancel',
        async (status) => {
            backend.ceremony = ceremony([
                [CONNECTED, 'REQUESTED'],
                [10, status],
            ]);

            await (await account()).cancelRecovery(REQUEST_ID);

            expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
        }
    );

    it('refuses a request that is pending nowhere, and sends nothing', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'EXECUTED'],
            [10, 'CANCELLED'],
        ]);
        requestReads.held = new Map();

        await expect((await account()).cancelRecovery(REQUEST_ID)).rejects.toMatchObject({
            code: -32602,
            message: `Recovery request ${REQUEST_ID} is not pending on any chain`,
        });

        expect(backend.submitted).toEqual([]);
        expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('names only the networks where the request may be pending when it cannot cancel, not those with nothing to cancel', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'DISABLED'],
            [10, 'EXECUTED'],
        ]);

        await expect((await account()).cancelRecovery(REQUEST_ID)).rejects.toMatchObject({
            code: -32602,
            message: `Recovery request ${REQUEST_ID} cannot be cancelled on any network where it may be pending: chain ${CONNECTED} switched-off`,
        });

        expect(backend.submitted).toEqual([]);
    });

    it('relays the cancel for an EIP-7702 account too', async () => {
        const result = await (await account({ eip7702: true })).cancelRecovery(REQUEST_ID);

        expect(sendTransaction).not.toHaveBeenCalled();
        expect(backend.submitted[0].chainIds).toEqual([CONNECTED, 10]);
        expect(result.door).toBe('relay');
    });

    it('leaves out a pending network where the signing key is not an owner', async () => {
        ownerReads.owned.set(10, false);

        await (await account()).cancelRecovery(REQUEST_ID);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
    });

    it('refuses when the signing key owns the account on none of the pending networks, and sends nothing', async () => {
        ownerReads.owned = new Map();

        await expect((await account()).cancelRecovery(REQUEST_ID)).rejects.toMatchObject({ code: -32602 });

        expect(backend.submitted).toEqual([]);
    });

    it('reports every network of the request: where the cancel was requested and why each other was skipped', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'REQUESTED'],
            [10, 'PENDING'],
            [8453, 'EXECUTED'],
        ]);

        const result = await (await account()).cancelRecovery(REQUEST_ID);

        expect(result.batchId).toBe(BATCH_ID);
        expect(result.networks).toEqual([
            { chainId: CONNECTED, status: 'cancel-requested' },
            { chainId: 10, status: 'cancel-requested' },
            { chainId: 8453, status: 'skipped', reason: 'nothing-to-cancel' },
        ]);
    });

    it('reads the request from the manager on every network of the request', async () => {
        await (await account()).cancelRecovery(REQUEST_ID);

        expect(requestReads.asked).toEqual(
            [CONNECTED, 10, 8453].map((chainId) => ({ chainId, address: RECOVERY_MANAGER_ADDRESS, args: [REQUEST_ID] }))
        );
    });

    it('reports a pending network where the signing key is not an owner, rather than drop it', async () => {
        ownerReads.owned.set(10, false);

        const result = await (await account()).cancelRecovery(REQUEST_ID);

        expect(result.networks).toContainEqual({ chainId: 10, status: 'skipped', reason: 'not-owner' });
    });

    it('leaves out, and reports, a network the ceremony says is switched off, though the manager holds the request there', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'REQUESTED'],
            [10, 'DISABLED'],
        ]);
        requestReads.held.set(10, EXECUTE_AT);

        const result = await (await account()).cancelRecovery(REQUEST_ID);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
        expect(result.networks).toContainEqual({ chainId: 10, status: 'skipped', reason: 'switched-off' });
    });

    it('leaves out, and reports, a network the config read leaves out, since it lists only the networks that are on', async () => {
        backend.chains = [chain(CONNECTED)];

        const result = await (await account()).cancelRecovery(REQUEST_ID);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
        expect(result.networks).toContainEqual({ chainId: 10, status: 'skipped', reason: 'switched-off' });
    });

    it.each<CeremonyChainStatus>(['FAILED', 'NOT_INCLUDED', 'SKIPPED', 'EXPIRED'])(
        'cancels where the manager holds the request though the backend says %s there',
        async (status) => {
            backend.ceremony = ceremony([
                [CONNECTED, 'REQUESTED'],
                [10, status],
            ]);
            requestReads.held.set(10, EXECUTE_AT);

            const result = await (await account()).cancelRecovery(REQUEST_ID);

            expect(backend.submitted[0].chainIds).toEqual([CONNECTED, 10]);
            expect(result.networks).toContainEqual({ chainId: 10, status: 'cancel-requested' });
        }
    );

    it('reports a network it could not read as unreachable, never as one with nothing to cancel', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'REQUESTED'],
            [10, 'FAILED'],
        ]);
        requestReads.held.set(10, new Error('rpc down'));

        const result = await (await account()).cancelRecovery(REQUEST_ID);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
        expect(result.networks).toContainEqual({ chainId: 10, status: 'skipped', reason: 'unreachable' });
    });

    it('still cancels where the backend says the request is waiting though the manager could not be read', async () => {
        requestReads.held.set(CONNECTED, new Error('rpc down'));

        await (await account()).cancelRecovery(REQUEST_ID);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED, 10]);
    });

    it('leaves out a network whose request landed and is gone, which the backend would refuse the whole batch for', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'REQUESTED'],
            [10, 'REQUESTED'],
        ]);

        const result = await (await account()).cancelRecovery(REQUEST_ID);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
        expect(result.networks).toContainEqual({ chainId: 10, status: 'skipped', reason: 'nothing-to-cancel' });
    });

    it('decides every network as recoveryCancelNetworks does from the same reads, and relays to exactly the ones it includes', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'REQUESTED'],
            [10, 'REQUESTED'],
            [8453, 'FAILED'],
            [1, 'DISABLED'],
        ]);
        backend.chains = [chain(CONNECTED), chain(10), chain(8453)];
        requestReads.held = new Map([
            [CONNECTED, EXECUTE_AT],
            [10, EXECUTE_AT],
            [8453, EXECUTE_AT],
            [1, EXECUTE_AT],
        ]);
        ownerReads.owned = new Map<number, boolean | Error>([
            [CONNECTED, true],
            [10, false],
            [8453, new Error('rpc down')],
        ]);

        const result = await (await account()).cancelRecovery(REQUEST_ID);

        const onChain = await readRecoveryRequestNetworks(backend.ceremony);
        const readable = recoveryCancelOwnershipChainIds(backend.ceremony, onChain, backend.chains);
        const owned = new Map<number, boolean | null>(
            readable.map((chainId) => {
                const answer = ownerReads.owned.get(chainId);
                return [chainId, answer instanceof Error ? null : (answer ?? false)];
            })
        );
        expect(result.networks).toEqual(recoveryCancelNetworks(backend.ceremony, onChain, backend.chains, owned));
        expect(result.networks).toEqual([
            { chainId: CONNECTED, status: 'cancel-requested' },
            { chainId: 10, status: 'skipped', reason: 'not-owner' },
            { chainId: 8453, status: 'skipped', reason: 'unreachable' },
            { chainId: 1, status: 'skipped', reason: 'switched-off' },
        ]);
        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
    });

    it('reports a network whose owner read fails as unreachable and cancels on the others', async () => {
        ownerReads.owned.set(10, new Error('rpc down'));

        const result = await (await account()).cancelRecovery(REQUEST_ID);

        expect(backend.submitted[0].chainIds).toEqual([CONNECTED]);
        expect(result.networks).toContainEqual({ chainId: 10, status: 'skipped', reason: 'unreachable' });
    });

    it('refuses a ceremony that does not hash to the request id, before anything is read on chain or signed', async () => {
        backend.ceremony.salt = `0x${'33'.repeat(32)}`;
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(opened.cancelRecovery(REQUEST_ID)).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('does not match'),
        });

        expect(requestReads.asked).toEqual([]);
        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    it('refuses a request for another account, before anything is read on chain or signed', async () => {
        const other = '0x00000000000000000000000000000000000000aa' as const;
        backend.ceremony = {
            ...backend.ceremony,
            account: other,
            requestId: computeRequestId(other, G2, CEREMONY_SALT),
        };

        await expect((await account()).cancelRecovery(backend.ceremony.requestId)).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('is not for this account'),
        });

        expect(requestReads.asked).toEqual([]);
        expect(backend.submitted).toEqual([]);
    });

    it('refuses, naming each network and why, when no network where the request may be pending can take the cancel', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'DISABLED'],
            [10, 'REQUESTED'],
        ]);
        requestReads.held.set(10, EXECUTE_AT);
        ownerReads.owned.set(10, false);

        const error = await (await account()).cancelRecovery(REQUEST_ID).catch((e: unknown) => e);

        expect(error).toMatchObject({
            code: -32602,
            message: expect.stringContaining(`chain ${CONNECTED} switched-off, chain 10 not-owner`),
            data: {
                networks: [
                    { chainId: CONNECTED, status: 'skipped', reason: 'switched-off' },
                    { chainId: 10, status: 'skipped', reason: 'not-owner' },
                ],
            },
        });
        expect(backend.submitted).toEqual([]);
    });
});

describe('getRecovery', () => {
    it('returns the config per chain and the requests that can still complete', async () => {
        const state = await (await account()).getRecovery();

        expect(state).toEqual({
            chains: backend.chains,
            pending: [
                {
                    ...backend.ceremony,
                    onChain: [
                        { chainId: CONNECTED, pending: true, executeAt: '2026-11-02T00:00:00.000Z' },
                        { chainId: 10, pending: false, executeAt: null },
                        { chainId: 8453, pending: false, executeAt: null },
                    ],
                },
            ],
            closedWithValidApprovals: [],
            pendingIncomplete: false,
            recentIncomplete: false,
        });
        // The open requests through the backend's filter, and the recent ones whatever their status.
        const lists = vi.mocked(restCall).mock.calls.filter((call) => call[0] === 'LIST_CEREMONIES');
        expect(lists.map((call) => call[2])).toEqual([{ account: ACCOUNT, pending: 'true' }, { account: ACCOUNT }]);
    });

    it('follows nextCursor through every page of the pending list', async () => {
        const created = Date.parse(backend.ceremony.createdAt);
        const open = Array.from({ length: 60 }, (_, i) => ({
            ...backend.ceremony,
            requestId: `0x${(i + 1).toString(16).padStart(64, '0')}` as Hex,
            createdAt: new Date(created - i * 60_000).toISOString(),
        }));
        holdsList(open);

        const { pending } = await (await account()).getRecovery();

        expect(pending.map(({ requestId }) => requestId)).toEqual(open.map(({ requestId }) => requestId));
        const lists = vi
            .mocked(restCall)
            .mock.calls.filter(
                (call) => call[0] === 'LIST_CEREMONIES' && (call[2] as { pending?: string }).pending === 'true'
            );
        expect(lists.map((call) => call[2])).toEqual([
            { account: ACCOUNT, pending: 'true' },
            { account: ACCOUNT, pending: 'true', before: '50' },
        ]);
    });

    it('lists the open requests it read, and says there may be more, when the list runs past the page cap', async () => {
        // The pending filter reads 500 requests a page, so the cap ends it after 10,000.
        const created = Date.parse(backend.ceremony.createdAt);
        const ended = Array.from({ length: 500 * MAX_CEREMONY_LIST_PAGES + 20 }, (_, i) => ({
            ...ceremony([[CONNECTED, 'EXPIRED']]),
            requestId: `0x${(i + 1).toString(16).padStart(64, '0')}` as Hex,
            createdAt: new Date(created - (i + 1) * 60_000).toISOString(),
        }));
        holdsList([backend.ceremony, ...ended]);

        const state = await (await account()).getRecovery();

        expect(state.pending.map(({ requestId }) => requestId)).toEqual([REQUEST_ID]);
        expect(state.pendingIncomplete).toBe(true);
        expect(state.recentIncomplete).toBe(false);
        const filtered = vi
            .mocked(restCall)
            .mock.calls.filter(
                (call) => call[0] === 'LIST_CEREMONIES' && (call[2] as { pending?: string }).pending === 'true'
            );
        expect(filtered).toHaveLength(MAX_CEREMONY_LIST_PAGES);
    });

    it('marks the networks where the manager holds the request, whatever the backend reports there', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'FAILED'],
            [10, 'DISABLED'],
        ]);
        requestReads.held = new Map([[10, EXECUTE_AT]]);

        const { pending } = await (await account()).getRecovery();

        // The request's own networks, then every other network of the account's recovery config.
        expect(pending[0].onChain).toEqual([
            { chainId: CONNECTED, pending: false, executeAt: null },
            { chainId: 10, pending: true, executeAt: '2026-11-02T00:00:00.000Z' },
            { chainId: 8453, pending: false, executeAt: null },
        ]);
    });

    it('marks a network it could not read with pending null, never false, and still answers', async () => {
        requestReads.held.set(10, new Error('rpc down'));

        const { pending } = await (await account()).getRecovery();

        expect(pending[0].onChain).toContainEqual({ chainId: 10, pending: null, executeAt: null });
    });

    it('answers exactly as wallet_getRecovery does for the same account, the on-chain marks included', async () => {
        backend.ceremony = ceremony([
            [CONNECTED, 'FAILED'],
            [10, 'DISABLED'],
        ]);
        requestReads.held = new Map<number, bigint | Error>([
            [10, EXECUTE_AT],
            [CONNECTED, new Error('rpc down')],
        ]);

        const state = await (await account()).getRecovery();
        const answered = await handleGetRecoveryRequest(
            { method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] },
            'api-key'
        );

        expect(answered).toEqual(state);
        expect(answered.pending[0].onChain).toEqual([
            { chainId: CONNECTED, pending: null, executeAt: null },
            { chainId: 10, pending: true, executeAt: '2026-11-02T00:00:00.000Z' },
            { chainId: 8453, pending: false, executeAt: null },
        ]);
    });
});

describe('Account.startRecovery', () => {
    // The new passkey the recovering user creates on the new device
    const NEW_PUBLIC_KEY = `0x${'5a'.repeat(64)}` as Hex;
    const NEW_CREDENTIAL = 'new-cred';

    let storage: ReturnType<typeof createMemoryStorage>;

    beforeEach(() => {
        storage = createMemoryStorage();
        vi.mocked(createPasskeyUtils).mockReset();
        vi.mocked(createPasskeyUtils).mockResolvedValue({
            credentialId: NEW_CREDENTIAL,
            publicKey: NEW_PUBLIC_KEY,
            webAuthnAccount: { type: 'webAuthn', publicKey: NEW_PUBLIC_KEY } as never,
            authenticator: {},
        });
    });

    const start = () =>
        Account.startRecovery(
            { chainId: CONNECTED, apiKey: 'api-key', rpId: 'example.com', storage },
            { account: ACCOUNT, username: 'alice' }
        );

    function sent(route: string) {
        return vi.mocked(restCall).mock.calls.filter((call) => call[0] === route);
    }

    it.each([
        ['no network has the account', [chain(CONNECTED, NOT_DEPLOYED)]],
        ['the manager is an owner nowhere', [chain(CONNECTED, { enrolled: false })]],
        [
            'no network holds a recovery method',
            [chain(CONNECTED, { threshold: 1, recoveries: [] }), chain(10, { threshold: 1, recoveries: [] })],
        ],
    ])('refuses before any passkey prompt when %s', async (_, chains) => {
        backend.chains = chains;

        await expect(start()).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('Recovery is not set up for this account'),
        });

        expect(createPasskeyUtils).not.toHaveBeenCalled();
        expect(sent('CREATE_CEREMONY')).toEqual([]);
        expect(sent('ADD_ACCOUNT_PASSKEY')).toEqual([]);
    });

    it('fails with a typed backend error before any passkey prompt when the config read answers no chains, rather than saying recovery is not set up', async () => {
        vi.mocked(restCall).mockImplementation((async (route: string) => {
            if (route === 'GET_RECOVERY_CONFIG') return { configs: [] };
            throw new Error(`unexpected route ${route}`);
        }) as never);

        const error = await start().catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RecoveryBackendError);
        expect(error).toMatchObject({ code: 'unknown', route: 'GET_RECOVERY_CONFIG' });
        expect(createPasskeyUtils).not.toHaveBeenCalled();
        expect(sent('CREATE_CEREMONY')).toEqual([]);
    });

    it('refuses before any passkey prompt when no network that answered has recovery and another did not answer', async () => {
        backend.chains = [chain(CONNECTED, NOT_DEPLOYED), unreachable(10)];

        await expect(start()).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('chain 10 did not answer'),
        });

        expect(createPasskeyUtils).not.toHaveBeenCalled();
        expect(sent('CREATE_CEREMONY')).toEqual([]);
    });

    it('names every network that did not answer when none that answered has recovery', async () => {
        backend.chains = [chain(CONNECTED, NOT_DEPLOYED), unreachable(10), unreachable(8453)];

        await expect(start()).rejects.toMatchObject({
            code: -32602,
            message:
                'Could not tell whether recovery is set up for this account: chain 10, 8453 did not answer; try again',
        });
    });

    it.each([
        ['no name', undefined],
        ['a blank name', '   '],
        ['a name of 101 characters', 'a'.repeat(101)],
    ])('refuses %s for the new passkey before anything is read or prompted', async (_, username) => {
        await expect(
            Account.startRecovery(
                { chainId: CONNECTED, apiKey: 'api-key', rpId: 'example.com', storage },
                { account: ACCOUNT, username: username as string }
            )
        ).rejects.toMatchObject({
            code: -32602,
            message: 'The username for the new passkey must be between 1 and 100 characters',
        });

        expect(vi.mocked(restCall)).not.toHaveBeenCalled();
        expect(createPasskeyUtils).not.toHaveBeenCalled();
    });

    it('takes a name of 100 characters for the new passkey', async () => {
        const name = 'a'.repeat(100);

        await Account.startRecovery(
            { chainId: CONNECTED, apiKey: 'api-key', rpId: 'example.com', storage },
            { account: ACCOUNT, username: name }
        );

        expect(vi.mocked(createPasskeyUtils).mock.calls[0][0]).toBe(name);
    });

    it('names the new passkey and its link with the username trimmed, the name the length rule was checked on', async () => {
        const name = `  ${'a'.repeat(100)}  `;

        await Account.startRecovery(
            { chainId: CONNECTED, apiKey: 'api-key', rpId: 'example.com', storage },
            { account: ACCOUNT, username: name }
        );

        expect(vi.mocked(createPasskeyUtils).mock.calls[0][0]).toBe('a'.repeat(100));
        const [[, , body]] = sent('ADD_ACCOUNT_PASSKEY');
        expect(body).toEqual({ credentialId: NEW_CREDENTIAL, publicKey: NEW_PUBLIC_KEY, displayName: 'a'.repeat(100) });
    });

    it("creates the passkey with the app's native passkey functions when it hands them over, as on React Native", async () => {
        await Account.startRecovery(
            {
                chainId: CONNECTED,
                apiKey: 'api-key',
                rpId: 'example.com',
                storage,
                nativeCreateFn: vi.fn(),
                nativeGetFn: vi.fn(),
            },
            { account: ACCOUNT, username: 'alice' }
        );

        const [, , , createFn, nativeCreateFn, getFn] = vi.mocked(createPasskeyUtils).mock.calls[0];
        expect(createFn).toBeUndefined();
        expect(nativeCreateFn).toEqual(expect.any(Function));
        expect(getFn).toEqual(expect.any(Function));
    });

    it('creates the passkey under the JAW relying party name when the app names none', async () => {
        await start();

        expect(vi.mocked(createPasskeyUtils).mock.calls[0].slice(0, 3)).toEqual(['alice', 'example.com', 'JAW']);
    });

    it('opens the request when a network that answered has recovery, though another did not answer', async () => {
        backend.chains = [unreachable(CONNECTED), chain(10)];

        await start();

        expect(sent('CREATE_CEREMONY')).toHaveLength(1);
    });

    it("opens a request whose subject is the new passkey's public key, with a fresh salt", async () => {
        const started = await start();

        const [[, method, request, headers]] = sent('CREATE_CEREMONY');
        const { account: requested, subject, salt } = request as CreateCeremonyRequest;
        expect(method).toBe('POST');
        expect(headers).toEqual({ 'x-api-key': 'api-key' });
        expect(requested).toBe(ACCOUNT);
        expect(subject).toBe(NEW_PUBLIC_KEY);
        expect(size(salt)).toBe(32);
        expect(started).toEqual({
            requestId: computeRequestId(ACCOUNT, NEW_PUBLIC_KEY, salt),
            account: ACCOUNT,
            subject: NEW_PUBLIC_KEY,
            salt,
            expiry: '2026-11-08T00:00:00.000Z',
            credentialId: NEW_CREDENTIAL,
            publicKey: NEW_PUBLIC_KEY,
        });
    });

    it('creates the passkey with the configured relying party', async () => {
        await Account.startRecovery(
            { chainId: CONNECTED, apiKey: 'api-key', rpId: 'example.com', rpName: 'Example', storage },
            { account: ACCOUNT, username: 'alice' }
        );

        expect(vi.mocked(createPasskeyUtils).mock.calls[0].slice(0, 3)).toEqual(['alice', 'example.com', 'Example']);
    });

    it('links the new passkey to the account being recovered, once the request is open', async () => {
        await start();

        const routes = vi.mocked(restCall).mock.calls.map((call) => call[0]);
        expect(routes.indexOf('ADD_ACCOUNT_PASSKEY')).toBeGreaterThan(routes.indexOf('CREATE_CEREMONY'));
        const [[, method, body, headers, pathParams]] = sent('ADD_ACCOUNT_PASSKEY');
        expect(method).toBe('POST');
        expect(body).toEqual({ credentialId: NEW_CREDENTIAL, publicKey: NEW_PUBLIC_KEY, displayName: 'alice' });
        expect(headers).toEqual({ 'x-api-key': 'api-key' });
        expect(pathParams).toEqual({ address: ACCOUNT });
    });

    it("adds nothing to this device's stored accounts and signs nobody in", async () => {
        await start();

        expect(storage.getItem('accounts') ?? []).toEqual([]);
        expect(storage.getItem('authState')).toBeFalsy();
    });

    it('fails, saying the request is open and carrying its id and the new passkey, when the backend refuses the link after the request was opened', async () => {
        // What restCall throws for the wallet API's 404: its free text as the message, the status on it.
        backend.linkError = Object.assign(new Error(`AccountNotFoundException: no account record for ${ACCOUNT}`), {
            status: 404,
        });

        const error = await start().catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RecoveryPasskeyNotLinkedError);
        const [[, , request]] = sent('CREATE_CEREMONY');
        const { subject, salt } = request as CreateCeremonyRequest;
        const requestId = computeRequestId(ACCOUNT, subject, salt);
        expect(error).toMatchObject({
            code: -32603,
            requestId,
            account: ACCOUNT,
            credentialId: NEW_CREDENTIAL,
            publicKey: NEW_PUBLIC_KEY,
            message: expect.stringContaining(`Recovery request ${requestId} is open`),
        });
        const { cause } = error as RecoveryPasskeyNotLinkedError;
        expect(cause).toBeInstanceOf(RecoveryBackendError);
        expect(cause).toMatchObject({
            code: 'account_not_found',
            status: 404,
            route: 'ADD_ACCOUNT_PASSKEY',
            stored: false,
        });
        expect(storage.getItem('accounts') ?? []).toEqual([]);
    });

    it.each([
        ['empty', ''],
        ['only spaces', '   '],
        ['longer than 100 characters', 'a'.repeat(101)],
    ])('refuses a username that is %s with -32602 before any passkey prompt or request', async (_, username) => {
        await expect(
            Account.startRecovery(
                { chainId: CONNECTED, apiKey: 'api-key', rpId: 'example.com', storage },
                { account: ACCOUNT, username }
            )
        ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('username') });

        expect(createPasskeyUtils).not.toHaveBeenCalled();
        expect(restCall).not.toHaveBeenCalled();
    });
});

describe('account.approveRecovery', () => {
    const SALT = `0x${'22'.repeat(32)}` as const;
    const OTHER_GUARDIAN = toOwnerBytes('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    // The account being recovered, which this account guards
    const RECOVERED = '0x00000000000000000000000000000000000000aa' as const;
    const REQUEST = computeRequestId(RECOVERED, G2, SALT);

    function guardian(commitment: Hex) {
        return {
            recoveryId: computeRecoveryId(RECOVERED, PROVIDER, commitment),
            provider: PROVIDER,
            commitment,
            delay: 60,
            recognized: true,
            approvedAt: null,
        };
    }

    beforeEach(() => {
        backend.ceremony = {
            ...ceremony([[CONNECTED, 'COLLECTING']]),
            requestId: REQUEST,
            account: RECOVERED,
            subject: G2,
            salt: SALT,
            threshold: 2,
            collected: 0,
            guardians: [guardian(OTHER_GUARDIAN), guardian(toOwnerBytes(OWNER.address))],
        };
        // Half a day into the ceremony, which opened 2026-10-31 and expires a day later.
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-10-31T12:00:00.000Z'));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function posted() {
        const call = vi.mocked(restCall).mock.calls.find(([route]) => route === 'APPROVE_CEREMONY');
        return call && { body: call[2] as { recoveryId: Hex; proof: Hex }, pathParams: call[4] };
    }

    it("signs the fetched ceremony with this account's key and posts it as that key's guardian", async () => {
        const approval = await (await account()).approveRecovery(REQUEST);

        expect(approval).toEqual({ collected: 1, threshold: 2, queued: false });
        const approved = posted();
        expect(approved?.pathParams).toEqual({ requestId: REQUEST });
        expect(approved?.body.recoveryId).toBe(computeRecoveryId(RECOVERED, PROVIDER, toOwnerBytes(OWNER.address)));
        const signer = await recoverTypedDataAddress({
            ...recoverTypedData({ account: RECOVERED, subject: G2, salt: SALT, expiry: backend.ceremony.expiry }),
            signature: approved?.body.proof ?? '0x',
        });
        expect(signer).toBe(OWNER.address);
    });

    it('refuses when this key is not a guardian, before anything is signed or posted', async () => {
        backend.ceremony.guardians = [guardian(OTHER_GUARDIAN)];
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(opened.approveRecovery(REQUEST)).rejects.toMatchObject({ code: -32602 });

        expect(sign).not.toHaveBeenCalled();
        expect(posted()).toBeUndefined();
        sign.mockRestore();
    });

    it('refuses a ceremony whose id does not hash from its own tuple, before anything is signed', async () => {
        backend.ceremony.salt = `0x${'33'.repeat(32)}`;
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(opened.approveRecovery(REQUEST)).rejects.toMatchObject({ code: -32602 });

        expect(sign).not.toHaveBeenCalled();
        expect(posted()).toBeUndefined();
        sign.mockRestore();
    });

    it('signs the ceremony the guardian was shown, with no second read', async () => {
        const shown = { ...backend.ceremony };
        const opened = await account();
        vi.mocked(restCall).mockClear();

        await opened.approveRecovery(REQUEST, shown);

        expect(vi.mocked(restCall).mock.calls.map(([route]) => route)).toEqual(['APPROVE_CEREMONY']);
        const signer = await recoverTypedDataAddress({
            ...recoverTypedData({ account: RECOVERED, subject: G2, salt: SALT, expiry: shown.expiry }),
            signature: posted()?.body.proof ?? '0x',
        });
        expect(signer).toBe(OWNER.address);
    });

    it('refuses a shown ceremony that is not the one the request id names, before anything is signed', async () => {
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(
            opened.approveRecovery(REQUEST, { ...backend.ceremony, subject: `0x${'55'.repeat(64)}` })
        ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('does not match') });

        expect(sign).not.toHaveBeenCalled();
        expect(posted()).toBeUndefined();
        sign.mockRestore();
    });

    it('refuses a ceremony whose expiry has passed, before anything is signed', async () => {
        vi.setSystemTime(new Date('2026-11-01T00:00:01.000Z'));
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(opened.approveRecovery(REQUEST)).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('can no longer be approved'),
        });

        expect(sign).not.toHaveBeenCalled();
        sign.mockRestore();
    });
});

describe('listOwners', () => {
    const OLD_PASSKEY = PUBLIC_KEY;
    const SLOTS = [
        toOwnerBytes(OWNER.address),
        '0x',
        toOwnerBytes(PERMISSIONS_MANAGER_ADDRESS),
        toOwnerBytes(RECOVERY_MANAGER_ADDRESS),
        OLD_PASSKEY,
    ] as Hex[];

    beforeEach(() => {
        slotReads.slots = SLOTS;
    });

    it('reads every slot up to the next index on the connected network, leaving out the removed ones', async () => {
        const owners = await (await account()).listOwners();

        expect(owners.map(({ index, ownerBytes }) => [index, ownerBytes])).toEqual([
            [0, SLOTS[0]],
            [2, SLOTS[2]],
            [3, SLOTS[3]],
            [4, OLD_PASSKEY],
        ]);
        expect(slotReads.asked).toEqual([
            { chainId: CONNECTED, address: ACCOUNT, functionName: 'nextOwnerIndex', args: undefined },
            ...[0n, 1n, 2n, 3n, 4n].map((index) => ({
                chainId: CONNECTED,
                address: ACCOUNT,
                functionName: 'ownerAtIndex',
                args: [index],
            })),
        ]);
    });

    it("marks this account's own signing key, the permissions manager and the recovery manager", async () => {
        const owners = await (await account()).listOwners();

        expect(owners.map(({ kind }) => kind)).toEqual(['signer', 'permissions-manager', 'recovery-manager', 'other']);
    });

    it("marks a passkey account's passkey as its signing key", async () => {
        slotReads.slots = [toOwnerBytes(RECOVERY_MANAGER_ADDRESS), PUBLIC_KEY];

        const owners = await (await passkeyAccount(deriveAccountRecordV2(PUBLIC_KEY))).listOwners();

        expect(owners.map(({ kind }) => kind)).toEqual(['recovery-manager', 'signer']);
    });

    it('fails with -32603 when the owners cannot be read', async () => {
        slotReads.error = new Error('rpc down');

        await expect((await account()).listOwners()).rejects.toMatchObject({
            code: -32603,
            message: expect.stringContaining(`on chain ${CONNECTED}`),
        });
    });
});

describe('removeOwner', () => {
    const OLD_PASSKEY = PUBLIC_KEY;

    beforeEach(() => {
        slotReads.slots = [
            toOwnerBytes(OWNER.address),
            '0x',
            toOwnerBytes(PERMISSIONS_MANAGER_ADDRESS),
            toOwnerBytes(RECOVERY_MANAGER_ADDRESS),
            OLD_PASSKEY,
        ];
        // The removal lands, and the network no longer lists the owner after it.
        vi.mocked(sendTransactionForResult).mockImplementation(async () => {
            ownerReads.owned.set(CONNECTED, false);
            return { transactionHash: TX_HASH, success: true, blockNumber: RECEIPT_BLOCK };
        });
    });

    /** The one call the account sent to itself. */
    function sentCall() {
        expect(sendTransactionForResult).toHaveBeenCalledTimes(1);
        const [, calls, chain] = vi.mocked(sendTransactionForResult).mock.calls[0];
        expect(calls).toHaveLength(1);
        return { ...calls[0], chainId: chain.id };
    }

    it('sends, from the account on the connected network, its own removeOwnerAtIndex with the slot and the owner', async () => {
        const hash = await (await account()).removeOwner(OLD_PASSKEY);

        expect(hash).toBe(TX_HASH);
        const call = sentCall();
        expect(call.to).toBe(ACCOUNT);
        expect(call.chainId).toBe(CONNECTED);
        expect(decodeFunctionData({ abi: justanAccountAbi, data: call.data as Hex })).toEqual({
            functionName: 'removeOwnerAtIndex',
            args: [4n, OLD_PASSKEY],
        });
    });

    it('resolves once the network no longer lists the owner at the block the removal landed in', async () => {
        await (await account()).removeOwner(OLD_PASSKEY);

        expect(ownerReads.asked).toEqual([{ chainId: CONNECTED, args: [OLD_PASSKEY], blockNumber: RECEIPT_BLOCK }]);
    });

    it('fails with OwnerNotRemovedError, naming the transaction, when the operation failed inside the transaction it landed in', async () => {
        vi.mocked(sendTransactionForResult).mockImplementation(async () => ({
            transactionHash: TX_HASH,
            success: false,
            blockNumber: RECEIPT_BLOCK,
        }));

        const error = await (await account()).removeOwner(OLD_PASSKEY).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(OwnerNotRemovedError);
        expect(error).toMatchObject({
            code: -32003,
            ownerBytes: OLD_PASSKEY,
            chainId: CONNECTED,
            transactionHash: TX_HASH,
            data: {
                name: 'OwnerNotRemovedError',
                ownerBytes: OLD_PASSKEY,
                chainId: CONNECTED,
                transactionHash: TX_HASH,
            },
        });
    });

    it('fails with OwnerNotRemovedError when the network still lists the owner at the block the removal landed in', async () => {
        vi.mocked(sendTransactionForResult).mockImplementation(async () => ({
            transactionHash: TX_HASH,
            success: true,
            blockNumber: RECEIPT_BLOCK,
        }));

        await expect((await account()).removeOwner(OLD_PASSKEY)).rejects.toBeInstanceOf(OwnerNotRemovedError);
    });

    it('fails with -32603 naming the transaction, never resolving, when the owners cannot be read after the removal landed', async () => {
        vi.mocked(sendTransactionForResult).mockImplementation(async () => {
            ownerReads.owned.set(CONNECTED, new Error('header not found'));
            return { transactionHash: TX_HASH, success: true, blockNumber: RECEIPT_BLOCK };
        });

        await expect((await account()).removeOwner(OLD_PASSKEY)).rejects.toMatchObject({
            code: -32603,
            data: { transactionHash: TX_HASH },
        });
    });

    it('takes an owner by its 20-byte address too', async () => {
        const other = '0x00000000000000000000000000000000000000cc' as const;
        slotReads.slots = [toOwnerBytes(OWNER.address), toOwnerBytes(other)];

        await (await account()).removeOwner(other);

        expect(decodeFunctionData({ abi: justanAccountAbi, data: sentCall().data as Hex }).args).toEqual([
            1n,
            toOwnerBytes(other),
        ]);
    });

    it.each([
        ['the key this account signs with', () => toOwnerBytes(OWNER.address), 'the key this account signs with'],
        ['the permissions manager', () => toOwnerBytes(PERMISSIONS_MANAGER_ADDRESS), 'the permissions manager'],
        ['the recovery manager', () => RECOVERY_MANAGER_ADDRESS, 'the recovery manager'],
    ])('refuses with -32602 to remove %s, before anything is read or sent', async (_, owner, named) => {
        const opened = await account();

        await expect(opened.removeOwner(owner())).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining(`Cannot remove ${named}`),
        });

        expect(slotReads.asked).toEqual([]);
        expect(sendTransactionForResult).not.toHaveBeenCalled();
        expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('refuses with -32602 an owner that is not there, and sends nothing', async () => {
        const stranger = toOwnerBytes('0x00000000000000000000000000000000000000dd');

        await expect((await account()).removeOwner(stranger)).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('is not an owner of this account'),
        });

        expect(sendTransactionForResult).not.toHaveBeenCalled();
        expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('refuses with -32602 to remove the last owner, and sends nothing', async () => {
        slotReads.slots = ['0x', OLD_PASSKEY];

        await expect((await account()).removeOwner(OLD_PASSKEY)).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('last owner'),
        });

        expect(sendTransactionForResult).not.toHaveBeenCalled();
        expect(sendTransaction).not.toHaveBeenCalled();
    });

    it('refuses with -32602 owner bytes of any other length', async () => {
        await expect((await account()).removeOwner('0x1234')).rejects.toMatchObject({ code: -32602 });

        expect(sendTransactionForResult).not.toHaveBeenCalled();
        expect(sendTransaction).not.toHaveBeenCalled();
    });
});

/** A request closed everywhere, cancelled on the connected network, whose approvals are valid for a week. */
function closedRequest(approvers: Hex[]): Ceremony {
    const closed = ceremony([]);
    return {
        ...closed,
        expiry: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        chains: [
            {
                chainId: CONNECTED,
                status: 'CANCELLED',
                executeAt: null,
                requestTxHash: TX_HASH,
                executeTxHash: null,
                reason: null,
            },
        ],
        guardians: [G1, G2].map((commitment) => ({
            ...method(commitment),
            approvedAt: approvers.includes(commitment) ? '2026-12-01T00:00:00.000Z' : null,
        })),
    };
}

describe('getRecovery, in two groups', () => {
    it('lists as open a request the backend calls failed while a manager holds it, opened within the approval lifetime', async () => {
        backend.ceremony = {
            ...ceremony([[CONNECTED, 'FAILED']]),
            createdAt: new Date(Date.now() - 86_400_000).toISOString(),
            expiry: new Date(Date.now() + 29 * 86_400_000).toISOString(),
        };
        requestReads.held = new Map([[10, EXECUTE_AT]]);

        const { pending, closedWithValidApprovals } = await (await account()).getRecovery();

        expect(pending.map(({ requestId }) => requestId)).toEqual([REQUEST_ID]);
        expect(pending[0].onChain).toContainEqual({
            chainId: 10,
            pending: true,
            executeAt: '2026-11-02T00:00:00.000Z',
        });
        expect(closedWithValidApprovals).toEqual([]);
    });

    // A request the backend lists as closed is read only while it is recent.
    it.fails('lists as open a request a network still holds after its approvals expired', async () => {
        // Opened on 2026-10-31, its approvals expired on 2026-11-01; the backend calls it failed.
        backend.ceremony = ceremony([[CONNECTED, 'FAILED']]);
        requestReads.held = new Map([[10, EXECUTE_AT]]);

        const { pending } = await (await account()).getRecovery();

        expect(pending.map(({ requestId }) => requestId)).toEqual([REQUEST_ID]);
    });

    it('lists a cancelled request whose approvals have not expired as closed with valid approvals', async () => {
        backend.ceremony = closedRequest([G1]);
        requestReads.held = new Map();

        const { pending, closedWithValidApprovals } = await (await account()).getRecovery();

        expect(pending).toEqual([]);
        expect(closedWithValidApprovals).toEqual([
            expect.objectContaining({ requestId: REQUEST_ID, expiry: backend.ceremony.expiry, thresholdReached: true }),
        ]);
    });
});

describe('a recovery change while approvals for this account are still valid', () => {
    const EMPTY = { threshold: 1, recoveries: [] };

    beforeEach(() => {
        requestReads.held = new Map();
    });

    it('refuses a repair that copies the guardians the approvals reach to a network where the request was never opened', async () => {
        backend.chains = [chain(CONNECTED), chain(10, EMPTY)];
        backend.ceremony = closedRequest([G1]);
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        const error = await opened.syncRecovery().catch((e: unknown) => e);

        expect(error).toMatchObject({
            code: -32602,
            data: { openableRequests: [{ requestId: REQUEST_ID, expiry: backend.ceremony.expiry, chainIds: [10] }] },
        });
        expect((error as Error).message).toContain(backend.ceremony.expiry);
        expect((error as Error).message).toMatch(/Wait until .* or change the guardians/);
        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    it('names the request and its expiry in the repair plan, without signing', async () => {
        backend.chains = [chain(CONNECTED), chain(10, EMPTY)];
        backend.ceremony = closedRequest([G1]);

        const plan = await (await account()).getRecoverySyncPlan();

        expect(plan.openableRequests).toEqual([
            { requestId: REQUEST_ID, expiry: backend.ceremony.expiry, chainIds: [10] },
        ]);
        expect(backend.submitted).toEqual([]);
    });

    it('repairs once the caller acknowledges the request it would let be opened', async () => {
        backend.chains = [chain(CONNECTED), chain(10, EMPTY)];
        backend.ceremony = closedRequest([G1]);

        const result = await (await account()).syncRecovery({ acknowledgeOpenableRequests: [REQUEST_ID] });

        expect(result.batches.map(({ chainIds }) => chainIds)).toEqual([[10]]);
    });

    it('repairs when the approvals do not reach the threshold copied', async () => {
        backend.chains = [chain(CONNECTED, { recoveries: [method(G1), method(G2)], threshold: 2 }), chain(10, EMPTY)];
        backend.ceremony = closedRequest([G1]);

        const result = await (await account()).syncRecovery();

        expect(result.batches.map(({ chainIds }) => chainIds)).toEqual([[10]]);
    });

    it('refuses a setup that lowers the threshold to what the approvals reach, naming only the networks where the request was never opened', async () => {
        const twoOfTwo = { recoveries: [method(G1), method(G2)], threshold: 2 };
        backend.chains = [chain(CONNECTED, twoOfTwo), chain(10, twoOfTwo)];
        backend.ceremony = closedRequest([G1]);
        const oneOfTwo = { ...TWO_OF_TWO, threshold: 1 };

        const error = await (await account()).setupRecovery(oneOfTwo).catch((e: unknown) => e);

        expect(error).toMatchObject({
            code: -32602,
            data: { openableRequests: [{ requestId: REQUEST_ID, expiry: backend.ceremony.expiry, chainIds: [10] }] },
        });
        expect(backend.submitted).toEqual([]);
        expect((await (await account()).getRecoverySetupPlan(oneOfTwo)).openableRequests).toEqual([
            { requestId: REQUEST_ID, expiry: backend.ceremony.expiry, chainIds: [10] },
        ]);

        await (await account()).setupRecovery(oneOfTwo, { acknowledgeOpenableRequests: [REQUEST_ID] });
        expect(backend.submitted.map((batch) => batch.chainIds)).toEqual([[CONNECTED, 10]]);
    });

    it('counts as reaching the threshold approvals whose guardians could not be read', async () => {
        backend.chains = [chain(CONNECTED, { recoveries: [method(G1), method(G2)], threshold: 2 }), chain(10, EMPTY)];
        backend.ceremony = { ...closedRequest([]), guardians: null };

        await expect((await account()).syncRecovery()).rejects.toMatchObject({
            code: -32602,
            data: { openableRequests: [expect.objectContaining({ requestId: REQUEST_ID, chainIds: [10] })] },
        });
    });
});

describe('the config a change is planned from', () => {
    it('refuses, before anything is signed, a config whose guardian ids the backend swapped', async () => {
        const [first, second] = [method(G1), method(G2)];
        backend.chains = [
            chain(CONNECTED, {
                recoveries: [
                    { ...first, recoveryId: second.recoveryId },
                    { ...second, recoveryId: first.recoveryId },
                ],
                threshold: 1,
            }),
        ];
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        const error = await opened
            .setupRecovery({ recoveries: [{ commitment: G2, delay: 60 }], threshold: 1 })
            .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RecoveryConfigMismatchError);
        expect(error).toMatchObject({ chainId: CONNECTED, mismatch: 'recovery-id', code: -32603 });
        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    it('refuses, naming the network, a setup when a manager on chain holds other guardians than the backend answered', async () => {
        managerReads.overrides.set(10, {
            recoveries: [{ provider: PROVIDER, commitment: G2, delay: 60 }],
            threshold: 1,
        });
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        const error = await opened.setupRecovery(TWO_OF_TWO).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RecoveryConfigMismatchError);
        expect(error).toMatchObject({ chainId: 10, mismatch: 'chain' });
        expect((error as Error).message).toContain('chain 10');
        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    it('refuses a setup when a manager on chain holds another threshold than the backend answered', async () => {
        managerReads.overrides.set(CONNECTED, {
            recoveries: [{ provider: PROVIDER, commitment: G1, delay: 60 }],
            threshold: 2,
        });

        await expect((await account()).setupRecovery(TWO_OF_TWO)).rejects.toMatchObject({
            name: 'RecoveryConfigMismatchError',
            chainId: CONNECTED,
        });
        expect(backend.submitted).toEqual([]);
    });

    it('reads the guardians and threshold on chain at the base and every network a repair writes to', async () => {
        backend.chains = [chain(CONNECTED), chain(10, { threshold: 1, recoveries: [] })];

        await (await account()).syncRecovery();

        expect(new Set(managerReads.asked.map(({ chainId, functionName }) => `${chainId}:${functionName}`))).toEqual(
            new Set([
                `${CONNECTED}:getRecoveries`,
                `${CONNECTED}:recoveryThreshold`,
                '10:getRecoveries',
                '10:recoveryThreshold',
            ])
        );
        expect(managerReads.asked.every(({ args }) => (args as unknown[])[0] === ACCOUNT)).toBe(true);
    });

    it('refuses a repair when the network it repairs holds other guardians on chain than the backend answered', async () => {
        backend.chains = [chain(CONNECTED), chain(10, { threshold: 1, recoveries: [] })];
        managerReads.overrides.set(10, {
            recoveries: [{ provider: PROVIDER, commitment: G2, delay: 60 }],
            threshold: 1,
        });

        await expect((await account()).syncRecovery()).rejects.toMatchObject({ chainId: 10, mismatch: 'chain' });
        expect(backend.submitted).toEqual([]);
    });

    it('fails with a retryable -32603, and signs nothing, when the guardians on chain cannot be read', async () => {
        managerReads.overrides.set(10, new Error('rpc down'));

        await expect((await account()).setupRecovery(TWO_OF_TWO)).rejects.toMatchObject({
            code: -32603,
            message: expect.stringContaining('chain 10'),
        });
        expect(backend.submitted).toEqual([]);
    });
});

describe('the plan a screen showed', () => {
    it('signs a setup exactly as shown', async () => {
        const opened = await account();
        const plan = await opened.getRecoverySetupPlan(TWO_OF_TWO);

        await opened.setupRecovery(TWO_OF_TWO, { expected: plan });

        expect(backend.submitted.map(({ ops, chainIds }) => ({ ops, chainIds }))).toEqual([
            { ops: plan.ops, chainIds: plan.chainIds },
        ]);
    });

    it('refuses a setup that changed since it was shown, and signs nothing', async () => {
        const opened = await account();
        const plan = await opened.getRecoverySetupPlan(TWO_OF_TWO);
        backend.chains = [chain(CONNECTED, { recoveries: [method(G2)] }), chain(10, { recoveries: [method(G2)] })];
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(opened.setupRecovery(TWO_OF_TWO, { expected: plan })).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('changed since it was shown'),
        });
        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    it('refuses a setup shown going to other networks than it would now', async () => {
        const opened = await account();
        const plan = await opened.getRecoverySetupPlan(TWO_OF_TWO);

        await expect(
            opened.setupRecovery(TWO_OF_TWO, { expected: { ...plan, chainIds: [CONNECTED] } })
        ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('changed since it was shown') });
        expect(backend.submitted).toEqual([]);
    });

    it('refuses a repair whose groups changed since they were shown, and signs nothing', async () => {
        backend.chains = [chain(CONNECTED), chain(10, { threshold: 1, recoveries: [] })];
        const opened = await account();
        const plan = await opened.getRecoverySyncPlan();
        backend.chains = [chain(CONNECTED), chain(10, { recoveries: [method(G2)] })];

        await expect(opened.syncRecovery({ expected: plan })).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('changed since it was shown'),
        });
        expect(backend.submitted).toEqual([]);
    });

    it('repairs exactly as shown', async () => {
        backend.chains = [chain(CONNECTED), chain(10, { threshold: 1, recoveries: [] })];
        const opened = await account();
        const plan = await opened.getRecoverySyncPlan();

        await opened.syncRecovery({ expected: plan });

        expect(backend.submitted.map(({ ops, chainIds }) => ({ ops, chainIds }))).toEqual(
            plan.groups.map(({ ops, chainIds }) => ({ ops, chainIds }))
        );
    });
});

describe('a repair that stops after its first group', () => {
    it('fails with the batches already relayed, their ids and networks, as typed data', async () => {
        const EMPTY = { threshold: 1, recoveries: [] };
        backend.chains = [chain(CONNECTED), chain(10, EMPTY), chain(8453, { recoveries: [method(G2)] })];
        ownerReads.owned.set(8453, true);
        const served = vi.mocked(restCall).getMockImplementation();
        let submits = 0;
        vi.mocked(restCall).mockImplementation((async (route: string, ...rest: unknown[]) => {
            if (route === 'SUBMIT_ADMIN_BATCH' && ++submits === 2) {
                throw Object.assign(new Error('quota_exceeded: account'), { status: 429 });
            }
            return (served as (...args: unknown[]) => unknown)(route, ...rest);
        }) as never);

        const error = await (await account()).syncRecovery().catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RecoverySyncIncompleteError);
        const sent = [
            { batchId: BATCH_ID, chainIds: [10], chains: [{ chainId: 10, status: 'PENDING', txHash: null }] },
        ];
        expect((error as RecoverySyncIncompleteError).sent).toEqual(sent);
        expect((error as RecoverySyncIncompleteError).data).toMatchObject({
            name: 'RecoverySyncIncompleteError',
            sent,
            cause: { code: 'quota_exceeded' },
        });
        expect((error as RecoverySyncIncompleteError).cause).toBeInstanceOf(RecoveryBackendError);
    });

    it('fails with the error itself when the first group fails, since nothing was relayed', async () => {
        backend.chains = [chain(CONNECTED), chain(10, { threshold: 1, recoveries: [] })];
        const served = vi.mocked(restCall).getMockImplementation();
        vi.mocked(restCall).mockImplementation((async (route: string, ...rest: unknown[]) => {
            if (route === 'SUBMIT_ADMIN_BATCH')
                throw Object.assign(new Error('quota_exceeded: account'), { status: 429 });
            return (served as (...args: unknown[]) => unknown)(route, ...rest);
        }) as never);

        await expect((await account()).syncRecovery()).rejects.toBeInstanceOf(RecoveryBackendError);
    });
});

describe('an address guardian that is this account', () => {
    it('is refused as a smart account, though it has no code yet, before anything is signed', async () => {
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(
            opened.setupRecovery({ recoveries: [{ commitment: toOwnerBytes(ACCOUNT), delay: 60 }], threshold: 1 })
        ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining('is this account, a smart account') });
        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    it('is taken for an EIP-7702 account, whose address is a key', async () => {
        await (
            await account({ eip7702: true })
        ).setupRecovery({
            recoveries: [{ commitment: toOwnerBytes(ACCOUNT), delay: 60 }],
            threshold: 1,
        });

        expect(backend.submitted).toHaveLength(1);
    });
});

describe('cancelRecoveryOnNetwork', () => {
    it('sends the manager’s cancel from the account on the connected network once the manager there holds the request, and reads it gone after', async () => {
        requestReads.held = new Map([[CONNECTED, EXECUTE_AT]]);

        const result = await (await account()).cancelRecoveryOnNetwork(REQUEST_ID);

        expect(result).toEqual({ chainId: CONNECTED, transactionHash: TX_HASH, gone: true });
        // Read before sending, and again once the transaction succeeded, at the block it landed in.
        expect(requestReads.asked).toEqual([
            { chainId: CONNECTED, address: getAddress(RECOVERY_MANAGER_ADDRESS), args: [REQUEST_ID] },
            {
                chainId: CONNECTED,
                address: getAddress(RECOVERY_MANAGER_ADDRESS),
                args: [REQUEST_ID],
                blockNumber: RECEIPT_BLOCK,
            },
        ]);
        const [, calls, chain] = vi.mocked(sendTransactionForResult).mock.calls[0];
        expect(calls).toEqual([expect.objectContaining(buildCancelRecoveryRequestCall(REQUEST_ID))]);
        expect(chain.id).toBe(CONNECTED);
        expect(backend.submitted).toEqual([]);
    });

    it('fails with RecoveryNetworkCancelError, naming the transaction, when the transaction landed and reverted', async () => {
        requestReads.held = new Map([[CONNECTED, EXECUTE_AT]]);
        vi.mocked(sendTransactionForResult).mockImplementation(async () => ({
            transactionHash: TX_HASH,
            success: false,
            blockNumber: RECEIPT_BLOCK,
        }));

        const error = await (await account()).cancelRecoveryOnNetwork(REQUEST_ID).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RecoveryNetworkCancelError);
        expect(error).toMatchObject({
            code: -32003,
            requestId: REQUEST_ID,
            chainId: CONNECTED,
            transactionHash: TX_HASH,
            data: {
                name: 'RecoveryNetworkCancelError',
                requestId: REQUEST_ID,
                chainId: CONNECTED,
                transactionHash: TX_HASH,
            },
        });
    });

    it('says the request is not gone when the manager still holds it after the transaction succeeded', async () => {
        requestReads.held = new Map([[CONNECTED, EXECUTE_AT]]);
        vi.mocked(sendTransactionForResult).mockImplementation(async () => ({
            transactionHash: TX_HASH,
            success: true,
            blockNumber: RECEIPT_BLOCK,
        }));

        expect(await (await account()).cancelRecoveryOnNetwork(REQUEST_ID)).toEqual({
            chainId: CONNECTED,
            transactionHash: TX_HASH,
            gone: false,
        });
    });

    it('says nothing is known of the request, never that it is still there, when the node has not reached the block the transaction landed in', async () => {
        requestReads.held = new Map([[CONNECTED, EXECUTE_AT]]);
        // The node answers the state before the transaction: it is one block behind it.
        requestReads.head = RECEIPT_BLOCK - 1n;
        vi.mocked(sendTransactionForResult).mockImplementation(async () => ({
            transactionHash: TX_HASH,
            success: true,
            blockNumber: RECEIPT_BLOCK,
        }));

        expect((await (await account()).cancelRecoveryOnNetwork(REQUEST_ID)).gone).toBeNull();
    });

    it('says nothing is known of the request, never that it is gone, when the read after the transaction fails', async () => {
        requestReads.held = new Map([[CONNECTED, EXECUTE_AT]]);
        vi.mocked(sendTransactionForResult).mockImplementation(async () => {
            requestReads.held.set(CONNECTED, new Error('rpc down'));
            return { transactionHash: TX_HASH, success: true, blockNumber: RECEIPT_BLOCK };
        });

        expect((await (await account()).cancelRecoveryOnNetwork(REQUEST_ID)).gone).toBeNull();
    });

    it('refuses with -32602, and sends nothing, when the manager on this network holds no such request', async () => {
        requestReads.held = new Map();

        await expect((await account()).cancelRecoveryOnNetwork(REQUEST_ID)).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining(`not pending on chain ${CONNECTED}`),
        });
        expect(sendTransactionForResult).not.toHaveBeenCalled();
    });

    it('fails with a retryable -32603, and sends nothing, when the request cannot be read', async () => {
        requestReads.held = new Map([[CONNECTED, new Error('rpc down')]]);

        await expect((await account()).cancelRecoveryOnNetwork(REQUEST_ID)).rejects.toMatchObject({ code: -32603 });
        expect(sendTransactionForResult).not.toHaveBeenCalled();
    });

    it('refuses with -32602 a request id that is not 32 bytes of hex, before anything is read', async () => {
        await expect((await account()).cancelRecoveryOnNetwork('0x1234')).rejects.toMatchObject({ code: -32602 });
        expect(requestReads.asked).toEqual([]);
        expect(sendTransactionForResult).not.toHaveBeenCalled();
    });
});

describe('the requests a recovery change is checked against', () => {
    const DAY = 86_400_000;
    const EMPTY = { threshold: 1, recoveries: [] };

    /**
     * A list entry opened `days` ago, its approvals valid for 30 days from then, with these
     * statuses; `landed` when its request transaction landed on each of them.
     */
    function listedRequest(
        n: number,
        days: number,
        statuses: Array<[number, CeremonyChainStatus]>,
        landed = false
    ): CeremonyListEntry {
        const created = Date.now() - days * DAY;
        return {
            requestId: `0x${n.toString(16).padStart(64, '0')}` as Hex,
            account: ACCOUNT,
            subject: G2,
            expiry: new Date(created + 30 * DAY).toISOString(),
            createdAt: new Date(created).toISOString(),
            chains: statuses.map(([chainId, status]) => ({
                chainId,
                status,
                executeAt: null,
                requestTxHash: landed ? TX_HASH : null,
                executeTxHash: null,
                reason: null,
            })),
        };
    }

    beforeEach(() => {
        requestReads.held = new Map();
    });

    it('plans and signs a setup for an account with 1,200 old requests and one open, asking at most for its acknowledgement', async () => {
        const old = Array.from({ length: 1_200 }, (_, i) => listedRequest(100 + i, 40 + i, [[CONNECTED, 'EXPIRED']]));
        const open = {
            ...closedRequest([G1]),
            chains: [{ ...closedRequest([G1]).chains[0], status: 'COLLECTING' as const, requestTxHash: null }],
        };
        backend.ceremony = open;
        holdsList([open, ...old]);
        backend.chains = [chain(CONNECTED, { recoveries: [method(G1), method(G2)], threshold: 2 })];
        const oneOfTwo = { ...TWO_OF_TWO, threshold: 1 };
        const opened = await account();

        const plan = await opened.getRecoverySetupPlan(oneOfTwo);
        expect(plan.unreadRequests).toBe(false);
        expect(plan.openableRequests).toEqual([{ requestId: REQUEST_ID, expiry: open.expiry, chainIds: [CONNECTED] }]);

        await expect(opened.setupRecovery(oneOfTwo)).rejects.toMatchObject({ code: -32602 });
        await opened.setupRecovery(oneOfTwo, { acknowledgeOpenableRequests: [REQUEST_ID] });
        expect(backend.submitted.map((batch) => batch.chainIds)).toEqual([[CONNECTED]]);
    });

    it('counts a request still collecting approvals: a setup that lowers the threshold to what they reach is refused until acknowledged', async () => {
        const collecting = {
            ...closedRequest([G1]),
            chains: [{ ...closedRequest([G1]).chains[0], status: 'COLLECTING' as const, requestTxHash: null }],
        };
        backend.ceremony = collecting;
        backend.chains = [chain(CONNECTED, { recoveries: [method(G1), method(G2)], threshold: 2 })];

        const error = await (await account()).setupRecovery({ ...TWO_OF_TWO, threshold: 1 }).catch((e: unknown) => e);

        expect(error).toMatchObject({
            code: -32602,
            data: {
                openableRequests: [{ requestId: REQUEST_ID, expiry: collecting.expiry, chainIds: [CONNECTED] }],
                unreadRequests: false,
            },
        });
        expect(backend.submitted).toEqual([]);
    });

    it('counts a request queued on one network on the other networks it could still be opened on', async () => {
        const queued = {
            ...closedRequest([G1]),
            chains: [{ ...closedRequest([G1]).chains[0], status: 'REQUESTED' as const }],
        };
        backend.ceremony = queued;
        requestReads.held = new Map([[CONNECTED, EXECUTE_AT]]);
        backend.chains = [chain(CONNECTED), chain(10, EMPTY)];

        const plan = await (await account()).getRecoverySyncPlan();

        expect(plan.openableRequests).toEqual([{ requestId: REQUEST_ID, expiry: queued.expiry, chainIds: [10] }]);
    });

    it.each<[string, unknown]>([
        ['an id that was not shown', [`0x${'99'.repeat(32)}`]],
        ['no id at all', []],
        ['the boolean an earlier version took', true],
    ])('refuses a change acknowledged with %s, and signs nothing', async (_, acknowledged) => {
        backend.ceremony = closedRequest([G1]);
        backend.chains = [chain(CONNECTED), chain(10, EMPTY)];
        const opened = await account();
        const sign = vi.spyOn(OWNER, 'sign');

        await expect(
            opened.syncRecovery({ acknowledgeOpenableRequests: acknowledged as readonly Hex[] })
        ).rejects.toMatchObject({
            code: -32602,
            data: { openableRequests: [expect.objectContaining({ requestId: REQUEST_ID })] },
        });
        expect(sign).not.toHaveBeenCalled();
        expect(backend.submitted).toEqual([]);
        sign.mockRestore();
    });

    it('takes the acknowledgement of a request id in any letter case', async () => {
        backend.ceremony = closedRequest([G1]);
        backend.chains = [chain(CONNECTED), chain(10, EMPTY)];

        const result = await (
            await account()
        ).syncRecovery({
            acknowledgeOpenableRequests: [REQUEST_ID.toUpperCase().replace('0X', '0x') as Hex],
        });

        expect(result.batches.map(({ chainIds }) => chainIds)).toEqual([[10]]);
    });

    it('counts approvals whose guardians could not be read only where the change adds a guardian or lowers a threshold', async () => {
        backend.ceremony = { ...closedRequest([]), guardians: null };
        const oneOfTwo = { recoveries: [method(G1), method(G2)], threshold: 1 };
        // Opened, and so spent, on the connected network; never on network 10.
        backend.chains = [chain(CONNECTED, oneOfTwo), chain(10, oneOfTwo)];
        const opened = await account();

        // Raising the threshold, then removing a guardian: neither lets approvals reach it.
        expect((await opened.getRecoverySetupPlan(TWO_OF_TWO)).openableRequests).toEqual([]);
        expect(
            (await opened.getRecoverySetupPlan({ recoveries: [{ commitment: G1, delay: 60 }], threshold: 1 }))
                .openableRequests
        ).toEqual([]);
        // Adding a guardian may.
        const G3 = toOwnerBytes('0xcccccccccccccccccccccccccccccccccccccccc');
        expect(
            (
                await opened.getRecoverySetupPlan({
                    recoveries: [...TWO_OF_TWO.recoveries, { commitment: G3, delay: 60 }],
                    threshold: 1,
                })
            ).openableRequests
        ).toEqual([expect.objectContaining({ requestId: REQUEST_ID, chainIds: [10] })]);
    });

    describe('when the recent requests could not be read in full', () => {
        beforeEach(() => {
            // More recent requests than the read follows, every one cancelled where it was opened.
            const recent = Array.from({ length: 50 * MAX_RECENT_REQUEST_PAGES + 1 }, (_, i) =>
                listedRequest(10 + i, 1, [[CONNECTED, 'CANCELLED']], true)
            );
            holdsList(recent);
            backend.chains = [chain(CONNECTED, { recoveries: [method(G1), method(G2)], threshold: 2 })];
        });

        it('says so in the plan of a change that adds a guardian or lowers a threshold, and goes ahead once acknowledged', async () => {
            const opened = await account();
            const oneOfTwo = { ...TWO_OF_TWO, threshold: 1 };

            expect((await opened.getRecoverySetupPlan(oneOfTwo)).unreadRequests).toBe(true);
            await expect(opened.setupRecovery(oneOfTwo)).rejects.toMatchObject({
                code: -32602,
                data: { unreadRequests: true },
            });
            await expect(
                opened.setupRecovery(oneOfTwo, { acknowledgeOpenableRequests: [`0x${'99'.repeat(32)}`] })
            ).rejects.toMatchObject({ code: -32602 });

            await opened.setupRecovery(oneOfTwo, { acknowledgeOpenableRequests: ['unread-requests'] });
            expect(backend.submitted).toHaveLength(1);
        });

        it('signs, with no acknowledgement, a change that only raises the threshold or removes a guardian', async () => {
            backend.chains = [chain(CONNECTED, { recoveries: [method(G1), method(G2)], threshold: 1 })];
            const opened = await account();

            expect((await opened.getRecoverySetupPlan(TWO_OF_TWO)).unreadRequests).toBe(false);
            await opened.setupRecovery(TWO_OF_TWO);
            expect(backend.submitted).toHaveLength(1);
        });

        it('still reads the account, with every open request', async () => {
            const state = await (await account()).getRecovery();

            expect(state.recentIncomplete).toBe(true);
        });
    });

    it(`reads the approvers of at most ${MAX_RECOVERY_APPROVER_READS} requests, a few at a time, and plans the rest as unread`, async () => {
        const recent = Array.from({ length: MAX_RECOVERY_APPROVER_READS + 5 }, (_, i) =>
            listedRequest(10 + i, 1, [[CONNECTED, 'CANCELLED']])
        );
        holdsList(recent);
        backend.chains = [chain(CONNECTED), chain(10, EMPTY)];
        let inFlight = 0;
        let most = 0;
        const served = vi.mocked(restCall).getMockImplementation()!;
        vi.mocked(restCall).mockImplementation((async (...args: Parameters<typeof restCall>) => {
            if (args[0] !== 'GET_CEREMONY') return await served(...args);
            inFlight++;
            most = Math.max(most, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 1));
            inFlight--;
            return await served(...args);
        }) as typeof restCall);

        const plan = await (await account()).getRecoverySyncPlan();

        expect(vi.mocked(restCall).mock.calls.filter((call) => call[0] === 'GET_CEREMONY')).toHaveLength(
            MAX_RECOVERY_APPROVER_READS
        );
        expect(most).toBeLessThanOrEqual(4);
        expect(plan.unreadRequests).toBe(true);
    });
});

describe('a guardian change that cannot let a request be opened', () => {
    const G3 = toOwnerBytes('0xcccccccccccccccccccccccccccccccccccccccc');
    const ONE_OF_TWO = { recoveries: [method(G1), method(G2)], threshold: 1 };

    /** Every read of the account's request list fails: the backend is down for that route. */
    function listDown() {
        const served = vi.mocked(restCall).getMockImplementation();
        vi.mocked(restCall).mockImplementation((async (...args: Parameters<typeof restCall>) => {
            if (args[0] === 'LIST_CEREMONIES') throw new Error('Service Unavailable');
            return await served?.(...args);
        }) as typeof restCall);
    }
    const listReads = () => vi.mocked(restCall).mock.calls.filter((call) => call[0] === 'LIST_CEREMONIES');

    beforeEach(() => {
        requestReads.held = new Map();
        listDown();
    });

    it.each([
        ['removes a guardian', { recoveries: [{ commitment: G1, delay: 60 }], threshold: 1 }],
        ['raises the threshold', TWO_OF_TWO],
        [
            'changes a wait',
            {
                recoveries: [
                    { commitment: G1, delay: 3_600 },
                    { commitment: G2, delay: 60 },
                ],
                threshold: 1,
            },
        ],
    ])(
        'signs a setup that only %s without reading the account’s requests, when they cannot be read at all',
        async (_, desired) => {
            backend.chains = [chain(CONNECTED, ONE_OF_TWO), chain(10, ONE_OF_TWO)];
            const opened = await account();

            const plan = await opened.getRecoverySetupPlan(desired);
            expect(plan).toMatchObject({ openableRequests: [], unreadRequests: false });
            await opened.setupRecovery(desired, { expected: plan });

            expect(backend.submitted.map((batch) => batch.chainIds)).toEqual([[CONNECTED, 10]]);
            expect(listReads()).toEqual([]);
        }
    );

    it('signs a repair that only removes a guardian without reading the account’s requests, when they cannot be read at all', async () => {
        // The connected network holds one guardian, network 10 one more: the repair removes it there.
        backend.chains = [chain(CONNECTED), chain(10, ONE_OF_TWO)];
        const opened = await account();

        const plan = await opened.getRecoverySyncPlan({ baseChainId: CONNECTED });
        expect(plan).toMatchObject({ openableRequests: [], unreadRequests: false });
        await opened.syncRecovery({ baseChainId: CONNECTED, expected: plan });

        expect(backend.submitted.map((batch) => batch.chainIds)).toEqual([[10]]);
        expect(listReads()).toEqual([]);
    });

    it('asks for the unread-requests acknowledgement, rather than fail, for a setup that adds a guardian when the requests cannot be read at all', async () => {
        backend.chains = [chain(CONNECTED, ONE_OF_TWO)];
        const desired = {
            recoveries: [...TWO_OF_TWO.recoveries, { commitment: G3, delay: 60 }],
            threshold: 1,
        };
        const opened = await account();

        expect(await opened.getRecoverySetupPlan(desired)).toMatchObject({
            openableRequests: [],
            unreadRequests: true,
        });
        await expect(opened.setupRecovery(desired)).rejects.toMatchObject({
            code: -32602,
            data: { openableRequests: [], unreadRequests: true },
        });
        expect(backend.submitted).toEqual([]);

        await opened.setupRecovery(desired, { acknowledgeOpenableRequests: ['unread-requests'] });
        expect(backend.submitted.map((batch) => batch.chainIds)).toEqual([[CONNECTED]]);
        expect(listReads().length).toBeGreaterThan(0);
    });

    it('asks for the unread-requests acknowledgement for a repair that adds guardians when the requests cannot be read at all', async () => {
        backend.chains = [chain(CONNECTED), chain(10, { threshold: 1, recoveries: [] })];
        const opened = await account();

        await expect(opened.syncRecovery()).rejects.toMatchObject({
            code: -32602,
            data: { unreadRequests: true },
        });

        await opened.syncRecovery({ acknowledgeOpenableRequests: ['unread-requests'] });
        expect(backend.submitted.map((batch) => batch.chainIds)).toEqual([[10]]);
    });

    it(`asks for the unread-requests acknowledgement for a setup that lowers a threshold when the open requests run past ${MAX_CEREMONY_LIST_PAGES} pages`, async () => {
        const created = Date.now() - 40 * 86_400_000;
        holdsList(
            Array.from({ length: 500 * MAX_CEREMONY_LIST_PAGES + 20 }, (_, i) => ({
                ...ceremony([[CONNECTED, 'EXPIRED']]),
                requestId: `0x${(i + 1).toString(16).padStart(64, '0')}` as Hex,
                createdAt: new Date(created - i * 60_000).toISOString(),
            }))
        );
        backend.chains = [chain(CONNECTED, { recoveries: [method(G1), method(G2)], threshold: 2 })];
        const oneOfTwo = { ...TWO_OF_TWO, threshold: 1 };
        const opened = await account();

        expect((await opened.getRecoverySetupPlan(oneOfTwo)).unreadRequests).toBe(true);
        await expect(opened.setupRecovery(oneOfTwo)).rejects.toMatchObject({ code: -32602 });

        await opened.setupRecovery(oneOfTwo, { acknowledgeOpenableRequests: ['unread-requests'] });
        expect(backend.submitted).toHaveLength(1);
    });
});

describe('the network a recovery change is planned from', () => {
    const OTHER = { recoveries: [method(G2)], threshold: 1 };

    beforeEach(() => {
        requestReads.held = new Map();
        backend.pages = [[]];
    });

    it('says a tie is a tie, lists every config it could be, and plans from the network the caller names', async () => {
        backend.chains = [chain(CONNECTED), chain(10, OTHER)];
        ownerReads.owned = new Map([
            [CONNECTED, true],
            [10, true],
        ]);
        const opened = await account();

        const networks = await opened.getRecoveryNetworks();
        expect(networks.baseChoice).toBe('tie');
        expect(networks.baseOptions?.map((option) => option.chainIds)).toEqual([[10], [CONNECTED]]);

        const plan = await opened.getRecoverySyncPlan({ baseChainId: 10 });
        expect(plan.base?.chainId).toBe(10);
        expect(plan.groups.map((group) => group.chainIds)).toEqual([[CONNECTED]]);

        await opened.syncRecovery({ baseChainId: 10, expected: plan });
        expect(backend.submitted.map((batch) => batch.chainIds)).toEqual([[CONNECTED]]);
    });

    it('says a strict majority is one', async () => {
        backend.chains = [chain(CONNECTED), chain(10), chain(8453, OTHER)];
        ownerReads.owned = new Map([
            [CONNECTED, true],
            [10, true],
            [8453, true],
        ]);

        const networks = await (await account()).getRecoveryNetworks();

        expect(networks.baseChoice).toBe('majority');
        expect(networks.baseOptions?.map((option) => option.chainIds)).toEqual([[10, CONNECTED], [8453]]);
    });

    it.each<[string, number]>([
        ['a network that cannot take a change', 8453],
        ['a network the account does not use', 1],
    ])('refuses with -32602 a base on %s, and signs nothing', async (_, baseChainId) => {
        backend.chains = [chain(CONNECTED), chain(10, OTHER), chain(8453, NOT_DEPLOYED)];
        const opened = await account();

        await expect(opened.getRecoverySyncPlan({ baseChainId })).rejects.toMatchObject({ code: -32602 });
        await expect(opened.setupRecovery(TWO_OF_TWO, { baseChainId })).rejects.toMatchObject({ code: -32602 });
        expect(backend.submitted).toEqual([]);
    });

    it('refuses with -32602 a base on a network that holds no guardians', async () => {
        backend.chains = [chain(CONNECTED), chain(10, { threshold: 1, recoveries: [] })];

        await expect((await account()).getRecoverySyncPlan({ baseChainId: 10 })).rejects.toMatchObject({
            code: -32602,
        });
    });
});
