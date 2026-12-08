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
  type RecoveryRetry,
} from '@jaw.id/core';
import type { Address } from 'viem';
import { recoveryWarningStage, type PendingRecovery } from '../utils/recoveryRequest';

/**
 * After a failed check, how long the hook waits before each try of its own. A failure the backend
 * says passes soon waits what `decideRecoveryRetry` gives it, and never less than the wait the
 * server asked for; one it says passes later is not tried again on its own. Once the tries are
 * spent the hook waits for `retry`.
 */
export const PENDING_RECOVERIES_RETRY_MS: readonly number[] = [2_000, 4_000, 8_000];

/** How many requests' approvals the hook reads at once. */
export const PENDING_APPROVALS_IN_FLIGHT = 4;

/**
 * How many requests' approvals the hook reads at most, the newest first. A request past it is
 * shown without its count, as one whose approvals were not read.
 */
export const MAX_PENDING_APPROVAL_READS = 20;

/**
 * What a read of the account's requests could not cover, as core's `readRecoveryRequests` says it;
 * each is set only when true:
 * - `pendingIncomplete`: the requests the backend lists as open could not all be read, so there
 *   may be more than these.
 * - `recentIncomplete`: the recent requests could not all be read, so a recent request the backend
 *   lists as closed that a network still holds may be missing.
 *
 * A screen says so under whatever it lists, and offers `retry`.
 */
export type PendingRecoveriesGaps = { pendingIncomplete?: true; recentIncomplete?: true };

/**
 * The account's open recovery requests, or why they are not known:
 * - `idle`: no account to read.
 * - `checking`: the read is on its way.
 * - `none`: no request read is open, as core's `pending` read says: none is listed as open, held
 *   by a manager, or possibly held where a network could not be read. It says nothing of closed
 *   requests whose guardian approvals are still valid. With a gap (`PendingRecoveriesGaps`) the
 *   read did not cover everything, so a screen never says nothing is open.
 * - `pending`: these are open, newest first; with a gap, there may be others.
 * - `failed`: they could not be read at all. Nothing is known, so a screen says it could not
 *   check, never that nothing is pending. `error` is what the read failed with.
 *
 * `stale` on `none` and `pending`: the read again failed, so this is the answer of the read
 * before, kept on screen rather than dropped.
 */
export type PendingRecoveriesCheck =
  | { status: 'idle' }
  | { status: 'checking' }
  | ({ status: 'none'; stale?: boolean } & PendingRecoveriesGaps)
  | ({ status: 'pending'; requests: PendingRecovery[]; stale?: boolean } & PendingRecoveriesGaps)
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
 * answer per network and, while collecting, its approvals: read `PENDING_APPROVALS_IN_FLIGHT` at a
 * time, for the newest `MAX_PENDING_APPROVAL_READS` requests still collecting. With them, what the
 * read could not cover.
 */
async function readPending(
  account: Address,
  apiKey?: string
): Promise<{ requests: PendingRecovery[]; gaps: PendingRecoveriesGaps }> {
  const { chains } = await getRecoveryConfig(account, apiKey);
  const { pending, pendingIncomplete, recentIncomplete } = await readRecoveryRequests(account, chains, apiKey);
  const gaps: PendingRecoveriesGaps = {
    ...(pendingIncomplete ? { pendingIncomplete: true } : {}),
    ...(recentIncomplete ? { recentIncomplete: true } : {}),
  };
  const requests = pending.map((entry) => ({ ...entry, onChain: entry.onChain ?? [] }));
  const collecting = requests
    .filter((entry) => recoveryWarningStage(entry) === 'collecting')
    .slice(0, MAX_PENDING_APPROVAL_READS);
  const approvals = new Map<CeremonyListEntry, { threshold: number | null; collected: number | null }>();
  let next = 0;
  const reader = async () => {
    while (next < collecting.length) {
      const entry = collecting[next++];
      approvals.set(entry, await approvalsOf(entry, apiKey));
    }
  };
  await Promise.all(Array.from({ length: Math.min(PENDING_APPROVALS_IN_FLIGHT, collecting.length) }, reader));
  return {
    requests: requests.map((entry) => ({
      ...entry,
      ...(approvals.get(entry) ?? { threshold: null, collected: null }),
    })),
    gaps,
  };
}

/** The retry rule a recovery backend error carries, when the error is one. */
function retryOf(error: unknown): RecoveryRetry | undefined {
  return isRecoveryBackendError(error) ? error.retry : undefined;
}

/**
 * How long the hook waits before its own next try after the `attempt`-th failure, counted from 0;
 * null when it leaves the next one to `retry`. A failure that passes later gave no wait, so it is
 * not tried again on its own. One that passes soon waits what `decideRecoveryRetry` gives it, else
 * the hook's own wait, and never less than the wait the server asked for. Any other failure waits
 * the hook's own `PENDING_RECOVERIES_RETRY_MS`.
 */
function nextTryAfter(error: unknown, attempt: number): number | null {
  const own = PENDING_RECOVERIES_RETRY_MS[attempt];
  if (own === undefined) return null;
  const rule = retryOf(error);
  if (rule?.kind === 'later') return null;
  if (rule?.kind !== 'soon' || !isRecoveryBackendError(error)) return own;
  const decision = decideRecoveryRetry(error, attempt + 1);
  return Math.max(decision.retry ? decision.afterMs : own, rule.afterMs);
}

/**
 * The account's open recovery requests, newest first: what `Account.getRecovery` returns as
 * `pending`, read with no session behind it (`getRecoveryConfig`, then `readRecoveryRequests`), so
 * the owner's warning and the guardian's "more than one open request" can read it before anyone
 * signs in. A recent request the backend calls failed, cancelled, skipped or not included is in it
 * while a network's manager still holds it, or may hold it where the network could not be read
 * (`uncheckedChainIds`). A list that could not be read in full gives what was read, with
 * `pendingIncomplete` or `recentIncomplete` set.
 *
 * A read that fails is `failed`, never `none`; a read again for the same account that fails keeps
 * the last answer on screen, marked `stale`. The hook then tries again on its own, after each of
 * `PENDING_RECOVERIES_RETRY_MS`, or for an error that passes soon the wait `decideRecoveryRetry`
 * gives it, never sooner than the server asked; after that it waits for `retry`. A failure the
 * backend says will not pass, or passes only later, is not tried again on its own.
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
        const { requests, gaps } = await readPending(account, apiKey);
        if (cancelled) return;
        answeredFor.current = account;
        setCheck(requests.length === 0 ? { status: 'none', ...gaps } : { status: 'pending', requests, ...gaps });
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
        const wait = nextTryAfter(error, attempt);
        if (wait === null) return;
        timer = setTimeout(() => void read(attempt + 1), wait);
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
