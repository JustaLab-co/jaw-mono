import { createLocalStorage, type SyncStorage } from '../storage-manager/index.js';
import { Address } from 'viem';
import { PasskeyAccount, AuthCheckResult, AuthState, type PasskeyAuthenticatorInfo } from './types.js';
import type { JawProviderPreference } from '../provider/index.js';
import {
    registerPasskeyInBackend,
    updatePasskeyInBackend,
    addPasskeyToAccountInBackend,
    lookupPasskeyFromBackend,
    fetchAccountRecordFromBackend,
    WebAuthnAuthenticationResult,
    authenticateWithWebAuthnUtils,
    createPasskeyUtils,
    ImportWebAuthnAuthenticationResult,
    importPasskeyUtils,
    type PasskeyCreateFn,
    type PasskeyGetFn,
    type InternalNativeCreateFn,
} from './utils.js';
import type { WebAuthnAccount } from 'viem/account-abstraction';
import type { AccountRecord } from '../account/accountRecord.js';
import type { PasskeyOwnershipProof } from './ownershipProof.js';

/**
 * PasskeyManager handles passkey authentication and account management
 *
 * Features:
 * - Manages passkey authentication state
 * - Stores and retrieves passkey credentials and accounts
 * - Supports multiple passkey accounts per user
 * - Validates credential IDs, addresses, and input formats
 *
 * Storage Keys:
 * - authState: Current authentication state
 * - accounts: Array of all passkey accounts
 */
export class PasskeyManager {
    private storage: SyncStorage;
    private preference: JawProviderPreference;
    private apiKey?: string;
    private static readonly CREDENTIAL_ID_REGEX = /^[A-Za-z0-9_-]+$/;

    constructor(storage?: SyncStorage, preference?: JawProviderPreference, apiKey?: string) {
        this.storage = storage ?? createLocalStorage('jaw', 'passkey');
        this.preference = preference ?? {};
        this.apiKey = apiKey;
    }

    /**
     * Check if user is authenticated
     */
    checkAuth(): AuthCheckResult {
        try {
            const authState = this.storage.getItem<AuthState>('authState');
            if (!authState?.isLoggedIn || !authState?.address) {
                return { isAuthenticated: false };
            }

            return {
                isAuthenticated: true,
                address: authState.address,
            };
        } catch (error) {
            console.error('Error checking auth state:', error);
            return { isAuthenticated: false };
        }
    }

    /**
     * Store authentication state
     */
    storeAuthState(address: Address, credentialId: string): void {
        this.validateCredentialId(credentialId);

        const authState: AuthState = {
            isLoggedIn: true,
            address,
            credentialId,
        };

        this.storage.setItem('authState', authState);
    }

    /**
     * Clear authentication state (logout)
     */
    logout(): void {
        try {
            this.storage.removeItem('authState');
        } catch (error) {
            console.error('Error during logout:', error);
            throw error;
        }
    }

    /**
     * Get all stored passkey accounts
     */
    fetchAccounts(): PasskeyAccount[] {
        try {
            const accounts = this.storage.getItem<PasskeyAccount[]>('accounts');
            return Array.isArray(accounts) ? accounts : [];
        } catch (error) {
            console.error('Error fetching accounts:', error);
            return [];
        }
    }

    /**
     * Get the currently active credential ID
     */
    fetchActiveCredentialId(): string | null {
        try {
            const authState = this.storage.getItem<AuthState>('authState');
            return authState?.credentialId ?? null;
        } catch (error) {
            console.error('Error fetching credential ID:', error);
            return null;
        }
    }

    /**
     * Add a passkey account to the stored list
     * If account already exists (by credentialId), fills in any fields the
     * stored entry is missing (isImported once true, and the address once known)
     */
    addAccountToList(account: PasskeyAccount): void {
        const existingAccounts = this.fetchAccounts();

        // Check if account already exists
        const existingIndex = existingAccounts.findIndex(
            (existingAccount) => existingAccount.credentialId === account.credentialId
        );

        if (existingIndex === -1) {
            const updated = [...existingAccounts, account];
            this.storage.setItem('accounts', updated);
            return;
        }

        // Merge fields the stored entry lacks. The create path adds the account
        // via createPasskey (no address yet), then re-adds it here once the
        // address is derived — so the address must be filled in on the existing
        // entry rather than dropped.
        const existing = existingAccounts[existingIndex];
        const patch: Partial<PasskeyAccount> = {};
        if (account.isImported && !existing.isImported) patch.isImported = true;
        if (account.address && !existing.address) patch.address = account.address;
        if (account.account && !existing.account) patch.account = account.account;
        Object.assign(patch, missingAuthenticatorFields(existing, account));

        if (Object.keys(patch).length === 0) return;

        const updated = existingAccounts.map((acc, i) => (i === existingIndex ? { ...acc, ...patch } : acc));
        this.storage.setItem('accounts', updated);
    }

