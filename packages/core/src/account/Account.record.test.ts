/**
 * Which account record each Account entry point resolves, and what it leaves
 * in storage. The real PasskeyManager runs over in-memory storage; only the
 * WebAuthn ceremony, the backend and the chain are faked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Hex } from 'viem';
import { Account, AccountNotOnNetworkError, RecoveryNotFinishedError } from './Account.js';
import { createSmartAccount } from './smartAccount.js';
import { deriveAccountRecordV1, deriveAccountRecordV2, type AccountRecord } from './accountRecord.js';
import { resolveStoredAccountAddress } from './storedAccountRecord.js';
import { createMemoryStorage } from '../storage-manager/index.js';
import type { PasskeyAccount } from '../passkey-manager/index.js';
import {
    PasskeyLookupError,
    authenticateWithWebAuthnUtils,
    createPasskeyUtils,
    fetchAccountRecordFromBackend,
    importPasskeyUtils,
    lookupPasskeyFromBackend,
    registerPasskeyInBackend,
} from '../passkey-manager/utils.js';

vi.mock('../passkey-manager/utils.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../passkey-manager/utils.js')>()),
    authenticateWithWebAuthnUtils: vi.fn(),
    createPasskeyUtils: vi.fn(),
    importPasskeyUtils: vi.fn(),
    registerPasskeyInBackend: vi.fn(),
    lookupPasskeyFromBackend: vi.fn(),
    fetchAccountRecordFromBackend: vi.fn(),
}));

vi.mock('./smartAccount.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./smartAccount.js')>()),
    createSmartAccount: vi.fn(async (_signer: unknown, _client: unknown, record?: AccountRecord) => {
        const address = record?.address ?? '0x0000000000000000000000000000000000000bad';
        return { address, getAddress: async () => address };
    }),
}));

vi.mock('../analytics/index.js', () => ({ logAccountIssuance: vi.fn() }));

// The chain reads: whether a key is an owner of an account, and the account's
// code. Only the client is faked; the read it is asked to make is recorded.
const { ownerReads } = vi.hoisted(() => ({
    ownerReads: {
        owner: false as boolean | Error,
        /** When set, answers the owner read per account address instead of `owner` */
        ownerOf: undefined as ((address: string) => Promise<boolean>) | undefined,
        asked: [] as Array<{ chainId: number; address: string; args: unknown }>,
        /** The account's code; undefined is an address with none */
        code: '0x6080' as `0x${string}` | undefined | Error,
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
            }: {
                address: string;
                functionName: string;
                args: unknown;
            }) => {
                if (functionName !== 'isOwnerBytes') throw new Error(`unexpected read ${functionName}`);
                ownerReads.asked.push({ chainId: chain.id, address, args });
                if (ownerReads.ownerOf) return await ownerReads.ownerOf(address);
                if (ownerReads.owner instanceof Error) throw ownerReads.owner;
                return ownerReads.owner;
            },
            getCode: async () => {
                if (ownerReads.code instanceof Error) throw ownerReads.code;
                return ownerReads.code;
            },
        })),
    };
});

// factory.getAddress([publicKey, permissionsManager], 0) on Base
const PUBLIC_KEY =
    '0x885d083da109f4ea0b626025ee5886d869f51817afad5a380f2b1fa9a35bccf8d52b9347c47495158ef458c338cdd15f7a902d357541d0e19d0b19e8f7ea0fd8' as Hex;
const ADDRESS = '0x1f4201aED7443a59a3f849E6A07dbF438FFB6C62';
// factory.getAddress([publicKey, permissionsManager, recoveryManager], 0) on Base
const ADDRESS_V2 = '0xEa08e2aB22b6610Fe8082D5795D8fCA1C7b68B7E';
const OTHER_PUBLIC_KEY =
    '0xdebc6e2f6d482a438e57b6f3c243c6d3899115b664a81a0da8c34e062748442745c98f217813ed30da51350a533b81210a98709f513f8707e113aba0f1a8e5c8' as Hex;

const CREDENTIAL_ID = 'cred-1';

function storedEntry(overrides: Partial<PasskeyAccount> = {}): PasskeyAccount {
    return {
        username: 'alice',
        credentialId: CREDENTIAL_ID,
        publicKey: PUBLIC_KEY,
        creationDate: '2026-09-01T00:00:00.000Z',
        isImported: false,
        ...overrides,
    };
}

