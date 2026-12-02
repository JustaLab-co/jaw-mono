'use client';

import { useEffect, useState } from 'react';
import {
  assertCeremonyForRequest,
  getCeremony,
  readRecoveryRequestNetworks,
  type Ceremony,
  type RecoveryRequestOnChain,
} from '@jaw.id/core';
import type { Hex } from 'viem';
import { isRecoveryRequestSettled } from '../utils/recoveryRequest';

/** How often an open recovery request is read again while its status is on screen. */
export const RECOVERY_REQUEST_POLL_MS = 5_000;
/** The longest wait between reads while reads keep failing: the wait doubles up to this. */
export const RECOVERY_REQUEST_MAX_POLL_MS = 60_000;

/**
 * Why a request is not on screen, past a read that merely failed:
 * - `not-found`: the backend has no request by this id (404). Nothing is read again.
 * - `unverified`: what came back is not the request this id names (`assertCeremonyForRequest`).
 *   Nothing of it is shown, and nothing is read again.
 */
export type RecoveryRequestProblem = 'not-found' | 'unverified';

export interface UseRecoveryRequestResult {
  /**
   * The request as the backend holds it, checked against its id before it is returned; null until
   * the first read lands, and whenever there is a `problem`.
   */
  ceremony: Ceremony | null;
  /**
   * With `onChain`: the request as the manager holds it on each of its networks, read with each
   * read of the request once any network has gone past collecting approvals; null until then.
   */
  onChain: RecoveryRequestOnChain[] | null;
  /** The last read failed. The last known state stays on screen and a later read tries again. */
  failed: boolean;
  /** The request can't be shown, and is not read again. */
  problem: RecoveryRequestProblem | null;
  /** Every network reached an end: nothing is polled any more. */
  settled: boolean;
}

/** Whether a read failed because the backend has nothing by that id (404). */
export function isNotFound(error: unknown): boolean {
  const failure = error as { status?: unknown; response?: { status?: unknown } } | null;
  return failure?.status === 404 || failure?.response?.status === 404;
}

/**
 * Follows a recovery request (`getCeremony`) while its status is on screen: read at once, then
 * every five seconds until no network can move. Guardians approve while the user waits on the
 * call, so their approvals appear as they land. A read that fails is tried again after twice the
 * last wait, up to a minute; a request the backend does not have, or one that is not the request
 * its id names, is not read again.
 *
 * The twin of `useRecoveryRelayStatus` for a request, with no time limit: a request stays open
 * for days, and the screen polls only while it is open.
 *
 * @param requestId - The request to follow; nothing is read without one
 * @param options.onChain - Also read the request on each network's chain (`readRecoveryRequestNetworks`)
 */
export function useRecoveryRequest(
  requestId: Hex | null | undefined,
  apiKey?: string,
  options?: { onChain?: boolean }
): UseRecoveryRequestResult {
  const withOnChain = !!options?.onChain;
  const [ceremony, setCeremony] = useState<Ceremony | null>(null);
  const [onChain, setOnChain] = useState<RecoveryRequestOnChain[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [problem, setProblem] = useState<RecoveryRequestProblem | null>(null);

  useEffect(() => {
    setCeremony(null);
    setOnChain(null);
    setFailed(false);
    setProblem(null);
    if (!requestId) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait = RECOVERY_REQUEST_POLL_MS;

    const poll = async () => {
      try {
        const fresh = await getCeremony(requestId, apiKey);
        if (cancelled) return;
        try {
          assertCeremonyForRequest(fresh, requestId);
        } catch {
          setCeremony(null);
          setOnChain(null);
          setProblem('unverified');
          return;
        }
        // Nothing is on any chain while every network is still collecting approvals.
        const reachedChain = fresh.chains.some(
          (chain) => chain.status !== 'COLLECTING' && chain.status !== 'QUEUE_BLOCKED'
        );
        const marks = withOnChain && reachedChain ? await readRecoveryRequestNetworks(fresh, apiKey) : null;
        if (cancelled) return;
        setCeremony(fresh);
        if (withOnChain) setOnChain(marks);
        setFailed(false);
        wait = RECOVERY_REQUEST_POLL_MS;
        if (isRecoveryRequestSettled(fresh)) return;
      } catch (error) {
        if (cancelled) return;
        if (isNotFound(error)) {
          setCeremony(null);
          setOnChain(null);
          setProblem('not-found');
          return;
        }
        setFailed(true);
        wait = Math.min(wait * 2, RECOVERY_REQUEST_MAX_POLL_MS);
      }
      timer = setTimeout(poll, wait);
    };
    void poll();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [requestId, apiKey, withOnChain]);

  return { ceremony, onChain, failed, problem, settled: !!ceremony && isRecoveryRequestSettled(ceremony) };
}