    /**
     * Persist the address for a stored account that predates address
     * persistence. No-op when the account is missing or already has one.
     */
    setAccountAddress(credentialId: string, address: `0x${string}`): void {
        this.setAccountAddresses([{ credentialId, address }]);
    }

    /**
     * Persist addresses, and account records when given, for several stored
     * accounts in a single read-modify-write. Only fills what an entry lacks,
     * unless an entry is marked `replace`: then its address, and its record
     * when one is given, take the place of the stored ones.
     * Callers that derive addresses concurrently must batch through here: issuing
     * one `setAccountAddress` per result races the reads and loses writes.
     */
    setAccountAddresses(
        entries: Array<{ credentialId: string; address: `0x${string}`; account?: AccountRecord; replace?: boolean }>
    ): void {
        if (entries.length === 0) return;
        const byCredential = new Map(entries.map((entry) => [entry.credentialId, entry]));
        const accounts = this.fetchAccounts();
        let changed = false;
        const updated = accounts.map((account) => {
            const entry = byCredential.get(account.credentialId);
            if (!entry) return account;
            const patch: Partial<PasskeyAccount> = {};
            if (!account.address || (entry.replace && account.address !== entry.address)) patch.address = entry.address;
            if (entry.account && (!account.account || entry.replace)) patch.account = entry.account;
            if (Object.keys(patch).length === 0) return account;
            changed = true;
            return { ...account, ...patch };
        });
        if (changed) this.storage.setItem('accounts', updated);
    }

    /**
     * Fetch the stored record of the account a credential signs for, from the
     * `accounts` endpoint next to the passkey server.
     * @throws If the request fails or the credential is not registered
     */
    async fetchAccountRecord(credentialId: string, dev = false): Promise<AccountRecord> {
        return fetchAccountRecordFromBackend(credentialId, this.apiKey, dev, this.preference.serverUrl);
    }

    /**
     * Create a new WebAuthn passkey
     * @param username - The username for the passkey
     * @param rpId - The relying party identifier (e.g., domain name)
     * @param rpName - The relying party name
     * @returns WebAuthn passkey creation result with credential and challenge
     * @throws {PasskeyRegistrationError} If passkey creation fails
     */
    async createPasskey(
        username: string,
        rpId: string,
        rpName: string,
        createFn?: PasskeyCreateFn,
        nativeCreateFn?: InternalNativeCreateFn,
        getFn?: PasskeyGetFn
    ): Promise<{
        credentialId: string;
        publicKey: `0x${string}`;
        webAuthnAccount: WebAuthnAccount;
        passkeyAccount: PasskeyAccount;
        authenticator: PasskeyAuthenticatorInfo;
    }> {
        const { credentialId, publicKey, webAuthnAccount, authenticator } = await createPasskeyUtils(
            username,
            rpId,
            rpName,
            createFn,
            nativeCreateFn,
            getFn
        );
        const passkeyAccount: PasskeyAccount = {
            username,
            credentialId,
            publicKey,
            ...authenticator,
            creationDate: new Date().toISOString(),
            isImported: false,
        };
        this.addAccountToList(passkeyAccount);
        return { credentialId, publicKey, webAuthnAccount, passkeyAccount, authenticator };
    }

    /**
     * Authenticate with a WebAuthn passkey
     * @param credentialId - The passkey credential ID
     * @param rpId - The relying party identifier (e.g., domain name)
     * @param options - Optional authentication options
     * @returns WebAuthn authentication result with credential and challenge
     * @throws {WebAuthnAuthenticationError} If authentication fails
     */