function storageWith(entries: PasskeyAccount[]) {
    const storage = createMemoryStorage();
    storage.setItem('accounts', entries);
    return storage;
}

/** Storage that rejects every write of the stored accounts, as a full localStorage does. */
function fullStorageWith(entries: PasskeyAccount[]) {
    const storage = storageWith(entries);
    const setItem = storage.setItem.bind(storage);
    storage.setItem = (key: string, value: unknown) => {
        if (key === 'accounts') throw new DOMException('quota', 'QuotaExceededError');
        setItem(key, value);
    };
    return storage;
}

function storedAccounts(storage: ReturnType<typeof createMemoryStorage>): PasskeyAccount[] {
    return storage.getItem<PasskeyAccount[]>('accounts') ?? [];
}

/** The record createSmartAccount was last handed. */
function recordUsed(): AccountRecord | undefined {
    return vi.mocked(createSmartAccount).mock.calls.at(-1)?.[2];
}

const config = (storage: ReturnType<typeof createMemoryStorage>) => ({
    chainId: 8453,
    apiKey: 'k1',
    rpId: 'example.com',
    storage,
});

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authenticateWithWebAuthnUtils).mockResolvedValue({} as never);
    ownerReads.owner = false;
    ownerReads.ownerOf = undefined;
    ownerReads.asked = [];
    ownerReads.code = '0x6080';
});

describe('Account.get with a credential id', () => {
    it('derives the record for an entry stored before records existed, and stores it', async () => {
        const storage = storageWith([storedEntry({ address: ADDRESS })]);

        const account = await Account.get(config(storage), CREDENTIAL_ID);

        expect(account.address).toBe(ADDRESS);
        expect(recordUsed()).toEqual(deriveAccountRecordV1(PUBLIC_KEY));
        expect(storedAccounts(storage)[0].account).toEqual(deriveAccountRecordV1(PUBLIC_KEY));
    });

    it('uses the stored record when it is the one its key creates', async () => {
        const record = deriveAccountRecordV1(PUBLIC_KEY);
        const storage = storageWith([storedEntry({ address: ADDRESS, account: record })]);

        await Account.get(config(storage), CREDENTIAL_ID);

        expect(recordUsed()).toEqual(record);
    });

    // A record that is not the key's is the account a recovery added it to,
    // never silently replaced by the key's own derived address.
    it('refuses a stored record that belongs to another key while the chain does not list this key as its owner', async () => {
        const foreign = deriveAccountRecordV1(OTHER_PUBLIC_KEY);
        const storage = storageWith([storedEntry({ address: foreign.address, account: foreign })]);
        // Resolved again, the passkey service answers the same record.
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(foreign);

        const error = await Account.get(config(storage), CREDENTIAL_ID).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RecoveryNotFinishedError);
        expect((error as RecoveryNotFinishedError).account).toBe(foreign.address);
        expect((error as RecoveryNotFinishedError).publicKey).toBe(PUBLIC_KEY);
        expect(createSmartAccount).not.toHaveBeenCalled();
        expect(storedAccounts(storage)).toEqual([storedEntry({ address: foreign.address, account: foreign })]);
    });

    // A stored record its key does not pass the check for is no record to sign in with.
    it('resolves again, signs in with and stores in its place, a stored record its key does not pass the check for', async () => {
        const foreign = deriveAccountRecordV1(OTHER_PUBLIC_KEY);
        const storage = storageWith([storedEntry({ address: ADDRESS, account: foreign })]);

        const account = await Account.get(config(storage), CREDENTIAL_ID);

        expect(account.address).toBe(ADDRESS);
        expect(recordUsed()).toEqual(deriveAccountRecordV1(PUBLIC_KEY));
        expect(storedAccounts(storage)[0]).toMatchObject({
            address: ADDRESS,
            account: deriveAccountRecordV1(PUBLIC_KEY),
        });
    });

    it('replaces a stored record that does not pass, and its address, with the passkey service’s record once the chain confirms it', async () => {
        const foreign = deriveAccountRecordV1(OTHER_PUBLIC_KEY);
        const recovered = deriveAccountRecordV2(OTHER_PUBLIC_KEY);
        const storage = storageWith([storedEntry({ address: foreign.address, account: foreign })]);
        // The chain lists the key at the account the service records, and nowhere else.
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(recovered);
        ownerReads.owner = false;
        const read = vi.fn(async (address: string) => address.toLowerCase() === recovered.address.toLowerCase());
        ownerReads.ownerOf = read;

        const account = await Account.get(config(storage), CREDENTIAL_ID);

        expect(account.address).toBe(recovered.address);
        expect(storedAccounts(storage)[0]).toMatchObject({ address: recovered.address, account: recovered });
    });

    it('signs in when the record cannot be stored', async () => {
        const storage = fullStorageWith([storedEntry({ address: ADDRESS })]);

        const account = await Account.get(config(storage), CREDENTIAL_ID);

        expect(account.address).toBe(ADDRESS);
    });

    it('does not call the backend for an entry whose stored address its recipe derives', async () => {
        const storage = storageWith([storedEntry({ address: ADDRESS })]);

        await Account.get(config(storage), CREDENTIAL_ID);

        expect(fetchAccountRecordFromBackend).not.toHaveBeenCalled();
    });

    it('does not call the backend for an entry that carries its record', async () => {
        const storage = storageWith([storedEntry({ account: deriveAccountRecordV2(PUBLIC_KEY) })]);

        await Account.get(config(storage), CREDENTIAL_ID);

        expect(fetchAccountRecordFromBackend).not.toHaveBeenCalled();
    });

    it('resolves the address a second-recipe address derives, offline, for an entry that stored only that address', async () => {
        const storage = storageWith([storedEntry({ address: ADDRESS_V2 })]);

        const account = await Account.get(config(storage), CREDENTIAL_ID);

        expect(account.address).toBe(ADDRESS_V2);
        expect(fetchAccountRecordFromBackend).not.toHaveBeenCalled();
    });
});

