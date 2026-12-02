import { useEffect, useState } from 'react';
import type { Address, Hex } from 'viem';
import { checkSafeCallGas } from '../utils/safeGas';

export type SafeCallGasCheck = 'idle' | 'checking' | 'fits' | 'outOfGas' | 'unknown';

/**
 * Whether a Safe's single call runs within `gas`, the limit that holds it to `safeTxGas`
 * (`safeCallGasLimit`). `'idle'` when not enabled, `'checking'` until the simulation answers.
 */
export function useSafeCallGasCheck({
  enabled,
  safe,
  call,
  gas,
  chainId,
  apiKey,
}: {
  enabled: boolean;
  safe: Address;
  call: { to: Address; data: Hex; value: bigint } | undefined;
  gas: bigint | null;
  chainId: number;
  apiKey?: string;
}): SafeCallGasCheck {
  const [check, setCheck] = useState<SafeCallGasCheck>('idle');
  const to = call?.to;
  const data = call?.data;
  const value = call?.value;

  useEffect(() => {
    if (!enabled || to === undefined || data === undefined || value === undefined || gas === null) {
      setCheck('idle');
      return;
    }
    setCheck('checking');
    let cancelled = false;
    checkSafeCallGas({ safe, call: { to, data, value }, gas, chainId, apiKey }).then((result) => {
      if (!cancelled) setCheck(result);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, safe, to, data, value, gas, chainId, apiKey]);

  return check;
}
