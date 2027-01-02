import { useEffect, useMemo, useState } from 'react';
import type { Address } from 'viem';
import {
  feeRefillPermissions,
  fetchTokenQuotes,
  jawPaymasterUrl,
  type FeeRefillCapability,
  type PermissionsDetail,
} from '@jaw.id/core';
import { useRefuseOnce } from './useRefuseOnce';

export interface GrantFeeRefill {
  /** The spend limit of the network fees permission, as the grant will sign it. */
  spend?: NonNullable<PermissionsDetail['spends']>[number];
  /** Why the request was refused. The host shows nothing then. */
  refusal?: string;
  /** True until the paymaster has answered for the token, so the screen cannot be confirmed before. */
  loading: boolean;
}

/**
 * Asks the JAW paymaster, which pays these fees, whether it takes `token`. A paymaster that cannot
 * be asked refuses nothing here: the grant asks again before it signs.
 */
function usePaymasterRefusal(token: string | undefined, chainId: number | undefined, apiKey: string | undefined) {
  const [answer, setAnswer] = useState<{ url: string; token: string; refusal?: string }>();
  const url = chainId === undefined ? undefined : jawPaymasterUrl(chainId, apiKey);

  useEffect(() => {
    if (!token || !url || chainId === undefined) return;
    let cancelled = false;
    fetchTokenQuotes(url, chainId, [token as Address])
      .then((quotes) => {
        const taken = quotes.some((quote) => quote.tokenAddress?.toLowerCase() === token.toLowerCase());
        return taken
          ? undefined
          : `capabilities.feeRefill pays the fees in the first ERC-20 of permissions.spends, and the paymaster does not take ${token}`;
      })
      .catch((error) => {
        console.warn('[useGrantFeeRefill] Could not check that the paymaster takes the token:', error);
        return undefined;
      })
      .then((refusal) => {
        if (!cancelled) setAnswer({ url, token, refusal });
      });
    return () => {
      cancelled = true;
    };
  }, [token, url, chainId]);

  if (!token || !url) return { loading: false };
  // An answer for an earlier token or network says nothing about this one.
  if (answer?.token !== token || answer.url !== url) return { loading: true };
  return { loading: false, refusal: answer.refusal };
}

/**
 * The network fees permission a grant request asks for, built once for both grant screens by the
 * function the grant itself uses. A request core refuses is refused as soon as the screen opens,
 * through `onRefuse`: an SDK from before the option does not check it first. A token the paymaster
 * does not take is refused the same way, once the paymaster answers.
 */
export function useGrantFeeRefill(
  spender: string | undefined,
  permissions: PermissionsDetail | undefined,
  feeRefill: FeeRefillCapability | undefined,
  onRefuse: (reason: string) => void,
  chainId: number | undefined,
  apiKey: string | undefined
): GrantFeeRefill {
  const result = useMemo((): Omit<GrantFeeRefill, 'loading'> => {
    if (feeRefill == null || !spender || !permissions) return {};
    try {
      return { spend: feeRefillPermissions(spender as `0x${string}`, permissions, feeRefill).spends?.[0] };
    } catch (error) {
      return { refusal: error instanceof Error ? error.message : String(error) };
    }
  }, [spender, permissions, feeRefill]);

  const paymaster = usePaymasterRefusal(result.spend?.token, chainId, apiKey);
  const refusal = result.refusal ?? paymaster.refusal;

  useRefuseOnce(refusal, onRefuse);

  return { spend: result.spend, refusal, loading: paymaster.loading };
}