/**
 * An entry with no record and no address, as the keys app writes from a dApp's account hint after
 * the browser wiped its storage. Its key may have created an account under any recipe, so it is
 * never resolved by assuming one: the passkey service's record says which.
 */
describe('a stored entry with neither a record nor an address', () => {
    it('signs in to the second-recipe account the passkey service records, and stores that record', async () => {
        const storage = storageWith([storedEntry()]);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(PUBLIC_KEY));

        const account = await Account.get(config(storage), CREDENTIAL_ID);

        expect(account.address).toBe(ADDRESS_V2);
        expect(fetchAccountRecordFromBackend).toHaveBeenCalledWith(CREDENTIAL_ID, 'k1', false, undefined);
        expect(storedAccounts(storage)[0]).toMatchObject({
            address: ADDRESS_V2,
            account: deriveAccountRecordV2(PUBLIC_KEY),
        });
    });

    it('restores the session to the second-recipe account the passkey service records', async () => {
        const storage = storageWith([storedEntry()]);
        storage.setItem('authState', { isLoggedIn: true, address: ADDRESS_V2, credentialId: CREDENTIAL_ID });
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(PUBLIC_KEY));

        expect((await Account.get(config(storage))).address).toBe(ADDRESS_V2);
    });

    it('restores, without a prompt, the second-recipe account the passkey service records', async () => {
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(PUBLIC_KEY));

        const account = await Account.restore(config(storageWith([storedEntry()])), CREDENTIAL_ID, PUBLIC_KEY);

        expect(account.address).toBe(ADDRESS_V2);
    });

    it('fails with the lookup error, and opens nothing, when the passkey service cannot be read', async () => {
        const storage = storageWith([storedEntry()]);
        vi.mocked(fetchAccountRecordFromBackend).mockRejectedValue(new Error('503'));

        await expect(Account.get(config(storage), CREDENTIAL_ID)).rejects.toBeInstanceOf(PasskeyLookupError);
        expect(createSmartAccount).not.toHaveBeenCalled();
        expect(storedAccounts(storage)[0].account).toBeUndefined();
    });

    it('is resolved to its address by resolveStoredAccountAddress the same way', async () => {
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(PUBLIC_KEY));

        expect(await resolveStoredAccountAddress(storedEntry(), { apiKey: 'k1' })).toBe(ADDRESS_V2);
        expect(fetchAccountRecordFromBackend).toHaveBeenCalledWith(CREDENTIAL_ID, 'k1', false, undefined);
    });

    it('is resolved by resolveStoredAccountAddress with the lookup error when the passkey service cannot be read', async () => {
        vi.mocked(fetchAccountRecordFromBackend).mockRejectedValue(new Error('503'));

        await expect(resolveStoredAccountAddress(storedEntry())).rejects.toBeInstanceOf(PasskeyLookupError);
    });
});