    async authenticateWithWebAuthn(
        rpId: string,
        credentialId: string,
        options?: {
            userVerification?: UserVerificationRequirement;
            timeout?: number;
            transports?: AuthenticatorTransport[];
        },
        getFn?: PasskeyGetFn
    ): Promise<WebAuthnAuthenticationResult> {
        const result = await authenticateWithWebAuthnUtils(rpId, credentialId, options, getFn);
        // Saved locally before this returns; the passkey server is told in the background.
        if (result.authenticator)
            void this.recordAuthenticatorInfo(credentialId, result.authenticator, false, result.proof);
        return result;
    }

    /**
     * Record what was observed about a stored passkey after its creation (the
     * backup flags on a login, PRF support after a key derivation), so passkeys
     * created before these were recorded get them filled in.
     *
     * Merge rules: the backup flags take the latest observed value (a passkey can
     * become backed up later); `prfSupported: true` is kept once seen, and `false`
     * is only written while unknown, since one browser without PRF says nothing
     * about the passkey; `aaguid` is only filled when missing.
     *
     * The local entry is updated before the first await. The changed fields are
     * then sent to the passkey server, best-effort: a failure there is swallowed,
     * because this is bookkeeping and must never fail a login. Fields the server
     * did not take stay marked unsent and go again, with their stored values, on
     * the next call for that passkey, which brings its own proof. Only a failure
     * that sending again can fix keeps the mark (see sendingAgainCanHelp), and
     * after MAX_FAILED_SENDS failed sends in a row the mark is dropped.
     *
     * @param proof - The assertion this was observed on (a sign-in, an import or a
     * PRF derivation), sent so the passkey server can check the caller holds the
     * passkey. Without one, a server that requires proofs refuses the update.
     * @returns The fields that changed (empty when nothing did or the account is not stored)
     */
    async recordAuthenticatorInfo(
        credentialId: string,
        observed: PasskeyAuthenticatorInfo,
        dev = false,
        proof?: PasskeyOwnershipProof
    ): Promise<PasskeyAuthenticatorInfo> {
        const accounts = this.fetchAccounts();
        const index = accounts.findIndex((account) => account.credentialId === credentialId);
        if (index === -1) return {};

        const changes = authenticatorChanges(accounts[index], observed);
        const fields = new Set([
            ...(this.unsentAuthenticatorInfo()[credentialId]?.fields ?? []),
            ...authenticatorFieldsOf(changes),
        ]);
        if (fields.size === 0) return {};

        const updated = { ...accounts[index], ...changes };
        if (Object.keys(changes).length > 0) {
            this.storage.setItem(
                'accounts',
                accounts.map((account, i) => (i === index ? updated : account))
            );
        }
        const update = pickAuthenticatorFields(updated, fields);
        this.markAuthenticatorFieldsUnsent(credentialId, fields);

        try {
            await updatePasskeyInBackend(
                credentialId,
                proof ? { ...update, proof } : update,
                this.apiKey,
                dev,
                this.preference.serverUrl
            );
            this.settleAuthenticatorFields(credentialId, fields, update, { sent: true });
        } catch (error) {
            // Best-effort: never fail a login over this.
            if (sendingAgainCanHelp(error, proof !== undefined)) {
                this.countFailedSend(credentialId, fields);
            } else {
                this.settleAuthenticatorFields(credentialId, fields, update, { sent: false });
            }
        }
        return changes;
    }

    /** Authenticator fields per credential ID that the passkey server has not taken yet. */
    private unsentAuthenticatorInfo(): Record<string, UnsentAuthenticatorInfo> {
        try {
            return this.storage.getItem<Record<string, UnsentAuthenticatorInfo>>(UNSENT_AUTHENTICATOR_FIELDS) ?? {};
        } catch {
            return {};
        }
    }

    /**
     * Storage is read again on every write, since other calls for the same
     * passkey may have changed the marks while an update was in flight.
     */
    private writeUnsentAuthenticatorInfo(credentialId: string, info: UnsentAuthenticatorInfo | undefined): void {
        const { [credentialId]: _previous, ...others } = this.unsentAuthenticatorInfo();
        this.storage.setItem(
            UNSENT_AUTHENTICATOR_FIELDS,
            info && info.fields.length > 0 ? { ...others, [credentialId]: info } : others
        );
    }

