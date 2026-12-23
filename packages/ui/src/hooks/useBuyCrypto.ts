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

/** An order kept in this browser. `fits` when it sells what the screen now offers. */
export interface SavedOrder extends OnrampOrder {
  fits: boolean;
  /**
   * The payments that had failed when the order was last opened again. While no more than these have
   * failed, the new try has not reached the backend, which still answers `FAILED`.
   */
  retried?: number;
}

export interface OnrampOrderState {
  status: OnrampOrderStatus;
  /** How many payments were tried. A `FAILED` order has only failed ones, so a higher count is a new failure. */
  attempts: number;
}

/** The seller behind the button, handed in by the host. Without one the add funds screen has no button. */
export interface OnrampClient {
  /** Whether this user can buy anything of the offer where they are. */
  isAvailable(offer: OnrampOffer): Promise<boolean>;
  /** `limited` when too many were made for now, so a retry in a minute would fail as well. */
  createOrder(offer: OnrampOffer): Promise<OnrampOrder | 'limited'>;
  orderStatus(orderId: string, address: string): Promise<OnrampOrderState>;
  /**
   * The last order opened for the account in this browser, by any screen or tab. A purchase outlives
   * the screen that started it, and one that knows nothing of it would sell the same thing again.
   */
  savedOrder(offer: OnrampOffer): SavedOrder | null;
  saveOrder(offer: OnrampOffer, order: Omit<SavedOrder, 'fits'>): void;
  /** Does nothing when another order was saved since. */
  forgetOrder(address: string, orderId: string): void;
}

export type BuyPhase =
  | 'idle'
  | 'opening'
  | 'waiting'
  /**
   * A payment was started and its link can no longer be opened. An identity check may hold it, or the
   * user may have left before paying, and the backend cannot tell which.
   */
  | 'checking'
  | 'processing'
  | 'completed'
  | 'declined'
  | 'limited'
  | 'failed';

const POLL_MS = 4_000;
/** An expired order can still be paid from a page opened in time, but seldom is. */
const EXPIRED_POLL_MS = 30_000;
/** Identity checks can hold a payment for a while. Past this it is read only when the screen is shown again. */
const POLL_LIMIT_MS = 3 * 60 * 60_000;

/** An expired order nobody paid in this long is no longer worth reading. */
const GIVEN_UP_MS = 24 * 60 * 60_000;

const linkLives = (order: OnrampOrder) => Date.parse(order.expiresAt) > Date.now();
const inFlight = (status: OnrampOrderStatus) => status === 'PENDING' || status === 'PROCESSING';

/** An order opened again after a failed payment is an unpaid one until the new try shows. */
function statusOf(order: SavedOrder, { status, attempts }: OnrampOrderState): OnrampOrderStatus {
  if (status !== 'FAILED' || !order.retried || attempts > order.retried) return status;
  return linkLives(order) ? 'LINK_ISSUED' : 'EXPIRED';
}

