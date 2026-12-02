'use client';

import { useEffect, useState } from 'react';
import {
  assertCeremonyForRequest,
  decideRecoveryRetry,
  getCeremony,
  isRecoveryBackendError,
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
  /** What the last read failed with, while `failed`; null once a read lands. */
  error: unknown;
  /**
   * The last read failed with an error that answers the same however often it is asked (the
   * app's key refused, say): nothing is read again, and a screen says why with `error`.
   */
  stopped: boolean;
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
 * Whether a failed read answers the same however often it is asked: the recovery backend answered
 * it, and its rule is that the same request gets the same answer (`no`) or must change first
 * (`after-fix`). A read that got no answer at all is never final.
 */
export function isFinalRecoveryReadError(error: unknown): boolean {
  return (
    isRecoveryBackendError(error) &&
    error.status !== null &&
    (error.retry.kind === 'no' || error.retry.kind === 'after-fix')
  );
}

/**
 * How long to wait before reading again after a read failed: the wait `decideRecoveryRetry` gives
 * a recovery error that passes soon, the longest wait for one that passes later, else twice the
 * last wait, up to the longest. Null for a read that will not pass (`isFinalRecoveryReadError`).
 *
 * @param failures - How many reads in a row failed, this one included
 */
export function recoveryReadBackoff(
  error: unknown,
  failures: number,
  lastWait: number,
  maxWait: number
): number | null {
  if (isFinalRecoveryReadError(error)) return null;
  if (isRecoveryBackendError(error) && error.retry.kind === 'later') return maxWait;
  const decision = isRecoveryBackendError(error) ? decideRecoveryRetry(error, failures) : { retry: false as const };
  return decision.retry ? decision.afterMs : Math.min(lastWait * 2, maxWait);
}

/**
 * Follows a recovery request (`getCeremony`) while its status is on screen: read at once, then
 * every five seconds until no network can move. Guardians approve while the user waits on the
 * call, so their approvals appear as they land. A read that fails is tried again after the wait
 * `recoveryReadBackoff` gives, and the last known state stays on screen meanwhile; a read that
 * fails with an error that will not pass stops the reads and is kept as `error`. A request the
 * backend does not have, or one that is not the request its id names, is not read again.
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
  const [error, setError] = useState<unknown>(null);
  const [stopped, setStopped] = useState(false);

  useEffect(() => {
    setCeremony(null);
    setOnChain(null);
    setFailed(false);
    setProblem(null);
    setError(null);
    setStopped(false);
    if (!requestId) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait = RECOVERY_REQUEST_POLL_MS;
    let failures = 0;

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
        setError(null);
        failures = 0;
        wait = RECOVERY_REQUEST_POLL_MS;
        if (isRecoveryRequestSettled(fresh)) return;
      } catch (readError) {
        if (cancelled) return;
        if (isNotFound(readError)) {
          setCeremony(null);
          setOnChain(null);
          setProblem('not-found');
          return;
        }
        setFailed(true);
        setError(readError);
        failures += 1;
        const next = recoveryReadBackoff(readError, failures, wait, RECOVERY_REQUEST_MAX_POLL_MS);
        if (next === null) {
          setStopped(true);
          return;
        }
        wait = next;
      }
      timer = setTimeout(poll, wait);
    };
    void poll();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [requestId, apiKey, withOnChain]);

  return {
    ceremony,
    onChain,
    failed,
    error,
    stopped,
    problem,
    settled: !!ceremony && isRecoveryRequestSettled(ceremony),
  };
}