    private markAuthenticatorFieldsUnsent(credentialId: string, fields: Set<AuthenticatorField>): void {
        const current = this.unsentAuthenticatorInfo()[credentialId];
        this.writeUnsentAuthenticatorInfo(credentialId, {
            fields: [...new Set([...(current?.fields ?? []), ...fields])],
            failedSends: current?.failedSends ?? 0,
        });
    }

    /**
     * Drop the marks of the fields this call sent, but only while their stored
     * value is still the one sent: a newer value another call stored meanwhile
     * still has to reach the server.
     */
    private settleAuthenticatorFields(
        credentialId: string,
        fields: Set<AuthenticatorField>,
        update: PasskeyAuthenticatorInfo,
        { sent }: { sent: boolean }
    ): void {
        const current = this.unsentAuthenticatorInfo()[credentialId];
        if (!current) return;
        const stored = this.getAccountByCredentialId(credentialId);
        const settled = (field: AuthenticatorField) => fields.has(field) && stored?.[field] === update[field];
        this.writeUnsentAuthenticatorInfo(credentialId, {
            fields: current.fields.filter((field) => !settled(field)),
            failedSends: sent ? 0 : current.failedSends,
        });
    }

    /**
     * Keep this call's fields marked, and give up on them all after
     * MAX_FAILED_SENDS. Nothing is kept for a passkey removed while the update
     * was in flight (removeAccount, clearAll).
     */
    private countFailedSend(credentialId: string, fields: Set<AuthenticatorField>): void {
        if (!this.getAccountByCredentialId(credentialId)) return;
        const current = this.unsentAuthenticatorInfo()[credentialId];
        const failedSends = (current?.failedSends ?? 0) + 1;
        this.writeUnsentAuthenticatorInfo(
            credentialId,
            failedSends >= MAX_FAILED_SENDS
                ? undefined
                : { fields: [...new Set([...(current?.fields ?? []), ...fields])], failedSends }
        );
    }

    /**
     * Import a passkey account from the backend
     * @param getFn - Optional custom WebAuthn get function (React Native adapter)
     * @param rpId - Optional relying party identifier
     * @returns ImportWebAuthnAuthenticationResult
     * @throws {PasskeyLookupError} If backend lookup fails or passkey not found
     */
    async importPasskeyAccount(getFn?: PasskeyGetFn, rpId?: string): Promise<ImportWebAuthnAuthenticationResult> {
        const serverUrl = this.preference.serverUrl;
        return importPasskeyUtils(getFn, rpId, this.apiKey, serverUrl);
    }

    /**
     * Register and store a new passkey account
     * Registers the passkey with the backend, then stores locally
     * @param name - Username or display name
     * @param credentialId - The passkey credential ID
     * @param publicKey - The public key associated with the passkey
     * @param address - Wallet address associated with the passkey
     * @param dev - Whether to use the staging environment (default: false)
     * @param account - The record the account was created from
     * @param authenticator - What the authenticator reported at creation (PRF support, AAGUID, backup flags)
     * @throws {PasskeyRegistrationError} If backend registration fails
     */
    async storePasskeyAccount(
        name: string,
        credentialId: string,
        publicKey: `0x${string}`,
        address: Address,
        dev = false,
        account?: AccountRecord,
        authenticator?: PasskeyAuthenticatorInfo
    ): Promise<void> {
        this.validateDisplayName(name);
        this.validateCredentialId(credentialId);

        // Register with the passkey server
        const serverUrl = this.preference.serverUrl;
        await registerPasskeyInBackend(
            {
                credentialId,
                publicKey,
                displayName: name.trim(),
                ...authenticator,
                ...(account ? { accountVersion: account.version } : {}),
            },
            this.apiKey,
            dev,
            serverUrl
        );

        // Store auth state
        this.storeAuthState(address, credentialId);

        // Create account metadata
        const newAccount: PasskeyAccount = {
            username: name.trim(),
            credentialId,
            publicKey,
            address,
            ...(account ? { account } : {}),
            ...authenticator,
            creationDate: new Date().toISOString(),
            isImported: false,
        };

        // Add to accounts list
        this.addAccountToList(newAccount);
    }

