import { getAddress, isAddress, type Address } from 'viem';
import { type AccountRecord, deriveAccountRecordAt } from './accountRecord.js';
import { fetchAccountRecordFromBackend, PasskeyLookupError } from '../passkey-manager/utils.js';
import type { PasskeyAccount } from '../passkey-manager/types.js';

/** What a stored device entry holds that says which account it signs for. */
export type StoredAccountEntry = Pick<PasskeyAccount, 'credentialId' | 'publicKey' | 'address' | 'account'>;

/**
 * The record of an entry that stored none, never guessed from its key: the
 * record of the recipe under which its key derives the address it stored,
 * offline; otherwise the passkey service's record for its credential, the
 * lookup `Account.restore` and `Account.import` make for a passkey the device
 * has not stored. An entry the keys app writes from an account hint carries
 * neither a record nor an address, and its account may come from any recipe.
 *
 * @param fetchRecord - Reads the passkey service's record for a credential
 * @throws {PasskeyLookupError} when the passkey service's record is needed and cannot be read
 * @internal
 */
export async function recordOfEntryWithoutRecord(
    entry: Omit<StoredAccountEntry, 'account'>,
    fetchRecord: (credentialId: string) => Promise<AccountRecord>
): Promise<AccountRecord> {
    const offline = deriveAccountRecordAt(entry.address, entry.publicKey);
    if (offline) return offline;
    try {
        return await fetchRecord(entry.credentialId);
    } catch (error) {
        throw new PasskeyLookupError(
            `Failed to look up the account for this passkey: ${error instanceof Error ? error.message : 'Unknown error'}`,
            error
        );
    }
}

/**
 * The address of the account a stored device entry signs for, the way
 * Account sign-in resolves it: the address the entry stored, else its stored
 * record's, else the one its recipe derives from nothing but what it stored,
 * else the passkey service's record for its credential. Never an address
 * derived by assuming a recipe. For a connect screen that reads the stored
 * list before `Account.backfillStoredAccountAddresses` writes it.
 *
 * The record a recovery added the key to is returned as the service holds
 * it; sign-in still checks on chain that the key is an owner there.
 *
 * @param options.apiKey - API key for the passkey service, if the caller has one
 * @param options.serverUrl - The passkey server the app configured; JAW's when omitted
 * @throws {PasskeyLookupError} when the passkey service's record is needed and cannot be read, or holds no valid address
 */
export async function resolveStoredAccountAddress(
    entry: StoredAccountEntry,
    options: { apiKey?: string; serverUrl?: string } = {}
): Promise<Address> {
    const stored = entry.address ?? entry.account?.address;
    if (typeof stored === 'string' && isAddress(stored, { strict: false })) return getAddress(stored);
    const record = await recordOfEntryWithoutRecord(entry, (credentialId) =>
        fetchAccountRecordFromBackend(credentialId, options.apiKey, false, options.serverUrl)
    );
    if (typeof record?.address !== 'string' || !isAddress(record.address, { strict: false })) {
        throw new PasskeyLookupError('The account record for this passkey is not valid');
    }
    return getAddress(record.address);
}
