import {
    type Address,
    type Hex,
    encodeAbiParameters,
    encodeFunctionData,
    getAddress,
    getContractAddress,
    hexToBigInt,
    keccak256,
    pad,
    zeroAddress,
} from 'viem';
import { jawAccountFactoryAbi } from './abi/jawAccount.js';
import { ACCOUNT_RECIPE_V3, type AccountRecipeV3, contractLineOf } from './contracts.js';
import { factoryAbi } from './toJustanAccount.js';

/**
 * What a smart account was created from. The address is stored once, at
 * creation, and read back from here instead of being recomputed, so a later
 * change to the SDK's constants never moves an existing account.
 */
export type AccountRecord = {
    address: Address;
    /** Version of the recipe the account was created with. */
    version: number;
    factory: Address;
    /** Owner bytes passed to `createAccount`, in order. */
    owners: Hex[];
    /** uint256 passed to `createAccount`, as a decimal string so it survives JSON storage. */
    nonce: string;
};

/**
 * The recipe every account from @jaw.id/core 0.1.0 onwards was created with.
 * Frozen: these are literals rather than `FACTORY_ADDRESS` or
 * `PERMISSIONS_MANAGER_ADDRESS`, so changing those constants for new accounts
 * leaves the address of every existing one where it is.
 */
export const ACCOUNT_RECIPE_V1 = {
    version: 1,
    factory: '0x5803c076563C85799989d42Fc00292A8aE52fa9E',
    /**
     * `factory.initCodeHash()`: the EIP-1167 clone of the factory's
     * implementation (0xbb4f7d5418Cd8DADB61bb95561179e517572cBCd), the same on
     * every chain.
     */
    initCodeHash: '0x66e5c494c913cf25a974791c8b932da3b3e54d43bb638e7a6421c64db20696e4',
    permissionsManager: '0xf1b40E3D5701C04d86F7828f0EB367B9C90901D8',
    nonce: 0n,
} as const satisfies {
    version: number;
    factory: Address;
    initCodeHash: Hex;
    permissionsManager: Address;
    nonce: bigint;
};

/**
 * The v1 record for a passkey public key: owners `[publicKey, permissionsManager]`,
 * nonce 0, and the address the factory's CREATE2 deploys that to. Computed
 * locally, the same way `factory.getAddress` does, so it needs no RPC.
 */
export function deriveAccountRecordV1(publicKey: Hex): AccountRecord {
    const { version, factory, initCodeHash, permissionsManager, nonce } = ACCOUNT_RECIPE_V1;
    const owners: Hex[] = [publicKey.toLowerCase() as Hex, pad(permissionsManager).toLowerCase() as Hex];
    const salt = keccak256(encodeAbiParameters([{ type: 'bytes[]' }, { type: 'uint256' }], [owners, nonce]));
    const address = getContractAddress({ opcode: 'CREATE2', from: factory, salt, bytecodeHash: initCodeHash });

    return { address, version, factory, owners, nonce: nonce.toString() };
}

/** Whether the owner validator can check a signature of it: a 64-byte public key or a padded address. */
export const isOwnerBytes = (bytes: Hex): boolean =>
    /^0x([0-9a-f]{128}|0{24}[0-9a-f]{40})$/i.test(bytes) && hexToBigInt(bytes) > 0n;

/**
 * The record of a v2 account. Its only owner is `ownerBytes`: a passkey's 64-byte public key, or an
 * address padded to 32 bytes. Unlike v1, the permission manager is not an owner.
 */
export function deriveAccountRecordV3(ownerBytes: Hex, recipe: AccountRecipeV3 = ACCOUNT_RECIPE_V3): AccountRecord {
    // The factory refuses 32 bytes that are not an address, but its getAddress still answers for them.
    if (!isOwnerBytes(ownerBytes)) {
        throw new Error('The owner of a v2 account must be a 64-byte public key or an address padded to 32 bytes');
    }
    const { version, factory, initCodeHash, nonce } = recipe;
    const owners: Hex[] = [ownerBytes.toLowerCase() as Hex];
    const salt = keccak256(encodeAbiParameters([{ type: 'bytes[]' }, { type: 'uint256' }], [owners, nonce]));
    const address = getContractAddress({ opcode: 'CREATE2', from: factory, salt, bytecodeHash: initCodeHash });

    return { address, version, factory, owners, nonce: nonce.toString() };
}

/** The record `ownerBytes` creates with the recipe of `version`. Throws for a version this SDK has no recipe for. */
export function deriveAccountRecord(version: number, ownerBytes: Hex): AccountRecord {
    return contractLineOf(version) === 'v2' ? deriveAccountRecordV3(ownerBytes) : deriveAccountRecordV1(ownerBytes);
}

/**
 * Whether `record` is exactly the v1 record of `publicKey`. Recomputing the
 * address from the record's own owners is not enough: owners
 * `[publicKey, someoneElse]` give a valid CREATE2 address that someone else
 * co-owns. While v1 is the only recipe and nothing rotates, the only record a
 * key can have is the one it derives.
 *
 * Total: a record comes from a server response or localStorage, so any field
 * may be missing or of the wrong type, and such a record is rejected rather
 * than thrown on.
 */
export function isAccountRecordOf(record: AccountRecord, publicKey: Hex): boolean {
    const expected = deriveAccountRecordV1(publicKey);
    const owners: unknown = record?.owners;
    return (
        record?.version === expected.version &&
        sameHex(record.address, expected.address) &&
        sameHex(record.factory, expected.factory) &&
        record.nonce === expected.nonce &&
        Array.isArray(owners) &&
        owners.length === expected.owners.length &&
        owners.every((owner, i) => sameHex(owner, expected.owners[i]))
    );
}

function sameHex(value: unknown, expected: Hex): boolean {
    return typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();
}

/**
 * The record to use for `publicKey`: the stored one when there is one and it
 * checks out, otherwise the one its key derives. A stored record's addresses
 * are returned checksummed whatever their casing, like a derived one's.
 *
 * FALLBACK, VALID ONLY WHILE NO ACCOUNT ROTATES. Deriving from the signer's
 * public key gives the right address only for a key that created its account.
 * Once the recovery module lets a passkey be added to an existing account, a
 * rotated key derives a different, empty address, and this fallback would
 * show it with no error. Before rotation ships, an account that may have
 * rotated must not reach this fallback: a missing record or a failed lookup
 * has to surface as an error the user can retry, and `isAccountRecordOf` has
 * to accept records the chain confirms instead of only derived ones.
 */
export function resolveAccountRecord(stored: AccountRecord | undefined, publicKey: Hex): AccountRecord {
    if (stored && isAccountRecordOf(stored, publicKey)) {
        return { ...stored, address: getAddress(stored.address), factory: getAddress(stored.factory) };
    }
    return deriveAccountRecordV1(publicKey);
}

/** The `createAccount` calldata that deploys the account `record` describes. */
export function accountRecordFactoryData(record: AccountRecord): Hex {
    if (contractLineOf(record.version) === 'v2') {
        // The last two upgrade the account as it is created. The SDK never does.
        return encodeFunctionData({
            abi: jawAccountFactoryAbi,
            functionName: 'createAccount',
            args: [record.owners, BigInt(record.nonce), zeroAddress, '0x'],
        });
    }
    return encodeFunctionData({
        abi: factoryAbi,
        functionName: 'createAccount',
        args: [record.owners, BigInt(record.nonce)],
    });
}
