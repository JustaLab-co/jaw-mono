import { useEffect, useState } from 'react';
import type { Address } from 'viem';
import type { TransactionCall } from '@jaw.id/core';
import { simulateAssetChanges, SimulationRefusedError, type AssetDelta } from '../utils/assetPreview';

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
  /** The simulation answered for the current calls, so `willRevert` is its verdict. */
  simulated: boolean;
  /** True when the simulation ran and a call in the batch reverted — the batch would fail on-chain. */
  willRevert: boolean;
  /** The gas each call used in the last simulation, in order, when it ran. */
  gasUsed?: readonly bigint[];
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
  const [simulated, setSimulated] = useState(false);
  const [willRevert, setWillRevert] = useState<boolean>(false);
  const [gasUsed, setGasUsed] = useState<readonly bigint[] | undefined>(undefined);

  // Collision-safe content key so the effect re-runs only when the batch actually changes.
  const callsKey = JSON.stringify(calls.map((c) => [c.to, c.value?.toString(), c.data]));

  useEffect(() => {
    if (!enabled || !account || calls.length === 0) {
      setAssetsOut([]);
      setAssetsIn([]);
      setError(false);
      setSimulated(false);
      setWillRevert(false);
      setGasUsed(undefined);
      return;
    }

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    setAssetsOut([]);
    setAssetsIn([]);
    setError(false);
    setSimulated(false);
    setWillRevert(false);
    setGasUsed(undefined);

    const run = (attempt: number) => {
      simulateAssetChanges({ chainId, apiKey, account, calls })
        .then(({ deltas, willRevert, unreadable, gasUsed }) => {
          if (cancelled) return;
          setGasUsed(gasUsed);
          setError(!!unreadable);
          setSimulated(true);
          setWillRevert(willRevert);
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
          setError(true);
          setAssetsOut([]);
          setAssetsIn([]);
          setWillRevert(false);
          setGasUsed(undefined);
        });
    };
    run(0);

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
    };
  }, [enabled, account, chainId, apiKey, callsKey]);

  return { assetsOut, assetsIn, error, simulated, willRevert, gasUsed };
}
