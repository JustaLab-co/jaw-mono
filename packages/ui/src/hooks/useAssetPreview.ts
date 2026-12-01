import { useEffect, useState } from 'react';
import type { Address } from 'viem';
import type { TransactionCall } from '@jaw.id/core';
import { simulateAssetChanges, SimulationRefusedError, type AssetDelta } from '../utils/assetPreview';
import type { RevertCause } from '../utils/transactionFailure';

// Waits before the 2nd and 3rd simulation. A slow uplink can time out the first attempt and clear by the next.
const RETRY_DELAYS_MS = [3_000, 10_000];

export interface UseAssetPreviewConfig {
  account?: Address;
  calls: TransactionCall[];
  chainId: number;
  apiKey?: string;
  enabled?: boolean;
}

export interface UseAssetPreviewResult {
  assetsOut: AssetDelta[];
  assetsIn: AssetDelta[];
  error: boolean;
  /** The simulation is running for the current calls. */
  loading: boolean;
  /** The simulation answered for the current calls, so `willRevert` is its verdict. */
  simulated: boolean;
  /** True when the simulation ran and a call in the batch reverted — the batch would fail on-chain. */
  willRevert: boolean;
  /** Set only when `willRevert` — why it reverted, so a balance shortfall can read as "insufficient funds". */
  revertCause?: RevertCause;
  /** The first run reverted and the batch is being simulated again on a newer block. */
  rechecking: boolean;
  /** Set only when `willRevert` and the revert says why: its decoded reason, or a custom error's selector. */
  revertReason?: string;
}

/**
 * Simulate a batch and split the net balance changes into outgoing/incoming.
 * A rejected simulation is retried after `RETRY_DELAYS_MS`, unless the node refused the batch; only the last failure is swallowed into
 * `error`, so a failed/unsupported simulation never blocks signing.
 */
export function useAssetPreview({
  account,
  calls,
  chainId,
  apiKey,
  enabled = true,
}: UseAssetPreviewConfig): UseAssetPreviewResult {
  const [assetsOut, setAssetsOut] = useState<AssetDelta[]>([]);
  const [assetsIn, setAssetsIn] = useState<AssetDelta[]>([]);
  const [error, setError] = useState<boolean>(false);
  const [loading, setLoading] = useState(false);
  const [simulated, setSimulated] = useState(false);
  const [willRevert, setWillRevert] = useState<boolean>(false);
  const [revertCause, setRevertCause] = useState<RevertCause | undefined>(undefined);
  const [revertReason, setRevertReason] = useState<string | undefined>(undefined);
  const [rechecking, setRechecking] = useState(false);

  // Collision-safe content key so the effect re-runs only when the batch actually changes.
  const callsKey = JSON.stringify(calls.map((c) => [c.to, c.value?.toString(), c.data]));

  useEffect(() => {
    if (!enabled || !account || calls.length === 0) {
      setAssetsOut([]);
      setAssetsIn([]);
      setError(false);
      setLoading(false);
      setSimulated(false);
      setWillRevert(false);
      setRevertCause(undefined);
      setRevertReason(undefined);
      setRechecking(false);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    setAssetsOut([]);
    setAssetsIn([]);
    setError(false);
    setLoading(true);
    setSimulated(false);
    setWillRevert(false);
    setRevertCause(undefined);
    setRevertReason(undefined);
    setRechecking(false);

    // `loading` stays true through the retry waits: the preview has not given its verdict yet.
    const run = (attempt: number) => {
      const onRecheck = () => {
        if (!cancelled) setRechecking(true);
      };
      simulateAssetChanges({ chainId, apiKey, account, calls, signal: controller.signal, onRecheck })
        .then(({ deltas, willRevert, revertCause, revertReason, unreadable }) => {
          if (cancelled) return;
          setLoading(false);
          setRechecking(false);
          setError(!!unreadable);
          setSimulated(true);
          setWillRevert(willRevert);
          setRevertCause(revertCause);
          setRevertReason(revertReason);
          setAssetsOut(deltas.filter((d) => d.direction === 'out'));
          setAssetsIn(deltas.filter((d) => d.direction === 'in'));
        })
        .catch((err) => {
          if (cancelled) return;
          console.warn('Asset preview simulation failed', err);
          const delay = err instanceof SimulationRefusedError ? undefined : RETRY_DELAYS_MS[attempt];
          if (delay !== undefined) {
            retryTimer = setTimeout(() => run(attempt + 1), delay);
            return;
          }
          setLoading(false);
          setRechecking(false);
          setError(true);
          setAssetsOut([]);
          setAssetsIn([]);
          setWillRevert(false);
          setRevertCause(undefined);
        });
    };
    run(0);

    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(retryTimer);
    };
  }, [enabled, account, chainId, apiKey, callsKey]);

  return { assetsOut, assetsIn, error, loading, simulated, rechecking, willRevert, revertCause, revertReason };
}
