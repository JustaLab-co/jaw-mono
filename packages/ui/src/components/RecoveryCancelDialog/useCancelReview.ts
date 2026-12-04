'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  getRecoveryConfig,
  readRecoveryRequest,
  readRecoveryRequestNetworks,
  recoveryCancelNetworks,
  recoveryCancelOwnershipChainIds,
  type Ceremony,
  type RecoveryCancelNetwork,
  type RecoveryRequestOnChain,
} from '@jaw.id/core';
import { parseAbi, type Address, type Hex } from 'viem';
import { getJawPublicClient } from '../../utils/publicClient';

const IS_OWNER_BYTES_ABI = parseAbi(['function isOwnerBytes(bytes account) view returns (bool)']);

/**
 * Where a cancel signed now would go, read before the owner signs:
 * - `checking`: the reads are on their way.
 * - `failed`: the account's recovery config could not be read, so nothing can be decided.
 * - `ready`: every network of the request, `cancel-requested` or `skipped` with why, the request
 *   as the manager holds it on each, and in `unlisted` the networks of the account's recovery
 *   config the request does not list whose manager holds it anyway: a relayed cancel can't name
 *   them, so only a transaction from the account cancels it there.
 */
export type CancelReview =
  | { state: 'checking' }
  | { state: 'failed' }
  | {
      state: 'ready';
      networks: RecoveryCancelNetwork[];
      onChain: RecoveryRequestOnChain[];
      unlisted: RecoveryRequestOnChain[];
    };

/** Whether `ownerKey` owns `account` on a network; null when the read failed. */
async function ownsOn(account: Address, ownerKey: Hex, chainId: number, apiKey?: string): Promise<boolean | null> {
  try {
    return await getJawPublicClient(chainId, apiKey).readContract({
      address: account,
      abi: IS_OWNER_BYTES_ABI,
      functionName: 'isOwnerBytes',
      args: [ownerKey],
    });
  } catch {
    return null;
  }
}

/**
 * The cancel review: the reads `Account.cancelRecovery` makes before it signs (the request on each
 * network's chain, the account's recovery config, and the signing key's ownership where the rest
 * allows a cancel), folded by core's own `recoveryCancelNetworks`, the function the cancel itself
 * uses, so the review and the cancel cannot disagree. The request is also read on the account's
 * other networks, where it may be held without being listed. Read again whenever a network's
 * status changes, and on `retry`.
 *
 * @param ownerKey - The key that signs the cancel, as the account's owners hold it; undefined when this device doesn't know it, and then no network counts as owned
 */
export function useCancelReview(
  ceremony: Ceremony | null,
  ownerKey: Hex | undefined,
  apiKey?: string
): CancelReview & { retry: () => void } {
  const [review, setReview] = useState<CancelReview>({ state: 'checking' });
  const [round, setRound] = useState(0);

  // Read again only when what decides a network changes, not on every poll of the request.
  const statuses = ceremony?.chains.map((chain) => `${chain.chainId}:${chain.status}:${chain.executeAt}`).join(',');
  const requestId = ceremony?.requestId;

  useEffect(() => {
    if (!ceremony) {
      setReview({ state: 'checking' });
      return;
    }
    let cancelled = false;
    setReview((previous) => (previous.state === 'ready' ? previous : { state: 'checking' }));
    (async () => {
      try {
        const [onChain, { chains: configs }] = await Promise.all([
          readRecoveryRequestNetworks(ceremony, apiKey),
          getRecoveryConfig(ceremony.account, apiKey),
        ]);
        const readable = recoveryCancelOwnershipChainIds(ceremony, onChain, configs);
        // The account's other networks where recovery is on: a manager there may hold the request
        // although the request does not list it.
        const others = configs
          .filter((config) => config.status === 'OK' && !ceremony.chains.some((c) => c.chainId === config.chainId))
          .map((config) => config.chainId);
        const [owned, elsewhere] = await Promise.all([
          Promise.all(
            readable.map((chainId) => (ownerKey ? ownsOn(ceremony.account, ownerKey, chainId, apiKey) : null))
          ),
          Promise.all(others.map((chainId) => readRecoveryRequest(ceremony.requestId, chainId, apiKey))),
        ]);
        if (cancelled) return;
        setReview({
          state: 'ready',
          networks: recoveryCancelNetworks(
            ceremony,
            onChain,
            configs,
            new Map(readable.map((chainId, i) => [chainId, owned[i]]))
          ),
          onChain,
          unlisted: elsewhere.filter((entry) => entry.pending === true),
        });
      } catch {
        if (!cancelled) setReview({ state: 'failed' });
      }
    })();
    return () => {
      cancelled = true;
    };
    // `ceremony` is read through `statuses` and `requestId`: a new poll of the same request with
    // the same statuses decides nothing new.
  }, [requestId, statuses, ownerKey, apiKey, round]);

  const retry = useCallback(() => {
    setReview({ state: 'checking' });
    setRound((value) => value + 1);
  }, []);
  return { ...review, retry };
}
