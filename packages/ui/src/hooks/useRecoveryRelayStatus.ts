'use client';

import { useEffect, useMemo, useState } from 'react';
import { getAdminBatch, type AdminBatchChain } from '@jaw.id/core';
import type { Hex } from 'viem';
import { recoveryRelayState } from '../utils/recoverySetup';
import { isNotFound } from './useRecoveryRequest';

/**
 * How often a relayed change is polled while a network is on its way, the longest wait between
 * two polls once it backs off, and how long a network may stay on its way before the screen says
 * it is taking a while.
 */
export const RECOVERY_RELAY_POLL_MS = 3_000;
export const RECOVERY_RELAY_POLL_MAX_MS = 60_000;
export const RECOVERY_RELAY_POLL_TIMEOUT_MS = 300_000;

/** One relayed batch: its id (none for the account door) and the statuses the submit answered with. */
export interface RelayedBatch {
  batchId?: Hex;
  chains: AdminBatchChain[];
}

export interface UseRecoveryRelayStatusResult {
  /** The latest status per network, every batch's in order: the starting statuses until a poll lands. */
  chains: AdminBatchChain[];
  /** No network is on its way or paused any more: nothing is polled. */
  settled: boolean;
  /** A network is still on its way after the timeout; the screen keeps polling, further apart. */
  timedOut: boolean;
  /** A batch answered that it doesn't exist: it is no longer polled, and its last statuses stay. */
  missing: boolean;
}

/** Whether a network can still move: on its way, or paused until recovery is back on there. */
function moving(chains: readonly AdminBatchChain[]): boolean {
  return chains.some((chain) => {
    const state = recoveryRelayState(chain.status);
    return state === 'updating' || state === 'paused';
  });
}

function updating(chains: readonly AdminBatchChain[]): boolean {
  return chains.some((chain) => recoveryRelayState(chain.status) === 'updating');
}

/**
 * Polls relayed admin batches (`getAdminBatch`) until no network of any of them can still move. A
 * batch has no status of its own: it is done when every network's job is.
 *
 * Every few seconds while a network is on its way. A network whose change is paused can still
 * move once recovery is back on there, so it is polled too, further apart each time, up to a
 * minute. A poll that fails backs off the same way and the last statuses stay on screen; a batch
 * the backend answers 404 for is not polled again, and `missing` says so.
 *
 * @param batches - The batches to poll, in the order their networks are listed
 */
export function useRecoveryRelayBatches(batches: RelayedBatch[], apiKey?: string): UseRecoveryRelayStatusResult {
  // The batches are the submit's answers: they change only with their ids.
  const key = batches.map((batch) => batch.batchId ?? '').join(',');
  const [state, setState] = useState(() => ({
    chains: batches.map((batch) => batch.chains),
    missing: batches.map(() => false),
    timedOut: false,
  }));

  useEffect(() => {
    const chainsOf = batches.map((batch) => batch.chains);
    const missing = batches.map(() => false);
    setState({ chains: [...chainsOf], missing: [...missing], timedOut: false });
    const live = (i: number) => !!batches[i].batchId && !missing[i] && moving(chainsOf[i]);
    if (!batches.some((_, i) => live(i))) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wait = RECOVERY_RELAY_POLL_MS;
    const startedAt = Date.now();

    const poll = async () => {
      let failed = false;
      await Promise.all(
        batches.map(async (batch, i) => {
          if (!live(i)) return;
          try {
            chainsOf[i] = (await getAdminBatch(batch.batchId as Hex, apiKey)).chains;
          } catch (error) {
            if (isNotFound(error)) missing[i] = true;
            else failed = true;
          }
        })
      );
      if (cancelled) return;
      const onItsWay = chainsOf.some((chains, i) => !missing[i] && updating(chains));
      const late = onItsWay && Date.now() - startedAt >= RECOVERY_RELAY_POLL_TIMEOUT_MS;
      setState({ chains: [...chainsOf], missing: [...missing], timedOut: late });
      if (!batches.some((_, i) => live(i))) return;
      wait = onItsWay && !failed && !late ? RECOVERY_RELAY_POLL_MS : Math.min(wait * 2, RECOVERY_RELAY_POLL_MAX_MS);
      timer = setTimeout(poll, wait);
    };
    timer = setTimeout(poll, RECOVERY_RELAY_POLL_MS);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
    // `batches` is read through `key`: a new array for the same batches polls nothing new.
  }, [key, apiKey]);

  return useMemo(() => {
    const chains = state.chains.flat();
    const live = state.chains.some((list, i) => !!batches[i]?.batchId && !state.missing[i] && moving(list));
    return { chains, settled: !live, timedOut: state.timedOut, missing: state.missing.some(Boolean) };
    // `batches` is read through `key`, as above.
  }, [state, key]);
}

/**
 * Polls one relayed admin batch: `useRecoveryRelayBatches` for a single batch.
 *
 * @param batchId - The batch to poll; nothing is polled without one (the account door has none)
 * @param initial - The statuses the submit answered with, shown until the first poll lands
 */
export function useRecoveryRelayStatus(
  batchId: Hex | undefined,
  initial: AdminBatchChain[],
  apiKey?: string
): UseRecoveryRelayStatusResult {
  // `initial` is the submit's answer for this batch: it changes only with the batch id.
  const batches = useMemo(() => [{ batchId, chains: initial }], [batchId]);
  return useRecoveryRelayBatches(batches, apiKey);
}
