import { useMemo } from 'react';
import { feeRefillPermissions, type FeeRefillCapability, type PermissionsDetail } from '@jaw.id/core';
import { useRefuseOnce } from './useRefuseOnce';

export interface GrantFeeRefill {
  /** The spend limit of the network fees permission, as the grant will sign it. */
  spend?: NonNullable<PermissionsDetail['spends']>[number];
  /** Why the request was refused. The host shows nothing then. */
  refusal?: string;
}

/**
 * The network fees permission a grant request asks for, built once for both grant screens by the
 * function the grant itself uses. A request core refuses is refused as soon as the screen opens,
 * through `onRefuse`: an SDK from before the option does not check it first.
 */
export function useGrantFeeRefill(
  spender: string | undefined,
  permissions: PermissionsDetail | undefined,
  feeRefill: FeeRefillCapability | undefined,
  onRefuse: (reason: string) => void
): GrantFeeRefill {
  const result = useMemo((): GrantFeeRefill => {
    if (feeRefill == null || !spender || !permissions) return {};
    try {
      return { spend: feeRefillPermissions(spender as `0x${string}`, permissions, feeRefill).spends?.[0] };
    } catch (error) {
      return { refusal: error instanceof Error ? error.message : String(error) };
    }
  }, [spender, permissions, feeRefill]);

  useRefuseOnce(result.refusal, onRefuse);

  return result;
}
