'use client';

import { useCallback, useEffect, useState } from 'react';
import { isAddress, getAddress, type Address } from 'viem';
import { resolveStoredAccountAddress, type StoredAccountEntry } from '@jaw.id/core/internal';

/**
 * The account a stored device entry signs for, or why that is not known:
 * - `idle`: no entry to look up.
 * - `resolving`: the passkey service is being asked, for an entry that stored no address.
 * - `resolved`: the account's address.
 * - `failed`: it could not be told. Nothing is known, so a screen says it could not check, never
 *   that the account has nothing to warn about.
 */
export type StoredAccountAddressCheck =
  | { status: 'idle' }
  | { status: 'resolving' }
  | { status: 'resolved'; address: Address }
  | { status: 'failed'; error: unknown };

export type UseStoredAccountAddressResult = StoredAccountAddressCheck & {
  /** Look it up again, after a failure. */
  retry: () => void;
};

/** The address an entry stored, when it stored one. */
function storedAddress(entry: StoredAccountEntry | undefined): Address | undefined {
  const stored = entry?.address ?? entry?.account?.address;
  return typeof stored === 'string' && isAddress(stored, { strict: false }) ? getAddress(stored) : undefined;
}

/**
 * The address of the account a stored device entry signs for, the way sign-in resolves it (core's
 * `resolveStoredAccountAddress`): the address the entry stored, else its record's, else the one its
 * key derives under the recipe it stored, else the passkey service's record for its credential.
 * Never an address derived by assuming a recipe. A connect screen reads the stored list before the
 * stored addresses are filled in, so it looks the account up here to read its requests.
 *
 * @param entry - The stored entry; nothing is looked up without one
 * @param options.apiKey - API key for the passkey service
 * @param options.serverUrl - The passkey server the app configured; JAW's when omitted
 */
export function useStoredAccountAddress(
  entry: StoredAccountEntry | undefined,
  { apiKey, serverUrl }: { apiKey?: string; serverUrl?: string } = {}
): UseStoredAccountAddressResult {
  const known = storedAddress(entry);
  const [check, setCheck] = useState<StoredAccountAddressCheck>(
    !entry ? { status: 'idle' } : known ? { status: 'resolved', address: known } : { status: 'resolving' }
  );
  const [round, setRound] = useState(0);
  // An entry is the same one while its credential and what it stored are: a new object for it
  // looks nothing up again.
  const key = entry
    ? `${entry.credentialId}:${entry.publicKey}:${known ?? ''}:${entry.account ? JSON.stringify(entry.account) : ''}`
    : '';

  useEffect(() => {
    if (!entry) {
      setCheck({ status: 'idle' });
      return;
    }
    if (known) {
      setCheck({ status: 'resolved', address: known });
      return;
    }
    let cancelled = false;
    setCheck({ status: 'resolving' });
    resolveStoredAccountAddress(entry, { apiKey, serverUrl }).then(
      (address) => {
        if (!cancelled) setCheck({ status: 'resolved', address });
      },
      (error: unknown) => {
        if (!cancelled) setCheck({ status: 'failed', error });
      }
    );
    return () => {
      cancelled = true;
    };
    // `entry` is read through `key`: a new object for the same entry looks nothing up again.
  }, [key, apiKey, serverUrl, round]);

  const retry = useCallback(() => setRound((value) => value + 1), []);
  return { ...check, retry };
}
