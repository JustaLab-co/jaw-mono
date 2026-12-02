import { useEffect, useState } from 'react';
import type { Address } from 'viem';
import { getJawPublicClient } from '../utils/publicClient';

/**
 * Whether an address has code on a network: `'none'` for a plain account, `'code'` for a contract
 * (an EIP-7702 delegation counts, since it runs code too), `'unavailable'` when the read failed,
 * and `'loading'` until it answers. With no address it stays `'loading'` and reads nothing.
 */
export type HasCode = 'loading' | 'none' | 'code' | 'unavailable';

export function useHasCode(address: Address | undefined, chainId: number, apiKey?: string): HasCode {
  const [hasCode, setHasCode] = useState<HasCode>('loading');

  useEffect(() => {
    setHasCode('loading');
    if (!address) return;
    let cancelled = false;
    getJawPublicClient(chainId, apiKey)
      .getCode({ address })
      .then(
        (code) => {
          if (!cancelled) setHasCode(code && code !== '0x' ? 'code' : 'none');
        },
        () => {
          if (!cancelled) setHasCode('unavailable');
        }
      );
    return () => {
      cancelled = true;
    };
  }, [address, chainId, apiKey]);

  return hasCode;
}
