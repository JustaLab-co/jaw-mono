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
  | {
      status: 'read';
      version: string;
      owners: Address[];
      threshold: bigint;
      nonce: bigint;
      /**
       * The implementation it runs, from its storage slot 0. Null when its code is not a Safe
       * 1.5.0 proxy's: then nothing it answers is a Safe's.
       */
      implementation: Address | null;
      /**
       * A Safe 1.5.0 proxy running a Safe 1.5.0 implementation, the only version supported.
       * Decided from its code and storage, which its own code cannot answer, so only this
       * says the address really is a Safe.
       */
      known: boolean;
    }
  /** The address did not answer as a Safe: no contract there, or not a Safe. */
  | { status: 'unreadable' };

/** Whether a read says the address is a Safe running Safe 1.5.0. */
export const isKnownSafe = (read: SafeRead): boolean => read.status === 'read' && read.known;

/**
 * A Safe's version, owners, threshold and next nonce, and whether it is a Safe 1.5.0 at all,
 * read from the chain. The four calls go in one batched request; the code (`eth_getCode`) and
 * storage slot 0 (`eth_getStorageAt`) are read beside it, at the same time, since a contract can
 * answer any call as a Safe would but cannot change what those two return. These come from the
 * chain, never from the request or a web service, since they decide what the screen says about
 * the transaction an owner is approving. Reads nothing while `safe` is undefined, so a caller
 * can mount it for every request and pass an address only when the calldata is a Safe call.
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
    Promise.all([
      call('VERSION'),
      call('getOwners'),
      call('getThreshold'),
      call('nonce'),
      client.getCode({ address: safe }),
      client.getStorageAt({ address: safe, slot: '0x0' }),
    ])
      .then(([version, owners, threshold, nonce, code, slot0]) => {
        if (cancelled) return;
        const { implementation, known } = readSafeProxy(code, slot0);
        setRead({ status: 'read', version, owners: [...owners], threshold, nonce, implementation, known });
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