describe('resolveStoredAccountAddress', () => {
    it('answers the stored address, or the stored record’s, with no network call', async () => {
        expect(await resolveStoredAccountAddress(storedEntry({ address: ADDRESS_V2 }))).toBe(ADDRESS_V2);
        expect(await resolveStoredAccountAddress(storedEntry({ account: deriveAccountRecordV2(PUBLIC_KEY) }))).toBe(
            ADDRESS_V2
        );
        expect(fetchAccountRecordFromBackend).not.toHaveBeenCalled();
    });

    it('reads the passkey server the app configured', async () => {
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV1(PUBLIC_KEY));

        await resolveStoredAccountAddress(storedEntry(), { serverUrl: 'https://passkeys.example.com/passkeys' });

        expect(fetchAccountRecordFromBackend).toHaveBeenCalledWith(
            CREDENTIAL_ID,
            undefined,
            false,
            'https://passkeys.example.com/passkeys'
        );
    });

    it('refuses a record from the passkey service with no valid address', async () => {
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue({ address: 'nope' } as never);

        await expect(resolveStoredAccountAddress(storedEntry())).rejects.toBeInstanceOf(PasskeyLookupError);
    });
});

describe('Account.get restoring the signed-in session', () => {
    it('derives and stores the record for the current account', async () => {
        const storage = storageWith([storedEntry({ address: ADDRESS })]);
        storage.setItem('authState', { isLoggedIn: true, address: ADDRESS, credentialId: CREDENTIAL_ID });

        const account = await Account.get(config(storage));

        expect(account.address).toBe(ADDRESS);
        expect(storedAccounts(storage)[0].account).toEqual(deriveAccountRecordV1(PUBLIC_KEY));
    });

    it('restores the session when the record cannot be stored', async () => {
        const storage = fullStorageWith([storedEntry({ address: ADDRESS })]);
        storage.setItem('authState', { isLoggedIn: true, address: ADDRESS, credentialId: CREDENTIAL_ID });

        const account = await Account.get(config(storage));

        expect(account.address).toBe(ADDRESS);
    });
});

describe('Account.restore', () => {
    // A device that keeps nothing (in-memory storage after a restart) has only
    // the key, which derives the v1 address: for a v2 account a different,
    // empty one. The backend holds the record, as on import.
    it('uses the backend record when the credential is not stored on this device, and stores nothing', async () => {
        const storage = storageWith([]);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(PUBLIC_KEY));

        const account = await Account.restore(config(storage), CREDENTIAL_ID, PUBLIC_KEY);

        expect(account.address).toBe(ADDRESS_V2);
        expect(fetchAccountRecordFromBackend).toHaveBeenCalledWith(CREDENTIAL_ID, 'k1', false, undefined);
        expect(storedAccounts(storage)).toEqual([]);
    });

    it('fails when the credential is not stored on this device and the backend lookup fails', async () => {
        vi.mocked(fetchAccountRecordFromBackend).mockRejectedValue(new Error('503'));

        await expect(Account.restore(config(storageWith([])), CREDENTIAL_ID, PUBLIC_KEY)).rejects.toBeInstanceOf(
            PasskeyLookupError
        );
    });

    it('fails when the credential is not stored on this device and the backend record is not this key’s, while the chain does not list this key as its owner', async () => {
        const foreign = deriveAccountRecordV2(OTHER_PUBLIC_KEY);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(foreign);

        const error = await Account.restore(config(storageWith([])), CREDENTIAL_ID, PUBLIC_KEY).catch(
            (e: unknown) => e
        );

        expect(error).toBeInstanceOf(RecoveryNotFinishedError);
        expect((error as RecoveryNotFinishedError).account).toBe(foreign.address);
        expect((error as RecoveryNotFinishedError).publicKey).toBe(PUBLIC_KEY);
        expect(createSmartAccount).not.toHaveBeenCalled();
    });

    it('does not call the backend for a credential stored on this device', async () => {
        await Account.restore(config(storageWith([storedEntry({ address: ADDRESS })])), CREDENTIAL_ID, PUBLIC_KEY);

        expect(fetchAccountRecordFromBackend).not.toHaveBeenCalled();
    });

    it('stores the record on a stored entry that has none', async () => {
        const storage = storageWith([storedEntry({ address: ADDRESS })]);

        await Account.restore(config(storage), CREDENTIAL_ID, PUBLIC_KEY);

        expect(storedAccounts(storage)[0].account).toEqual(deriveAccountRecordV1(PUBLIC_KEY));
    });

    it('restores the account when the record cannot be stored', async () => {
        const storage = fullStorageWith([storedEntry({ address: ADDRESS })]);

        const account = await Account.restore(config(storage), CREDENTIAL_ID, PUBLIC_KEY);

        expect(account.address).toBe(ADDRESS);
    });
});

