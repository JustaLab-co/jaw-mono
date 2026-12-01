'use client';

import { useEffect, useState } from 'react';
import { decodeFunctionResult, parseAbi, type Address, type Hex } from 'viem';
import type { SafeCreation, SafeCreationWarning } from '@jaw.id/core/internal';
import { Eyebrow, PartyRow, WarningNotice } from '../primitives';
import { CopyButton } from '../CopyButton';
import { useAddressIdentities } from '../../hooks/useAddressIdentities';
import { getJawPublicClient } from '../../utils/publicClient';
import { createTokenResolver } from '../../utils/clearSigning';
import { ENS_ONLY } from '../../utils/addressIdentity';
import { formatAddress, identityKey } from '../../utils';
import { sanitizeDisplayName } from '../../utils/sanitize';
import { safeCreationWarningTexts, type RefundTokenUnit } from '../../utils/safeTxText';

const CREATE_RESULT_ABI = parseAbi(['function createProxyWithNonce(address, bytes, uint256) returns (address proxy)']);

type NewSafeAddress = { status: 'loading' } | { status: 'known'; address: Address } | { status: 'unknown' };

/**
 * The address the Safe will have, from asking the factory what this exact call would create
 * (an `eth_call`, which creates nothing). A call that would revert, for example because a Safe
 * with these settings and salt exists already, leaves it unknown.
 */
function useNewSafeAddress(factory: Address, data: Hex, chainId: number, apiKey?: string): NewSafeAddress {
  const [newSafe, setNewSafe] = useState<NewSafeAddress>({ status: 'loading' });
  useEffect(() => {
    let cancelled = false;
    setNewSafe({ status: 'loading' });
    getJawPublicClient(chainId, apiKey)
      .call({ to: factory, data })
      .then(({ data: result }) => {
        if (cancelled) return;
        const address = result
          ? decodeFunctionResult({ abi: CREATE_RESULT_ABI, functionName: 'createProxyWithNonce', data: result })
          : null;
        setNewSafe(address ? { status: 'known', address } : { status: 'unknown' });
      })
      .catch(() => !cancelled && setNewSafe({ status: 'unknown' }));
    return () => {
      cancelled = true;
    };
  }, [factory, data, chainId, apiKey]);
  return newSafe;
}

/** The creation payment token's symbol and decimals, read from the token. */
function usePaymentUnit(
  token: Address | 'native' | undefined,
  chainId: number,
  apiKey: string | undefined,
  nativeSymbol: string
): RefundTokenUnit {
  const [unit, setUnit] = useState<RefundTokenUnit>({});
  useEffect(() => {
    if (!token) return;
    if (token === 'native') {
      setUnit({ symbol: nativeSymbol, decimals: 18 });
      return;
    }
    let cancelled = false;
    setUnit({});
    createTokenResolver(
      chainId,
      apiKey
    )(token)
      .then(
        (info) =>
          !cancelled && setUnit(info ? { symbol: sanitizeDisplayName(info.symbol, 16), decimals: info.decimals } : {})
      )
      .catch(() => !cancelled && setUnit({}));
    return () => {
      cancelled = true;
    };
  }, [token, chainId, apiKey, nativeSymbol]);
  return unit;
}

/**
 * Creating a Safe, shown as what it creates: the address it will have, every owner, the
 * threshold, and warnings for anything beyond a plain setup.
 * Built from the calldata being sent; display only.
 */
export function SafeCreationView({
  creation,
  warnings,
  data,
  chainId,
  account,
  apiKey,
  mainnetRpcUrl,
  nativeSymbol,
}: {
  creation: SafeCreation;
  warnings: SafeCreationWarning[];
  /** The creation calldata, asked of the factory to learn the new Safe's address. */
  data: Hex;
  chainId: number;
  /** The wallet sending it, marked "(you)" among the owners. */
  account?: string;
  apiKey?: string;
  mainnetRpcUrl: string;
  nativeSymbol: string;
}) {
  const newSafe = useNewSafeAddress(creation.factory, data, chainId, apiKey);
  const owners = creation.setup?.owners ?? [];
  const identities = useAddressIdentities(
    owners.map((address) => ({ address, chainId })),
    { mainnetRpcUrl, include: ENS_ONLY }
  );
  const paymentUnit = usePaymentUnit(creation.setup?.payment?.token, chainId, apiKey, nativeSymbol);
  const warningTexts = safeCreationWarningTexts(warnings, { paymentUnit });
  const you = account?.toLowerCase();

  const threshold = creation.setup?.threshold;

  return (
    <div className="flex flex-col gap-3">
      <div className="border-border rounded-box flex flex-col gap-3 border p-3">
        <div>
          <div className="flex items-center justify-between gap-2">
            <Eyebrow>Creates a Safe</Eyebrow>
            {newSafe.status === 'known' && (
              <span className="flex flex-none items-center gap-1.5" title={newSafe.address}>
                <span className="text-foreground text-body-sm font-mono">{formatAddress(newSafe.address)}</span>
                <CopyButton value={newSafe.address} size={12} resetAfterMs={1500} label="Copy Safe address" />
              </span>
            )}
          </div>
          {newSafe.status !== 'known' && (
            <p className="text-muted-foreground text-body-sm mt-1">
              {newSafe.status === 'loading'
                ? 'Working out the address…'
                : "Couldn't work out the address. A Safe with these settings may exist already, in which case this fails."}
            </p>
          )}
        </div>
        {owners.map((owner, index) => {
          const identity = identities[identityKey(owner, chainId)];
          const name = identity?.ensName ?? formatAddress(owner);
          return (
            <PartyRow
              key={owner}
              label={`Owner ${index + 1}`}
              value={owner.toLowerCase() === you ? `${name} (you)` : name}
              address={owner}
              avatarUrl={identity?.ensAvatar ?? undefined}
            />
          );
        })}
        {threshold !== undefined && (
          <div>
            <Eyebrow>Threshold</Eyebrow>
            <p className="text-foreground text-value mt-1">
              {`${threshold} of ${owners.length} ${owners.length === 1 ? 'owner' : 'owners'}`}
            </p>
          </div>
        )}
      </div>

      <WarningNotice messages={warningTexts} />
    </div>
  );
}
