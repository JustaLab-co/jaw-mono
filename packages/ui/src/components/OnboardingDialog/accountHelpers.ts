import { Account, type PasskeyAccount } from '@jaw.id/core';
import { resolveAccountRecord } from '@jaw.id/core/internal';
import type { Address } from 'viem';
import type { LocalStorageAccount } from './types';

/** Map a stored core account to the OnboardingDialog account shape. */
export function toLocalStorageAccount(account: PasskeyAccount): LocalStorageAccount {
  return {
    username: account.username,
    creationDate: new Date(account.creationDate),
    credentialId: account.credentialId,
    isImported: account.isImported,
    address: account.address,
  };
}

/** Stored accounts in the OnboardingDialog account shape. */
export function getStoredLocalAccounts(apiKey?: string): LocalStorageAccount[] {
  return Account.getStoredAccounts(apiKey).map(toLocalStorageAccount);
}

/**
 * Derive + persist addresses for stored records that predate address
 * persistence (offline, from each record's stored public key), returning
 * credentialId → address for every record that has one.
 */
export async function backfillLocalAccountAddresses(params: { apiKey?: string }): Promise<Record<string, string>> {
  const accounts = await Account.backfillStoredAccountAddresses({ apiKey: params.apiKey });
  const byCredentialId: Record<string, string> = {};
  for (const account of accounts) {
    if (account.credentialId && account.address) byCredentialId[account.credentialId] = account.address;
  }
  return byCredentialId;
}

/**
 * The address of a stored account, offline and with no prompt: the one stored with it, else the
 * one its stored record or public key resolves to, which is what `backfillLocalAccountAddresses`
 * fills in. A connect screen reads the stored list before the dialog's backfill writes that
 * address, so it resolves the address here to read the account's requests on the first open.
 * Undefined when the entry resolves to none.
 */
export function storedAccountAddress(
  account: Pick<PasskeyAccount, 'address' | 'account' | 'publicKey'>
): Address | undefined {
  if (account.address) return account.address;
  try {
    return resolveAccountRecord(account.account, account.publicKey).address;
  } catch {
    return undefined;
  }
}

/**
 * credentialId of the currently-authenticated account (from jaw:passkey:authState),
 * used to pick the "Continue as" default in OnboardingDialog.
 */
export function getLastAuthenticatedCredentialId(apiKey?: string): string | null {
  return Account.getCurrentAccount(apiKey)?.credentialId ?? null;
}
