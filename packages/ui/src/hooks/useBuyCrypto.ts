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
  createOrder(offer: OnrampOffer): Promise<OnrampOrder>;
  orderStatus(orderId: string, address: string): Promise<OnrampOrderState>;
  /**
   * The last order opened for the account in this browser, by any screen or tab. A purchase outlives
   * the screen that started it, and one that knows nothing of it would sell the same thing again.
   */
  savedOrder(offer: OnrampOffer): SavedOrder | null;
  saveOrder(offer: OnrampOffer, order: OnrampOrder): void;
  /** Does nothing when another order was saved since. */
  forgetOrder(address: string, orderId: string): void;
}

export type BuyPhase =
  | 'hidden'
  | 'idle'
  | 'opening'
  | 'waiting'
  /** A payment is held, usually by an identity check, and its link can no longer be opened. */
  | 'checking'
  | 'processing'
  | 'completed'
  | 'declined'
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
  const [phase, setPhase] = useState<BuyPhase>('hidden');
  const [order, setOrder] = useState<SavedOrder | null>(null);
  /** Set when the browser refused the tab, so the user can open it with a tap of their own. */
  const [blockedUrl, setBlockedUrl] = useState<string | null>(null);
  const openingRef = useRef(false);
  /** The order this screen has read or made, and still takes a payment. Any other is read before it is opened. */
  const knownRef = useRef<string | null>(null);
  /** The payments that had failed when the order was last read, and when it was last opened again. */
  const failuresRef = useRef({ seen: 0, retried: 0 });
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
    (held: SavedOrder, { status, attempts }: OnrampOrderState) => {
      knownRef.current = status === 'EXPIRED' ? null : held.orderId;
      const failures = failuresRef.current;
      failures.seen = status === 'FAILED' ? attempts : 0;
      // The backend keeps answering FAILED until the new try reaches it.
      const retrying = status === 'FAILED' && failures.retried > 0 && attempts <= failures.retried;
      setPhase((was) => {
        const next = retrying ? 'waiting' : phaseOf(status, held);
        // An order with nothing to say does not bring out a button that was not offered.
        return next === 'idle' && was === 'hidden' ? was : next;
      });
      const dead = status === 'EXPIRED' && Date.parse(held.expiresAt) + GIVEN_UP_MS < Date.now();
      // Told once: its link opens nothing any more, so the next screen starts clean.
      const told = status === 'COMPLETED' || (status === 'FAILED' && !retrying && !linkLives(held));
      if (dead || told) client?.forgetOrder(address, held.orderId);
      if (dead) setOrder(null);
    },
    [client, address]
  );

  useEffect(() => {
    setPhase('hidden');
    failuresRef.current = { seen: 0, retried: 0 };
    setBlockedUrl(null);
    setOrder(offered && client ? client.savedOrder(offer()) : null);
    if (!offered || !client) return;
    let active = true;
    client.isAvailable(offer()).then(
      (available) => active && available && setPhase((was) => (was === 'hidden' ? 'idle' : was)),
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
      const held = saved && saved.orderId !== order?.orderId ? saved : own;
      // An order that was not paid stays open, so a second try does not use up another one.
      let reusable = !!held?.fits && linkLives(held) && knownRef.current === held.orderId;
      if (held && !reusable) {
        setPhase('opening');
        // Followed even if the read fails: it may be paid, and then a new one would be paid twice.
        setOrder(held);
        const state = await client.orderStatus(held.orderId, address);
        if (!mountedRef.current || inFlight(state.status) || state.status === 'COMPLETED') {
          tab?.close();
          if (mountedRef.current) show(held, state);
          return;
        }
        failuresRef.current.seen = state.status === 'FAILED' ? state.attempts : 0;
        reusable = held.fits && linkLives(held) && state.status !== 'EXPIRED';
      }
      let next = reusable ? held : null;
      if (next) {
        failuresRef.current.retried = failuresRef.current.seen;
      } else {
        setPhase('opening');
        // Dropped before the next one exists, so nothing can read or open the old one again.
        setOrder(null);
        failuresRef.current = { seen: 0, retried: 0 };
        next = { ...(await client.createOrder(offer())), fits: true };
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
        notBefore = state.status === 'EXPIRED' ? Date.now() + EXPIRED_POLL_MS : 0;
        show(order, state);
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

  // A payment that is in must not be opened again.
  return { phase, blockedUrl: phase === 'waiting' || phase === 'declined' ? blockedUrl : null, buy };
}
