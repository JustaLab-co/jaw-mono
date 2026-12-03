'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  assertCeremonyForRequest,
  decideRecoveryRetry,
  getCeremony,
  getRecoveryConfig,
  isFinalRecoveryError,
  isRecoveryBackendError,
  readRecoveryRequests,
  type CeremonyListEntry,
} from '@jaw.id/core';
import type { Address } from 'viem';
import { recoveryWarningStage, type PendingRecovery } from '../utils/recoveryRequest';

/**
 * After a failed check, how long the hook waits before each try of its own, for a failure that
 * is no recovery error that passes soon; one that does waits what `decideRecoveryRetry` gives it.
 * Once the tries are spent it waits for `retry`.
 */
export const PENDING_RECOVERIES_RETRY_MS: readonly number[] = [2_000, 4_000, 8_000];

/**
 * The account's recovery requests that can still complete, or why that is not known:
 * - `idle`: no account to read.
 * - `checking`: the read is on its way.
 * - `none`: the account has no request that can still complete.
 * - `pending`: it has these, newest first.
 * - `failed`: they could not be read, in full or at all. Nothing is known, so a screen says it
 *   could not check, never that nothing is pending. `error` is what the read failed with.
 *
 * `stale` on `none` and `pending`: the read again failed, so this is the answer of the read
 * before, kept on screen rather than dropped.
 */
export type PendingRecoveriesCheck =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'none'; stale?: boolean }
  | { status: 'pending'; requests: PendingRecovery[]; stale?: boolean }
  | { status: 'failed'; error?: unknown };

export type UsePendingRecoveriesResult = PendingRecoveriesCheck & {
  /** Read again now, after a failure or once something changed (a cancel was sent, say). */
  retry: () => void;
};

/** The approvals so far of a request still collecting them; null when they could not be read. */
async function approvalsOf(
  entry: CeremonyListEntry,
  apiKey?: string
): Promise<{ threshold: number | null; collected: number | null }> {
  try {
    const ceremony = await getCeremony(entry.requestId, apiKey);
    assertCeremonyForRequest(ceremony, entry.requestId);
    return { threshold: ceremony.threshold, collected: ceremony.collected };
  } catch {
    return { threshold: null, collected: null };
  }
}

/**
 * Every request open somewhere, as core's `readRecoveryRequests` sorts them, with the manager's
 * answer per network and, while collecting, its approvals.
 */
async function readPending(account: Address, apiKey?: string): Promise<PendingRecovery[]> {
  const { chains } = await getRecoveryConfig(account, apiKey);
  const { pending } = await readRecoveryRequests(account, chains, apiKey);
  return await Promise.all(
    pending.map(async (entry) => {
      const onChain = entry.onChain ?? [];
      const stage = recoveryWarningStage({ chains: entry.chains, onChain });
      const approvals =
        stage === 'collecting' ? await approvalsOf(entry, apiKey) : { threshold: null, collected: null };
      return { ...entry, onChain, ...approvals };
    })
  );
}

/**
 * The account's recovery requests that can still complete, newest first: what `Account.getRecovery`
 * returns as `pending`, read with no session behind it (`getRecoveryConfig`, then
 * `readRecoveryRequests`), so the owner's warning and the guardian's "more than one open request"
 * can read it before anyone signs in. A request the backend calls failed, cancelled, skipped or not
 * included is in it while a network's manager still holds it.
 *
 * A read that fails, or a list that could not be read in full (`RecoveryListIncompleteError`),
 * is `failed`, never `none`; a read again for the same account that fails keeps the last answer
 * on screen, marked `stale`. The hook then tries again on its own, after each of
 * `PENDING_RECOVERIES_RETRY_MS` or the wait `decideRecoveryRetry` gives an error that passes soon,
 * and after that waits for `retry`. A failure the backend says will not pass is not tried again.
 *
 * @param account - The account to read; nothing is read without one
 */
export function usePendingRecoveries(account: Address | undefined, apiKey?: string): UsePendingRecoveriesResult {
  const [check, setCheck] = useState<PendingRecoveriesCheck>({ status: account ? 'checking' : 'idle' });
  // Bumped by `retry`: a new read, with the tries of its own counted afresh.
  const [round, setRound] = useState(0);
  // The account the last answer is about: a read again for the same account keeps that answer on
  // screen until the new one lands, a read for another account starts from nothing.
  const answeredFor = useRef<Address | undefined>(undefined);

  useEffect(() => {
    if (!account) {
      answeredFor.current = undefined;
      setCheck({ status: 'idle' });
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const read = async (attempt: number) => {
      try {
        const requests = await readPending(account, apiKey);
        if (cancelled) return;
        answeredFor.current = account;
        setCheck(requests.length === 0 ? { status: 'none' } : { status: 'pending', requests });
      } catch (error) {
        if (cancelled) return;
        const known = answeredFor.current === account;
        answeredFor.current = account;
        setCheck((previous) =>
          known && (previous.status === 'pending' || previous.status === 'none')
            ? { ...previous, stale: true }
            : { status: 'failed', error }
        );
        if (isFinalRecoveryError(error)) return;
        const fallback = PENDING_RECOVERIES_RETRY_MS[attempt];
        if (fallback === undefined) return;
        const decision =
          isRecoveryBackendError(error) && error.retry.kind === 'soon' ? decideRecoveryRetry(error, attempt + 1) : null;
        timer = setTimeout(() => void read(attempt + 1), decision?.retry ? decision.afterMs : fallback);
      }
    };
    setCheck((previous) =>
      answeredFor.current === account && (previous.status === 'pending' || previous.status === 'none')
        ? previous
        : { status: 'checking' }
    );
    void read(0);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [account, apiKey, round]);

  const retry = useCallback(() => setRound((value) => value + 1), []);
  return { ...check, retry };
}