    /**
     * Link a passkey to an account that already exists, such as the one a
     * recovery adds it to as an owner. Registers the link with the backend
     * only: the stored accounts and the auth state are left as they are.
     * @param address - The account the passkey is linked to
     * @param credentialId - The passkey credential ID
     * @param publicKey - The public key associated with the passkey
     * @param name - Username or display name
     * @throws {RecoveryBackendError} If the backend refuses the link or cannot be reached
     */
    async addPasskeyToAccount(
        address: Address,
        credentialId: string,
        publicKey: `0x${string}`,
        name: string
    ): Promise<void> {
        this.validateDisplayName(name);
        this.validateCredentialId(credentialId);

        await addPasskeyToAccountInBackend(
            address,
            { credentialId, publicKey, displayName: name.trim() },
            this.apiKey,
            false,
            this.preference.serverUrl
        );
    }

    /**
     * Lookup and store a passkey account for login (import existing credential)
     * Looks up the passkey from the backend by credentialId, then stores locally
     * @param credentialId - The passkey credential ID to lookup
     * @param address - Wallet address associated with the passkey
     * @param dev - Whether to use the staging environment (default: false)
     * @param account - The record the account was created from
     * @throws {PasskeyLookupError} If backend lookup fails or passkey not found
     */
    async storePasskeyAccountForLogin(
        credentialId: string,
        address: Address,
        dev = false,
        account?: AccountRecord
    ): Promise<void> {
        // Lookup from the passkey server first
        const serverUrl = this.preference.serverUrl;
        const passkeyData = await lookupPasskeyFromBackend(credentialId, this.apiKey, dev, serverUrl);

        // Store auth state (validates inputs)
        this.storeAuthState(address, credentialId);

        // Create account metadata (marked as imported)
        // Use WebAuthn's credentialId param (not backend's) to prevent encoding mismatches
        const newAccount: PasskeyAccount = {
            username: passkeyData.displayName.trim(),
            credentialId,
            publicKey: passkeyData.publicKey as `0x${string}`,
            address,
            ...(account ? { account } : {}),
            creationDate: new Date().toISOString(),
            isImported: true,
        };

        // Add to accounts list
        this.addAccountToList(newAccount);
    }

    /**
     * Remove a passkey account from the stored list
     * If the removed account is currently active, logout the user
     * @param credentialId - The credential ID to remove
     */
    removeAccount(credentialId: string): void {
        const accounts = this.fetchAccounts();
        const filteredAccounts = accounts.filter((account) => account.credentialId !== credentialId);
        this.storage.setItem('accounts', filteredAccounts);
        this.writeUnsentAuthenticatorInfo(credentialId, undefined);

        // If removing the currently active credential, clear auth state
        const activeCredentialId = this.fetchActiveCredentialId();
        if (activeCredentialId === credentialId) {
            this.logout();
        }
    }

    /**
     * Clear all stored data (accounts, auth state, authenticator info not yet sent)
     */
    clearAll(): void {
        this.storage.removeItem('authState');
        this.storage.removeItem('accounts');
        this.storage.removeItem(UNSENT_AUTHENTICATOR_FIELDS);
    }

    /**
     * Get account by credential ID
     */
    getAccountByCredentialId(credentialId: string): PasskeyAccount | undefined {
        const accounts = this.fetchAccounts();
        return accounts.find((account) => account.credentialId === credentialId);
    }

    /**
     * Get the currently active account
     */
    getCurrentAccount(): PasskeyAccount | undefined {
        const credentialId = this.fetchActiveCredentialId();
        if (!credentialId) {
            return undefined;
        }
        return this.getAccountByCredentialId(credentialId);
    }

    /**
     * Check if an account exists
     */
    hasAccount(credentialId: string): boolean {
        return this.getAccountByCredentialId(credentialId) !== undefined;
    }

    /**
     * Get provider preference configuration
     */
    getPreference(): JawProviderPreference {
        return { ...this.preference };
    }

    /**
     * Update provider preference configuration
     */
    updatePreference(preference: Partial<JawProviderPreference>): void {
        this.preference = { ...this.preference, ...preference };
    }

    /**
     * Validate credential ID format
     */
    private validateCredentialId(credentialId: string): void {
        if (!credentialId || !PasskeyManager.CREDENTIAL_ID_REGEX.test(credentialId)) {
            throw new Error(`Invalid credential ID format: ${credentialId}`);
        }
    }

