import { useCallback, useEffect, useRef, useState } from 'react';
import { MAINNET_CHAINS } from '@jaw.id/core';

export type OnrampOrderStatus = 'LINK_ISSUED' | 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'EXPIRED';

/** What the screen offers to buy, and into which account. */
export interface OnrampOffer {
  address: string;
  /** The chain that was named, or absent. With `token`, the only chain that coin is bought on. */
  chainId?: number;
  /** The chains the user may buy on. A `token` narrows them to `chainId`. */
  chainIds: number[];
  /** Locks the purchase to this coin on `chainId`, so it is sent only when the user chose one. */
  token?: string;
}

export interface OnrampOrder {
  orderId: string;
  openUrl: string;
  expiresAt: string;
}

/** The seller behind the button, handed in by the host. Without one the add funds screen has no button. */
export interface OnrampClient {
  /** Whether this user can buy anything of the offer where they are. */
  isAvailable(offer: OnrampOffer): Promise<boolean>;
  createOrder(offer: OnrampOffer): Promise<OnrampOrder>;
  orderStatus(orderId: string, address: string): Promise<OnrampOrderStatus>;
}

export type BuyPhase = 'hidden' | 'idle' | 'opening' | 'waiting' | 'processing' | 'completed' | 'declined' | 'failed';

const POLL_MS = 4_000;
/** Identity checks can hold a payment for a while. Past this it is read only when the screen is shown again. */
const POLL_LIMIT_MS = 3 * 60 * 60_000;

const PHASE_OF: Record<OnrampOrderStatus, BuyPhase> = {
  LINK_ISSUED: 'waiting',
  PENDING: 'waiting',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  FAILED: 'declined',
  EXPIRED: 'idle',
};

const MAINNET_IDS = MAINNET_CHAINS.map((c) => c.id);

export interface UseBuyCryptoOptions {
  client?: OnrampClient;
  address: string;
  /** The chain the wallet is on, which may be only a default. */
  chainId: number;
  /** Set when nobody named a chain or a token, so `chainId` is not sent as if somebody had. */
  anyChain?: boolean;
  /** The chains the screen takes deposits on; every mainnet when absent. */
  chains?: number[];
  token?: string;
}

/**
 * The purchase behind the add funds screen's "Buy crypto" button. The payment happens in another
 * tab while this screen stays open and reads how it went.
 */
export function useBuyCrypto({ client, address, chainId, anyChain, chains, token }: UseBuyCryptoOptions) {
  const [phase, setPhase] = useState<BuyPhase>('hidden');
  const [order, setOrder] = useState<OnrampOrder | null>(null);
  /** Set when the browser refused the tab, so the user can open it with a tap of their own. */
  const [blockedUrl, setBlockedUrl] = useState<string | null>(null);
  const openingRef = useRef(false);
  /** A payment was started on the order and is not settled. An identity check can hold it past the link's life. */
  const unsettledRef = useRef(false);
  const mountedRef = useRef(true);

  // A list the host rebuilds on every render must not ask again.
  const chainKey = (chains ?? MAINNET_IDS).filter((id) => MAINNET_IDS.includes(id)).join(',');
  // Real money on a testnet screen would land where the app is not looking. With several chains named
  // and none chosen, `chainId` is only the first of them, so the list decides.
  const offered = !!client && chainKey !== '' && ((!!anyChain && !!chains) || MAINNET_IDS.includes(chainId));

  const offer = useCallback(
    (): OnrampOffer => ({
      address,
      ...(!anyChain && { chainId }),
      chainIds: chainKey.split(',').map(Number),
      ...(token !== undefined && { token }),
    }),
    [address, chainId, anyChain, chainKey, token]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setPhase('hidden');
    setOrder(null);
    unsettledRef.current = false;
    setBlockedUrl(null);
    if (!offered || !client) return;
    let active = true;
    client.isAvailable(offer()).then(
      (available) => active && available && setPhase('idle'),
      (err) => console.warn('[JAW] buying could not be checked, so it is not offered:', err)
    );
    return () => {
      active = false;
    };
  }, [client, offered, offer]);

  const buy = useCallback(async () => {
    if (!client || openingRef.current) return;
    openingRef.current = true;
    setBlockedUrl(null);
    // Opened before anything is awaited: Safari blocks a tab that is not opened by the tap itself.
    // Not `noopener`, which hands back no tab to send on, so the link back is cut by hand.
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    try {
      // An order that was not paid stays open, so a second try does not use up another one.
      // One with a payment still to settle is kept past its link's life, or the user could pay twice.
      const live = !!order && (unsettledRef.current || Date.parse(order.expiresAt) > Date.now());
      const reusable = live && phase !== 'completed' ? order : null;
      if (!reusable) {
        // Dropped before the next one exists, so nothing can read or open the old one again.
        setOrder(null);
        unsettledRef.current = false;
        setPhase('opening');
      }
      const next = reusable ?? (await client.createOrder(offer()));
      if (!mountedRef.current) {
        tab?.close();
        return;
      }
      if (tab && !tab.closed) tab.location.replace(next.openUrl);
      else setBlockedUrl(next.openUrl);
      setOrder(next);
      setPhase('waiting');
    } catch (err) {
      console.error('[JAW] the purchase could not be opened:', err);
      tab?.close();
      if (mountedRef.current) setPhase('failed');
    } finally {
      openingRef.current = false;
    }
  }, [client, offer, order, phase]);

  const completed = phase === 'completed';
  useEffect(() => {
    if (!client || !order || completed) return;
    const stopAt = Date.now() + POLL_LIMIT_MS;
    let active = true;
    let reading = false;
    // While the user pays in the other tab nobody sees this one. It catches up when it is shown.
    const read = async () => {
      if (reading || document.visibilityState === 'hidden') return;
      reading = true;
      try {
        const status = await client.orderStatus(order.orderId, address);
        if (!active || openingRef.current) return;
        unsettledRef.current = status === 'PENDING' || status === 'PROCESSING';
        setPhase(PHASE_OF[status]);
        if (status === 'EXPIRED') setOrder(null);
      } catch (err) {
        console.warn('[JAW] the purchase status could not be read:', err);
      } finally {
        reading = false;
      }
    };
    const timer = setInterval(() => Date.now() < stopAt && read(), POLL_MS);
    document.addEventListener('visibilitychange', read);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [client, order, address, completed]);

  // A payment that is in must not be opened again.
  return { phase, blockedUrl: phase === 'waiting' || phase === 'declined' ? blockedUrl : null, buy };
}
