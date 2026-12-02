import { useEffect, useState } from 'react';
import { parseAbi, type Address } from 'viem';
import { readSafeProxy } from '@jaw.id/core/internal';
import { getJawPublicClient } from '../utils/publicClient';

const SAFE_READ_ABI = parseAbi([
  'function VERSION() view returns (string)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function nonce() view returns (uint256)',
]);

export type SafeRead =
  | { status: 'loading' }
  /** A Safe 1.5.0: its code is a Safe proxy's and its slot 0 a Safe 1.5.0 implementation. */
  | {
      status: 'read';
      version: string;
      owners: Address[];
      threshold: bigint;
      nonce: bigint;
      /** The Safe 1.5.0 implementation in its storage slot 0. */
      implementation: Address;
    }
  /**
   * Its code and slot 0 were read and say it is not a Safe 1.5.0: not a Safe proxy at all
   * (`implementation` null), or a Safe proxy running another implementation. `answersLikeSafe`
   * says whether it answered the Safe calls anyway.
   */
  | { status: 'notSafe'; implementation: Address | null; answersLikeSafe: boolean }
  /**
   * Its code, its slot 0, or a Safe's calls couldn't be read, as when the network fails. Nothing
   * is known either way, so nothing is claimed about it.
   */
  | { status: 'unavailable' };

/** Whether a read says the address is a Safe running Safe 1.5.0. */
export const isKnownSafe = (read: SafeRead): read is Extract<SafeRead, { status: 'read' }> => read.status === 'read';

/**
 * Whether an address is a Safe 1.5.0, and its version, owners, threshold and next nonce, read
 * from the chain. Its code (`eth_getCode`) and storage slot 0 (`eth_getStorageAt`) decide whether
 * it is a Safe, since a contract can answer any call as a Safe would but can't change what those
 * two return; the four calls go in one batched request beside them, at the same time. They are
 * settled apart, so one failed request doesn't make a real Safe look like a suspect contract:
 * - code and slot 0 read, not a Safe 1.5.0: `notSafe`, whatever the calls did;
 * - a Safe 1.5.0 whose calls were read: `read`;
 * - anything not read: `unavailable`.
 * These come from the chain, never from the request or a web service. Reads nothing while `safe`
 * is undefined, so a caller can mount it for every request and pass an address only when the
 * calldata is a Safe call.
 */
export function useSafeRead(safe: Address | undefined, chainId: number, apiKey?: string): SafeRead {
  const [read, setRead] = useState<SafeRead>({ status: 'loading' });

  useEffect(() => {
    setRead({ status: 'loading' });
    if (!safe) return;
    let cancelled = false;
    const client = getJawPublicClient(chainId, apiKey);
    const call = <F extends 'VERSION' | 'getOwners' | 'getThreshold' | 'nonce'>(functionName: F) =>
      client.readContract({ address: safe, abi: SAFE_READ_ABI, functionName });
    Promise.allSettled([
      Promise.all([call('VERSION'), call('getOwners'), call('getThreshold'), call('nonce')]),
      client.getCode({ address: safe }),
      client.getStorageAt({ address: safe, slot: '0x0' }),
    ]).then(([calls, code, slot0]) => {
      if (cancelled) return;
      if (code.status === 'rejected' || slot0.status === 'rejected') {
        setRead({ status: 'unavailable' });
        return;
      }
      const { implementation, known } = readSafeProxy(code.value, slot0.value);
      if (!known) {
        setRead({ status: 'notSafe', implementation, answersLikeSafe: calls.status === 'fulfilled' });
        return;
      }
      if (calls.status === 'rejected' || !implementation) {
        setRead({ status: 'unavailable' });
        return;
      }
      const [version, owners, threshold, nonce] = calls.value;
      setRead({ status: 'read', version, owners: [...owners], threshold, nonce, implementation });
    });
    return () => {
      cancelled = true;
    };
  }, [safe, chainId, apiKey]);

  return read;
}
