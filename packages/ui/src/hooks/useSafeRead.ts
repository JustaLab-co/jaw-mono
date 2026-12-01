import { useEffect, useState } from 'react';
import { getAddress, parseAbi, type Address } from 'viem';
import { SAFE_SINGLETONS } from '@jaw.id/core/internal';
import { getJawPublicClient } from '../utils/publicClient';

const SAFE_READ_ABI = parseAbi([
  'function VERSION() view returns (string)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function nonce() view returns (uint256)',
  // Answered by the Safe proxy itself: the implementation it runs.
  'function masterCopy() view returns (address)',
]);

export type SafeRead =
  | { status: 'loading' }
  | {
      status: 'read';
      version: string;
      owners: Address[];
      threshold: bigint;
      nonce: bigint;
      /** The implementation the proxy runs. */
      implementation: Address;
      /**
       * Whether that implementation is Safe 1.5.0's, the only version supported. Anything can answer the
       * other reads, so only this says the address really is a Safe.
       */
      known: boolean;
    }
  /** The address did not answer as a Safe: no contract there, or not a Safe. */
  | { status: 'unreadable' };

/** Whether a read says the address is a Safe running Safe 1.5.0. */
export const isKnownSafe = (read: SafeRead): boolean => read.status === 'read' && read.known;

/**
 * A Safe's version, owners, threshold, next nonce and implementation, read from the chain in
 * one batched request. These come from the Safe itself, never from the request or a web
 * service, since they decide what the screen says about the transaction an owner is approving.
 * Reads nothing while `safe` is undefined, so a caller can mount it for every request and pass
 * an address only when the calldata is a Safe call.
 */
export function useSafeRead(safe: Address | undefined, chainId: number, apiKey?: string): SafeRead {
  const [read, setRead] = useState<SafeRead>({ status: 'loading' });

  useEffect(() => {
    setRead({ status: 'loading' });
    if (!safe) return;
    let cancelled = false;
    const client = getJawPublicClient(chainId, apiKey);
    const call = <F extends 'VERSION' | 'getOwners' | 'getThreshold' | 'nonce' | 'masterCopy'>(functionName: F) =>
      client.readContract({ address: safe, abi: SAFE_READ_ABI, functionName });
    Promise.all([call('VERSION'), call('getOwners'), call('getThreshold'), call('nonce'), call('masterCopy')])
      .then(([version, owners, threshold, nonce, implementation]) => {
        if (cancelled) return;
        setRead({
          status: 'read',
          version,
          owners: [...owners],
          threshold,
          nonce,
          implementation: getAddress(implementation),
          known: Object.prototype.hasOwnProperty.call(SAFE_SINGLETONS, implementation.toLowerCase()),
        });
      })
      .catch(() => {
        if (!cancelled) setRead({ status: 'unreadable' });
      });
    return () => {
      cancelled = true;
    };
  }, [safe, chainId, apiKey]);

  return read;
}