describe('Account.create', () => {
    it('creates the account from its v2 record, registers that version and stores the record with it', async () => {
        const storage = storageWith([]);
        vi.mocked(createPasskeyUtils).mockResolvedValue({
            credentialId: CREDENTIAL_ID,
            publicKey: PUBLIC_KEY,
            webAuthnAccount: { type: 'webAuthn', publicKey: PUBLIC_KEY } as never,
            authenticator: {},
        });

        const account = await Account.create(config(storage), { username: 'alice' });

        expect(account.address).toBe(ADDRESS_V2);
        expect(recordUsed()).toEqual(deriveAccountRecordV2(PUBLIC_KEY));
        // The backend derives the record itself; the version tells it which recipe.
        expect(vi.mocked(registerPasskeyInBackend).mock.calls[0][0]).toEqual({
            credentialId: CREDENTIAL_ID,
            publicKey: PUBLIC_KEY,
            displayName: 'alice',
            accountVersion: 2,
        });
        expect(storedAccounts(storage)[0]).toMatchObject({
            credentialId: CREDENTIAL_ID,
            address: ADDRESS_V2,
            account: deriveAccountRecordV2(PUBLIC_KEY),
        });
    });
});

describe('Account.import', () => {
    beforeEach(() => {
        vi.mocked(importPasskeyUtils).mockResolvedValue({
            credential: { id: CREDENTIAL_ID, publicKey: PUBLIC_KEY },
        } as never);
        vi.mocked(lookupPasskeyFromBackend).mockResolvedValue({
            credentialId: CREDENTIAL_ID,
            publicKey: PUBLIC_KEY,
            displayName: 'alice',
        });
    });

    it('uses the record the backend returns and stores it', async () => {
        const storage = storageWith([]);
        const record = deriveAccountRecordV1(PUBLIC_KEY);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(record);

        const account = await Account.import(config(storage));

        expect(account.address).toBe(ADDRESS);
        // No passkey server configured: the JAW one.
        expect(fetchAccountRecordFromBackend).toHaveBeenCalledWith(CREDENTIAL_ID, 'k1', false, undefined);
        expect(recordUsed()).toEqual(record);
        expect(storedAccounts(storage)[0].account).toEqual(record);
    });

    it('uses a v2 record the backend returns', async () => {
        const storage = storageWith([]);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(PUBLIC_KEY));

        const account = await Account.import(config(storage));

        expect(account.address).toBe(ADDRESS_V2);
        expect(storedAccounts(storage)[0].account).toEqual(deriveAccountRecordV2(PUBLIC_KEY));
    });

    // Deriving would open the v1 address, which for a v2 account is a different,
    // empty one, with no error. The user retries instead.
    it('fails, and stores nothing, when the backend lookup fails', async () => {
        const storage = storageWith([]);
        vi.mocked(fetchAccountRecordFromBackend).mockRejectedValue(new Error('503'));

        await expect(Account.import(config(storage))).rejects.toBeInstanceOf(PasskeyLookupError);
        expect(storedAccounts(storage)).toEqual([]);
        expect(storage.getItem('authState')).toBeFalsy();
    });

    it('checksums the address of a record the backend returns in lowercase', async () => {
        const storage = storageWith([]);
        const record = deriveAccountRecordV1(PUBLIC_KEY);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue({
            ...record,
            address: record.address.toLowerCase() as Hex,
        });

        const account = await Account.import(config(storage));

        expect(account.address).toBe(ADDRESS);
        expect(storedAccounts(storage)[0]).toMatchObject({ address: ADDRESS, account: record });
        expect(storage.getItem<{ address: string }>('authState')?.address).toBe(ADDRESS);
    });

    it('fails, and stores nothing, when the backend returns a record that is not this key’s and the chain does not list this key as its owner', async () => {
        const storage = storageWith([]);
        const foreign = deriveAccountRecordV1(OTHER_PUBLIC_KEY);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(foreign);

        const error = await Account.import(config(storage)).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(RecoveryNotFinishedError);
        expect((error as RecoveryNotFinishedError).account).toBe(foreign.address);
        expect((error as RecoveryNotFinishedError).publicKey).toBe(PUBLIC_KEY);
        expect(storedAccounts(storage)).toEqual([]);
        expect(storage.getItem('authState')).toBeFalsy();
    });
});