/** What the screen says about an order, `idle` when there is nothing to say. */
function phaseOf(status: OnrampOrderStatus, order: SavedOrder): BuyPhase {
  switch (status) {
    case 'LINK_ISSUED':
      return order.fits ? 'waiting' : 'idle';
    case 'PENDING':
      return linkLives(order) ? 'waiting' : 'checking';
    case 'PROCESSING':
      return 'processing';
    case 'COMPLETED':
      return 'completed';
    case 'FAILED':
      return 'declined';
    case 'EXPIRED':
      return 'idle';
  }
}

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
  const [phase, setPhase] = useState<BuyPhase>('idle');
  /** Apart from the phase: a saved order is told about even where nothing more can be bought. */
  const [canBuy, setCanBuy] = useState(false);
  const [order, setOrder] = useState<SavedOrder | null>(null);
  /**
   * The order this screen answers for: opened from here, holding a payment, or not readable when it
   * was tapped. An unpaid one left from an earlier screen is only offered again.
   */
  const [ownId, setOwnId] = useState<string | null>(null);
  /** Set when the browser refused the tab, so the user can open it with a tap of their own. */
  const [blockedUrl, setBlockedUrl] = useState<string | null>(null);
  const openingRef = useRef(false);
  /** The order this screen has read or made, and still takes a payment. Any other is read before it is opened. */
  const knownRef = useRef<string | null>(null);
  /** The payments that had failed when the order was last read. */
  const failuresRef = useRef(0);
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

  const show = useCallback(
    (order: SavedOrder, state: OnrampOrderState) => {
      // Another tab may have opened it again since this screen read it.
      const saved = client?.savedOrder(offer());
      const held = saved?.orderId === order.orderId ? saved : order;
      const status = statusOf(held, state);
      knownRef.current = status === 'EXPIRED' ? null : held.orderId;
      failuresRef.current = state.status === 'FAILED' ? state.attempts : 0;
      if (inFlight(status) || status === 'COMPLETED') setOwnId(held.orderId);
      const next = phaseOf(status, held);
      // An order with nothing to say does not take away why the last tap opened nothing.
      setPhase((was) => (next === 'idle' && (was === 'failed' || was === 'limited') ? was : next));
      const dead = status === 'EXPIRED' && Date.parse(held.expiresAt) + GIVEN_UP_MS < Date.now();
      // Told once: its link opens nothing any more, so the next screen starts clean.
      const told = status === 'COMPLETED' || (status === 'FAILED' && !linkLives(held));
      if (dead || told) client?.forgetOrder(address, held.orderId);
      if (dead) setOrder(null);
      return status;
    },
    [client, address, offer]
  );

  useEffect(() => {
    setPhase('idle');
    setCanBuy(false);
    failuresRef.current = 0;
    setBlockedUrl(null);
    setOrder(offered && client ? client.savedOrder(offer()) : null);
    if (!offered || !client) return;
    let active = true;
    client.isAvailable(offer()).then(
      (available) => active && setCanBuy(available),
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
      // Another tab may have started a purchase since this screen opened.
      const saved = client.savedOrder(offer());
      const own = phase === 'completed' ? null : order;
      const held = saved && (own || saved.orderId !== order?.orderId) ? saved : own;
      // The button said so, and only about the order this screen shows.
      const startNew = phase === 'checking' && held?.orderId === order?.orderId;
      // An order that was not paid stays open, so a second try does not use up another one.
      let unsettled = false;
      let reusable = !!held?.fits && linkLives(held) && knownRef.current === held.orderId;
      if (held && !reusable) {
        setPhase('opening');
        // Followed even if the read fails: it may be paid, and then a new one would be paid twice.
        setOrder(held);
        const state = await client.orderStatus(held.orderId, address).catch((err) => {
          setOwnId(held.orderId);
          throw err;
        });
        const givenUp = startNew && state.status === 'PENDING' && !linkLives(held);
        if (!mountedRef.current || (inFlight(state.status) && !givenUp) || state.status === 'COMPLETED') {
          tab?.close();
          if (mountedRef.current) show(held, state);
          return;
        }
        failuresRef.current = state.status === 'FAILED' ? state.attempts : 0;
        reusable = held.fits && linkLives(held) && state.status !== 'EXPIRED';
        unsettled = givenUp || statusOf(held, state) === 'EXPIRED';
      }
      let next = reusable ? held : null;
      if (next) {
        if (failuresRef.current > 0) {
          next = { ...next, retried: failuresRef.current };
          client.saveOrder(offer(), next);
        }
      } else {
        setPhase('opening');
        // One that may still be paid is followed until the next one exists. Any other is dropped now,
        // so nothing can read or open it again.
        if (!unsettled) setOrder(null);
        failuresRef.current = 0;
        const made = await client.createOrder(offer());
        if (made === 'limited') {
          tab?.close();
          if (mountedRef.current) setPhase('limited');
          return;
        }
        next = { ...made, fits: true };
        client.saveOrder(offer(), next);
      }
      knownRef.current = next.orderId;
      if (!mountedRef.current) {
        tab?.close();
        return;
      }
      if (tab && !tab.closed) tab.location.replace(next.openUrl);
      else setBlockedUrl(next.openUrl);
      setOrder(next);
      setOwnId(next.orderId);
      setPhase('waiting');
    } catch (err) {
      console.error('[JAW] the purchase could not be opened:', err);
      tab?.close();
      if (mountedRef.current) setPhase('failed');
    } finally {
      openingRef.current = false;
    }
  }, [client, address, offer, order, phase, show]);

  const completed = phase === 'completed';
  useEffect(() => {
    if (!client || !order || completed) return;
    const stopAt = Date.now() + POLL_LIMIT_MS;
    let active = true;
    let reading = false;
    let notBefore = 0;
    // While the user pays in the other tab nobody sees this one. It catches up when it is shown.
    const read = async () => {
      if (reading || document.visibilityState === 'hidden') return;
      reading = true;
      try {
        const state = await client.orderStatus(order.orderId, address);
        if (!active || openingRef.current) return;
        notBefore = show(order, state) === 'EXPIRED' ? Date.now() + EXPIRED_POLL_MS : 0;
      } catch (err) {
        console.warn('[JAW] the purchase status could not be read:', err);
      } finally {
        reading = false;
      }
    };
    // At once for an order from an earlier screen, which may be paid by now.
    if (knownRef.current !== order.orderId) read();
    const timer = setInterval(() => Date.now() < stopAt && Date.now() >= notBefore && read(), POLL_MS);
    document.addEventListener('visibilitychange', read);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [client, order, address, completed, show]);

  return {
    phase,
    canBuy,
    // A payment that is in must not be opened again.
    blockedUrl: phase === 'waiting' || phase === 'declined' ? blockedUrl : null,
    /** A purchase may still be paid, or has a result to show. The phase alone cannot tell: an expired order is `idle`. */
    running: phase === 'opening' || (!!order && order.orderId === ownId),
    buy,
  };
}
