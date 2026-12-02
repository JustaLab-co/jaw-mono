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
    getAddress,
    parseAbiParameters,
    recoverTypedDataAddress,
    size,
    type Address,
    type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Account, RecoveryPasskeyNotLinkedError } from './Account.js';
import { sendTransaction } from './smartAccount.js';
import { restCall } from '../api/index.js';
import { SIGNATURE_RECOVERY_PROVIDER_ADDRESS } from '../constants.js';
import { createMemoryStorage } from '../storage-manager/index.js';
import { PasskeyRegistrationError, createPasskeyUtils } from '../passkey-manager/utils.js';
import { deriveAccountRecordV1, deriveAccountRecordV2, type AccountRecord } from './accountRecord.js';
import {
    AdminOpType,
    computeRecoveryId,
    computeRequestId,
    MAX_CEREMONY_LIST_PAGES,
    RecoveryListIncompleteError,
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
    getBundlerClient: vi.fn().mockReturnValue({}),
}));

vi.mock('../analytics/index.js', () => ({ logAccountIssuance: vi.fn() }));

// The device's passkey prompt: what the authenticator hands back for a new passkey.
vi.mock('../passkey-manager/utils.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../passkey-manager/utils.js')>()),
    createPasskeyUtils: vi.fn(),
}));

// The chain reads: whether the signing key owns the account on each network,
// and the code at a guardian's address. Only the client is faked; the requests
// it is asked to make are checked below.
const { ownerReads, codeReads } = vi.hoisted(() => ({
    ownerReads: { owned: new Map<number, boolean | Error>(), asked: [] as Array<{ chainId: number; args: unknown }> },
    codeReads: {
        /** By `${chainId}:${address}`, lowercase; no entry is an address with no code */
        code: new Map<string, `0x${string}` | Error>(),
        asked: [] as Array<{ chainId: number; address: string }>,
    },
}));
vi.mock('viem', async (importOriginal) => {
    const actual = await importOriginal<typeof import('viem')>();
    return {
        ...actual,
        createPublicClient: vi.fn(({ chain }: { chain: { id: number } }) => ({
            readContract: async ({ functionName, args }: { functionName: string; args: unknown }) => {
                if (functionName !== 'isOwnerBytes') throw new Error(`unexpected read ${functionName}`);
                ownerReads.asked.push({ chainId: chain.id, args });
                const owned = ownerReads.owned.get(chain.id) ?? false;
                if (owned instanceof Error) throw owned;
                return owned;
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
const REQUEST_ID = `0x${'cd'.repeat(32)}` as const;
const BATCH_ID = `0x${'11'.repeat(32)}` as const;
const CONNECTED = 84_532;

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
        salt: `0x${'22'.repeat(32)}`,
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

/** What the backend holds for the account, and what it received. */
let backend: {
    chains: RecoveryChainConfig[];
    ceremony: Ceremony;
    /** The pending list, page by page; one page holding the ceremony when unset */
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
    vi.mocked(sendTransaction).mockClear();
    vi.mocked(restCall).mockReset();
    vi.mocked(restCall).mockImplementation((async (route: string, _method: string, request: unknown) => {
        switch (route) {
            case 'GET_RECOVERY_CONFIG':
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
                const { before } = request as { before?: string };
                const page = before === undefined ? 0 : Number(before);
                return { ceremonies: pages[page], nextCursor: page + 1 < pages.length ? String(page + 1) : null };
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

    it('sends nothing when the chain already holds the config', async () => {
        const same = { recoveries: [{ commitment: G1, delay: 60 }], threshold: 1 };

        const result = await (await account()).setupRecovery(same);

        expect(result).toEqual({ door: 'relay', chains: [] });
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

    it('asks each deployed network with the manager whether the signing key is an owner, and no other', async () => {
        await (await account()).setupRecovery(TWO_OF_TWO);

        expect(ownerReads.asked).toEqual([
            { chainId: CONNECTED, args: [toOwnerBytes(OWNER.address)] },
            { chainId: 10, args: [toOwnerBytes(OWNER.address)] },
        ]);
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

        expect(result).toEqual({ door: 'relay', chains: [] });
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

    it('fails before signing when a network cannot be read, rather than skip it or let it reject the batch', async () => {
        ownerReads.owned.set(10, new Error('rpc down'));

        await expect((await account()).setupRecovery(TWO_OF_TWO)).rejects.toMatchObject({
            code: -32603,
            message: expect.stringContaining('chain 10'),
        });

        expect(backend.submitted).toEqual([]);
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

        await expect((await account()).cancelRecovery(REQUEST_ID)).rejects.toMatchObject({ code: -32602 });

        expect(backend.submitted).toEqual([]);
        expect(sendTransaction).not.toHaveBeenCalled();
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
});

describe('getRecovery', () => {
    it('returns the config per chain and the requests that can still complete', async () => {
        const state = await (await account()).getRecovery();

        expect(state).toEqual({ chains: backend.chains, pending: [backend.ceremony] });
        const list = vi.mocked(restCall).mock.calls.find((call) => call[0] === 'LIST_CEREMONIES');
        expect(list?.[2]).toEqual({ account: ACCOUNT, pending: 'true' });
    });

    it('follows nextCursor through every page of the pending list', async () => {
        const second = { ...backend.ceremony, requestId: `0x${'ef'.repeat(32)}` as Hex };
        const third = { ...backend.ceremony, requestId: `0x${'ab'.repeat(32)}` as Hex };
        backend.pages = [[backend.ceremony], [second], [third]];

        const { pending } = await (await account()).getRecovery();

        expect(pending.map(({ requestId }) => requestId)).toEqual([REQUEST_ID, second.requestId, third.requestId]);
        const lists = vi.mocked(restCall).mock.calls.filter((call) => call[0] === 'LIST_CEREMONIES');
        expect(lists.map((call) => call[2])).toEqual([
            { account: ACCOUNT, pending: 'true' },
            { account: ACCOUNT, pending: 'true', before: '1' },
            { account: ACCOUNT, pending: 'true', before: '2' },
        ]);
    });

    it('rejects with RecoveryListIncompleteError when the list runs past the page cap, rather than answer with part of it', async () => {
        backend.pages = Array.from({ length: MAX_CEREMONY_LIST_PAGES + 1 }, () => []);

        const error = await (await account()).getRecovery().catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RecoveryListIncompleteError);
        expect((error as RecoveryListIncompleteError).account).toBe(ACCOUNT);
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

    it('refuses before any passkey prompt when no network that answered has recovery and another did not answer', async () => {
        backend.chains = [chain(CONNECTED, NOT_DEPLOYED), unreachable(10)];

        await expect(start()).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('chain 10 did not answer'),
        });

        expect(createPasskeyUtils).not.toHaveBeenCalled();
        expect(sent('CREATE_CEREMONY')).toEqual([]);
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
        backend.linkError = new Error('404');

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
        expect((error as RecoveryPasskeyNotLinkedError).cause).toBeInstanceOf(PasskeyRegistrationError);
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