    /**
     * Validate display name
     */
    private validateDisplayName(name: string): void {
        const trimmedName = name.trim();
        if (!trimmedName) {
            throw new Error('Display name cannot be empty');
        }
        if (trimmedName.length > 100) {
            throw new Error('Display name cannot exceed 100 characters');
        }
    }
}

const AUTHENTICATOR_FIELDS = ['prfSupported', 'aaguid', 'backupEligible', 'backupState'] as const;
type AuthenticatorField = (typeof AUTHENTICATOR_FIELDS)[number];

/** Storage key of the authenticator fields the passkey server has not taken yet, per credential ID. */
const UNSENT_AUTHENTICATOR_FIELDS = 'authenticatorInfoUnsent';

/** Failed sends in a row after which unsent fields are given up, so a lasting failure is not resent forever. */
const MAX_FAILED_SENDS = 3;

type UnsentAuthenticatorInfo = { fields: AuthenticatorField[]; failedSends: number };

function authenticatorFieldsOf(info: PasskeyAuthenticatorInfo): AuthenticatorField[] {
    return AUTHENTICATOR_FIELDS.filter((field) => info[field] !== undefined);
}

function pickAuthenticatorFields(account: PasskeyAccount, fields: Set<AuthenticatorField>): PasskeyAuthenticatorInfo {
    const picked: PasskeyAuthenticatorInfo = {};
    for (const field of AUTHENTICATOR_FIELDS) {
        if (fields.has(field) && account[field] !== undefined) {
            (picked as Record<string, unknown>)[field] = account[field];
        }
    }
    return picked;
}

/**
 * Whether sending a failed update again could succeed: after a 5xx, a 408 or a
 * 429, a 401 for an update sent with a proof (a device clock that was off may
 * be fixed), or a network error with no answer at all. Anything else is final,
 * such as a 400 (the body itself is refused), a 404 (the server does not know
 * the passkey or the route), a 401 for an update sent without a proof, which
 * this client cannot give, or a 2xx answer without data.
 */
function sendingAgainCanHelp(error: unknown, sentProof: boolean): boolean {
    const status = httpStatus(error);
    if (status === undefined) return noAnswerCameBack(error);
    if (status >= 500 || status === 408 || status === 429) return true;
    return status === 401 && sentProof;
}

/** Whether the call failed in axios with no response: the network, a timeout, an aborted request. */
function noAnswerCameBack(error: unknown): boolean {
    const cause = (error as { cause?: unknown } | null)?.cause ?? error;
    return (cause as { isAxiosError?: unknown } | null)?.isAxiosError === true;
}

/** The HTTP status of a failed passkey server call, from restCall's error or an axios one. */
function httpStatus(error: unknown): number | undefined {
    const cause = (error as { cause?: unknown } | null)?.cause ?? error;
    const { status, response } = (cause ?? {}) as { status?: unknown; response?: { status?: unknown } };
    if (typeof status === 'number') return status;
    if (typeof response?.status === 'number') return response.status;
    return undefined;
}

/** The observed fields that change the stored entry, under recordAuthenticatorInfo's merge rules. */
function authenticatorChanges(stored: PasskeyAccount, observed: PasskeyAuthenticatorInfo): PasskeyAuthenticatorInfo {
    const changes: PasskeyAuthenticatorInfo = {};
    for (const field of ['backupEligible', 'backupState'] as const) {
        if (observed[field] !== undefined && observed[field] !== stored[field]) changes[field] = observed[field];
    }
    if (observed.prfSupported === true && stored.prfSupported !== true) changes.prfSupported = true;
    if (observed.prfSupported === false && stored.prfSupported === undefined) changes.prfSupported = false;
    if (observed.aaguid !== undefined && stored.aaguid === undefined) changes.aaguid = observed.aaguid;
    return changes;
}

/** The authenticator fields `incoming` has that `existing` lacks. */
function missingAuthenticatorFields(existing: PasskeyAccount, incoming: PasskeyAccount): PasskeyAuthenticatorInfo {
    const patch: PasskeyAuthenticatorInfo = {};
    for (const field of AUTHENTICATOR_FIELDS) {
        if (existing[field] === undefined && incoming[field] !== undefined) {
            (patch as Record<string, unknown>)[field] = incoming[field];
        }
    }
    return patch;
}
