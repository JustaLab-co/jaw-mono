'use client';

import { AddFundsDialog } from '@jaw.id/ui';
import { useEffect, useMemo, useRef } from 'react';
import { isAddress } from 'viem';
import {
  type Chain,
  type NormalizedAddFundsParams,
  JAW_RPC_URL,
  MAINNET_CHAINS,
  SUPPORTED_CHAINS,
  ensureIntNumber,
  normalizeAddFundsParams,
  resolveDestination,
  standardErrorCodes,
  type Address,
} from '@jaw.id/core';
import { useAuth } from '../../hooks';
import { apiKeyFromChain } from '../../lib/api-key';
import { popupOnramp } from '../../lib/onramp';

export interface AddFundsModalProps {
  /** The dapp's raw params, validated here before anything renders. */
  params?: unknown;
  chain?: Chain;
  apiKey?: string;
  origin?: string;
  /** The app's onramp preference, unchecked. */
  onrampPreference?: unknown;
  appName?: string;
  appLogoUrl?: string;
  /** The user is done. Deposits land off-app, so this resolves the request with null. */
  onDone?: () => void;
  /** The screen cannot be shown at all, so the dapp gets an error instead of nothing. */
  onError?: (error: Error, errorCode?: number) => void;
}

/**
 * The CrossPlatform host for `wallet_addFunds`.
 *
 * Needs the connected smart-account address to show, but no signature.
 *
 * `useAuth`, not `useSessionAccount`: that one reads the same address and then
 * restores the smart account over RPC, which this screen never uses.
 */