/**
 * A passkey a recovery added to an existing account has a record that is not
 * its own: the account another key created. It opens that account only once
 * the chain lists it as an owner there.
 */
describe('signing in with a passkey a recovery added to an account', () => {
    const FOREIGN = deriveAccountRecordV2(OTHER_PUBLIC_KEY);

    const recoveredEntry = () => storedEntry({ address: FOREIGN.address, account: FOREIGN, isImported: true });

    function signedIn(storage: ReturnType<typeof createMemoryStorage>) {
        storage.setItem('authState', { isLoggedIn: true, address: FOREIGN.address, credentialId: CREDENTIAL_ID });
        return storage;
    }

    beforeEach(() => {
        vi.mocked(importPasskeyUtils).mockResolvedValue({
            credential: { id: CREDENTIAL_ID, publicKey: PUBLIC_KEY },
        } as never);
        vi.mocked(lookupPasskeyFromBackend).mockResolvedValue({
            credentialId: CREDENTIAL_ID,
            publicKey: PUBLIC_KEY,
            displayName: 'alice',
        });
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(FOREIGN);
    });

    const entryPoints = [
        ['Account.get with a credential id', () => Account.get(config(storageWith([recoveredEntry()])), CREDENTIAL_ID)],
        ['Account.get restoring the session', () => Account.get(config(signedIn(storageWith([recoveredEntry()]))))],
        [
            'Account.restore with the entry stored',
            () => Account.restore(config(storageWith([recoveredEntry()])), CREDENTIAL_ID, PUBLIC_KEY),
        ],
        [
            'Account.restore with no entry on this device',
            () => Account.restore(config(storageWith([])), CREDENTIAL_ID, PUBLIC_KEY),
        ],
        ['Account.import', () => Account.import(config(storageWith([])))],
    ] as const;

    it.each(entryPoints)(
        "%s opens the record's account once the chain lists this key as an owner there",
        async (_, signIn) => {
            ownerReads.owner = true;

            const account = await signIn();

            expect(account.address).toBe(FOREIGN.address);
            expect(recordUsed()).toEqual(FOREIGN);
            // The read is for this key, at the record's address, on the Account's chain.
            expect(ownerReads.asked).toEqual([{ chainId: 8453, address: FOREIGN.address, args: [PUBLIC_KEY] }]);
        }
    );

    it.each(entryPoints)(
        '%s refuses with RecoveryNotFinishedError, naming the account and the key, while this key is not an owner',
        async (_, signIn) => {
            const error = await signIn().catch((e: unknown) => e);

            expect(error).toBeInstanceOf(RecoveryNotFinishedError);
            expect((error as RecoveryNotFinishedError).account).toBe(FOREIGN.address);
            // And this key, so a screen can find the one request that adds it.
            expect((error as RecoveryNotFinishedError).publicKey).toBe(PUBLIC_KEY);
            expect(createSmartAccount).not.toHaveBeenCalled();
        }
    );

    it.each(entryPoints)('%s fails, rather than opening anything, when the chain cannot be read', async (_, signIn) => {
        ownerReads.owner = new Error('rpc down');

        await expect(signIn()).rejects.toMatchObject({ code: -32603 });
        expect(createSmartAccount).not.toHaveBeenCalled();
    });

    // An address with no code answers the owner read with nothing: a definite
    // answer that the key cannot sign for the account on this network.
    it.each(entryPoints)(
        '%s refuses with AccountNotOnNetworkError, naming the account, the key and the network, when the account has no code there',
        async (_, signIn) => {
            ownerReads.owner = new Error('The contract function "isOwnerBytes" returned no data ("0x").');
            ownerReads.code = undefined;

            const error = await signIn().catch((e: unknown) => e);

            expect(error).toBeInstanceOf(AccountNotOnNetworkError);
            // A screen that only knows RecoveryNotFinishedError still shows the recovery.
            expect(error).toBeInstanceOf(RecoveryNotFinishedError);
            expect(error).toMatchObject({ account: FOREIGN.address, publicKey: PUBLIC_KEY, chainId: 8453 });
            expect((error as Error).message).toContain('not deployed on chain 8453');
            expect(createSmartAccount).not.toHaveBeenCalled();
        }
    );

    it.each(entryPoints)(
        '%s fails with a retryable -32603, not as an absent account, when neither the owners nor the code can be read',
        async (_, signIn) => {
            ownerReads.owner = new Error('rpc down');
            ownerReads.code = new Error('rpc down');

            const error = await signIn().catch((e: unknown) => e);

            expect(error).toMatchObject({ code: -32603 });
            expect(error).not.toBeInstanceOf(RecoveryNotFinishedError);
            expect(createSmartAccount).not.toHaveBeenCalled();
        }
    );

    it('import stores the record, so the next sign-in checks the chain again', async () => {
        ownerReads.owner = true;
        const storage = storageWith([]);

        await Account.import(config(storage));

        expect(storedAccounts(storage)[0]).toMatchObject({ address: FOREIGN.address, account: FOREIGN });
        expect(storage.getItem<{ address: string }>('authState')?.address).toBe(FOREIGN.address);
    });

    it.each([
        [
            'Account.get with an entry stored before records existed',
            () => Account.get(config(storageWith([storedEntry({ address: ADDRESS })])), CREDENTIAL_ID),
        ],
        [
            "Account.get with the key's own record",
            () =>
                Account.get(
                    config(storageWith([storedEntry({ account: deriveAccountRecordV2(PUBLIC_KEY) })])),
                    CREDENTIAL_ID
                ),
        ],
        [
            "Account.restore with the key's own record from the backend",
            async () => {
                vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(PUBLIC_KEY));
                return await Account.restore(config(storageWith([])), CREDENTIAL_ID, PUBLIC_KEY);
            },
        ],
        [
            "Account.import with the key's own record",
            async () => {
                vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV1(PUBLIC_KEY));
                return await Account.import(config(storageWith([])));
            },
        ],
    ])('%s reads nothing from the chain', async (_, signIn) => {
        await signIn();

        expect(ownerReads.asked).toEqual([]);
    });
});