export const AddFundsModal = ({
  params,
  chain,
  apiKey,
  origin,
  onrampPreference,
  appName,
  appLogoUrl,
  onDone,
  onError,
}: AddFundsModalProps) => {
  // `isLoading` matters: this is a react-query hook with `staleTime: 0`, so the
  // first render has no data and `walletAddress` is null before the session has
  // even been read.
  const { walletAddress, isLoading } = useAuth({ origin });

  // Validated in the popup as well as in the SDK. The popup is reachable by
  // anything that can post to it, so it cannot assume the params already passed
  // the caller's own validation.
  const addFunds: NormalizedAddFundsParams = useMemo(() => {
    try {
      return normalizeAddFundsParams(Array.isArray(params) ? params : [params]);
    } catch {
      // A malformed hint is not worth refusing the screen over — the address is
      // still correct and still the thing the user came for.
      return {};
    }
  }, [params]);

  const prodApiKey = useMemo(() => apiKeyFromChain(apiKey, chain?.rpcUrl), [apiKey, chain?.rpcUrl]);

  const onramp = useMemo(
    () => popupOnramp({ origin, preference: onrampPreference, apiKey: prodApiKey }),
    [origin, onrampPreference, prodApiKey]
  );

  const mainnetRpcUrl = prodApiKey ? `${JAW_RPC_URL}?chainId=1&api-key=${prodApiKey}` : `${JAW_RPC_URL}?chainId=1`;

  // Checked against the chains we actually carry, not just parsed, and checked
  // once on the resolved value rather than per input. `normalizeAddFundsParams`
  // only proves the hint is a hex number, and `chain` arrives from the decrypted
  // request too (`toRequestChain` in page.tsx reshapes it and nothing else), so
  // both inputs are equally unverified: the SDK's support check runs before the
  // popup opens, which is exactly the check a caller posting straight to this
  // window skips. An unsupported id reached `chainName` (rendering "Chain 1234")
  // and the EIP-681 payload, so the QR named a network nothing here supports.
  //
  // Falling back beats refusing: the address is the same on every chain, so the
  // screen is still correct. MAINNET_CHAINS[0], not SUPPORTED_CHAINS[0], is the
  // last resort: the two are the same chain only because SUPPORTED_CHAINS
  // happens to list mainnets first, so reordering it would silently make this
  // fall back to a testnet. The stack shows mainnets, so the code this backstops
  // should name one too.
  //
  // `chains` is filtered rather than fallen back on, because the two failures
  // differ: an unsupported QR chain leaves the screen with nothing to encode, so
  // it needs a default, while an unsupported entry in the stack is one icon to
  // leave out of a list that still has the rest. An entirely unsupported list
  // collapses to undefined, which reads as "the dapp named none" and restores
  // the full stack — the honest answer once nothing it asked for can be drawn.
  // Only the dapp's own chainId, never the session's. The distinction is the
  // whole point below: a chain the dapp named narrows the row, a chain the
  // wallet defaulted to does not.
  const requestedChainId = addFunds.chainId ? ensureIntNumber(addFunds.chainId) : undefined;

  const chains = useMemo(() => {
    const requested = addFunds.chains?.map(ensureIntNumber).filter((id) => SUPPORTED_CHAINS.some((c) => c.id === id));
    if (requested && requested.length > 0) return requested;

    // A lone `chainId` is a one-entry list: a dapp naming Base is saying where
    // it takes deposits, and offering the other sixteen invites one it will not
    // credit. Mirrors AppSpecificSigner so both hosts narrow alike.
    if (requestedChainId !== undefined && SUPPORTED_CHAINS.some((c) => c.id === requestedChainId)) {
      return [requestedChainId];
    }
    return undefined;
  }, [addFunds.chains, requestedChainId]);

  // `chains[0]` before the connected chain, matching AppSpecificSigner: a dapp
  // that sent only `chains` still needs one chain for the QR, and the session's
  // chain may be one it just said it does not accept.
  const candidate = requestedChainId ?? chains?.[0] ?? chain?.id;
  // `chains[0]` before the generic backstop, so the QR and the row cannot
  // disagree. The SDK refuses a `chainId` outside `chains` outright, but this
  // host can still manufacture that pair on its own: `{ chainId: 1337, chains:
  // [1337, 8453] }` is coherent on arrival, then the filter above drops 1337
  // from the list while this line drops it from the QR — leaving a code pinned
  // to Ethereum above a row reading "Accepted on Base". Falling back inside the
  // list keeps the two halves of the screen telling one story. `chains` is
  // already filtered to supported ids, so its first entry is always drawable.
  const chainId =
    candidate !== undefined && SUPPORTED_CHAINS.some((c) => c.id === candidate)
      ? candidate
      : (chains?.[0] ?? MAINNET_CHAINS[0]!.id);

  // Whether `chainId` is only a default, which the screen must not show as a
  // choice. The same rule as AppSpecificSigner, so both hosts show the same
  // screen: a chain, a list of one, or a token (which a purchase is locked to on
  // this chain) is a choice.
  const anyChain = chainId !== requestedChainId && addFunds.token === undefined && chains?.length !== 1;

  // The session hands back a plain string, so the shape is checked before it
  // becomes a destination: an unchecked cast would let a truncated or malformed
  // value through and render a QR code pointing at nothing. `strict: false`
  // accepts a non-checksummed address, which is a legitimate way to hold one.
  const sessionAccount = walletAddress && isAddress(walletAddress, { strict: false }) ? walletAddress : null;

  // Rendering nothing would answer nobody: the flow lock stays held and the dapp
  // waits on a blank popup until the window is closed. The page's own backstop
  // for this shape is gated on CONNECT, so it does not cover us. In an effect,
  // not in the render that discovers it, because onReject posts to the SDK and
  // clears state — the same reason page.tsx does it that way.
  //
  // Two guards, both load-bearing:
  //
  // `isLoading` — without it this fires on the very first render, when the auth
  // query has no data yet, and answers -32603 for every request instead of the
  // malformed-address case it is for. It only looked safe because the page holds
  // the same query key, so the cache is usually warm by the time we mount; a
  // different `origin` string would be a fresh query and a null first render.
  //
  // `reportedRef` — `onError` is an inline arrow in RequestModals, so it has a
  // new identity on every render. Without the latch each re-render with no
  // address posts another rejection for one request.
  const reportedRef = useRef(false);
  useEffect(() => {
    if (isLoading || sessionAccount || reportedRef.current) return;
    reportedRef.current = true;
    console.error('❌ Add funds screen reached with no usable wallet address');
    onError?.(new Error('Internal error: wallet address not available'), standardErrorCodes.rpc.internal);
  }, [isLoading, sessionAccount, onError]);

  if (!sessionAccount) return null;

  return (
    <AddFundsDialog
      open
      // Still through `resolveDestination`, even with one account in hand: it is
      // the single named place a destination is decided, so a later routing
      // address is swapped in there rather than in each host.
      address={resolveDestination([sessionAccount as Address])}
      chainId={chainId}
      anyChain={anyChain}
      chains={chains}
      token={addFunds.token}
      onramp={onramp}
      mainnetRpcUrl={mainnetRpcUrl}
      apiKey={prodApiKey}
      origin={origin}
      appName={appName}
      appLogoUrl={appLogoUrl}
      onDone={() => onDone?.()}
      onOpenChange={(next) => {
        if (!next) onDone?.();
      }}
    />
  );
};