describe('Account.backfillStoredAccountAddresses', () => {
    it('fills the record of an entry offline from the recipe that derives its stored address', async () => {
        const storage = storageWith([
            storedEntry({ address: ADDRESS }),
            storedEntry({
                credentialId: 'cred-2',
                publicKey: OTHER_PUBLIC_KEY,
                address: deriveAccountRecordV2(OTHER_PUBLIC_KEY).address,
            }),
        ]);

        const accounts = await Account.backfillStoredAccountAddresses(config(storage));

        expect(createSmartAccount).not.toHaveBeenCalled();
        expect(fetchAccountRecordFromBackend).not.toHaveBeenCalled();
        expect(accounts[0]).toMatchObject({ address: ADDRESS, account: deriveAccountRecordV1(PUBLIC_KEY) });
        expect(storedAccounts(storage)[0]).toMatchObject({
            address: ADDRESS,
            account: deriveAccountRecordV1(PUBLIC_KEY),
        });
        expect(storedAccounts(storage)[1].account).toEqual(deriveAccountRecordV2(OTHER_PUBLIC_KEY));
    });

    it('fills an entry with neither a record nor an address from the passkey service: a second-recipe account', async () => {
        const storage = storageWith([storedEntry()]);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(PUBLIC_KEY));

        const accounts = await Account.backfillStoredAccountAddresses(config(storage));

        expect(accounts[0]).toMatchObject({ address: ADDRESS_V2, account: deriveAccountRecordV2(PUBLIC_KEY) });
        expect(storedAccounts(storage)[0]).toMatchObject({
            address: ADDRESS_V2,
            account: deriveAccountRecordV2(PUBLIC_KEY),
        });
    });

    it('keeps a stored address no recipe derives, and fills the record the passkey service holds once the chain says the key is an owner there', async () => {
        const stored = '0x00000000000000000000000000000000000000aa';
        const storage = storageWith([storedEntry({ address: stored })]);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(OTHER_PUBLIC_KEY));
        ownerReads.owner = true;

        await Account.backfillStoredAccountAddresses(config(storage));

        expect(storedAccounts(storage)[0]).toMatchObject({
            address: stored,
            account: deriveAccountRecordV2(OTHER_PUBLIC_KEY),
        });
        expect(ownerReads.asked).toEqual([
            {
                chainId: 8453,
                address: deriveAccountRecordV2(OTHER_PUBLIC_KEY).address,
                args: [PUBLIC_KEY],
            },
        ]);
    });

    it('does not store a passkey service record that is not its key’s own while the chain does not list the key as an owner', async () => {
        const storage = storageWith([storedEntry()]);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(OTHER_PUBLIC_KEY));
        ownerReads.owner = false;

        const accounts = await Account.backfillStoredAccountAddresses(config(storage));

        expect(accounts[0]).toEqual(storedEntry());
        expect(storedAccounts(storage)).toEqual([storedEntry()]);
    });

    it('does not store a passkey service record that is not its key’s own when no network is given to check it on', async () => {
        const storage = storageWith([storedEntry()]);
        vi.mocked(fetchAccountRecordFromBackend).mockResolvedValue(deriveAccountRecordV2(OTHER_PUBLIC_KEY));
        ownerReads.owner = true;

        await Account.backfillStoredAccountAddresses({ apiKey: 'k1', storage });

        expect(storedAccounts(storage)).toEqual([storedEntry()]);
        expect(ownerReads.asked).toEqual([]);
    });

    it('replaces a stored record that does not pass with the one its stored address derives', async () => {
        const storage = storageWith([
            storedEntry({ address: ADDRESS, account: deriveAccountRecordV1(OTHER_PUBLIC_KEY) }),
        ]);
        ownerReads.owner = false;

        await Account.backfillStoredAccountAddresses(config(storage));

        expect(storedAccounts(storage)[0]).toMatchObject({
            address: ADDRESS,
            account: deriveAccountRecordV1(PUBLIC_KEY),
        });
    });

    it('keeps a stored record that is not its key’s own once the chain says the key is an owner there', async () => {
        const recovered = deriveAccountRecordV2(OTHER_PUBLIC_KEY);
        const entry = storedEntry({ address: recovered.address, account: recovered });
        const storage = storageWith([entry]);
        ownerReads.owner = true;

        await Account.backfillStoredAccountAddresses(config(storage));

        expect(storedAccounts(storage)).toEqual([entry]);
        expect(fetchAccountRecordFromBackend).not.toHaveBeenCalled();
    });

    it('writes nothing for an entry whose record the passkey service cannot give, and leaves it for the next call', async () => {
        const storage = storageWith([storedEntry()]);
        vi.mocked(fetchAccountRecordFromBackend).mockRejectedValue(new Error('503'));

        const accounts = await Account.backfillStoredAccountAddresses(config(storage));

        expect(accounts[0].address).toBeUndefined();
        expect(storedAccounts(storage)).toEqual([storedEntry()]);
    });

    it('leaves complete entries untouched', async () => {
        const complete = storedEntry({ address: ADDRESS, account: deriveAccountRecordV1(PUBLIC_KEY) });
        const storage = storageWith([complete]);

        const accounts = await Account.backfillStoredAccountAddresses(config(storage));

        expect(accounts).toEqual([complete]);
    });
});
