import type { OnrampClient, OnrampOffer, SavedOrder } from '@jaw.id/ui';

/** Where the backend's onramp routes live. Read by the browser and by the server routes, so both use one backend. */
export const ONRAMP_API_URL = process.env.NEXT_PUBLIC_ONRAMP_API_URL || 'https://api.justaname.id/proxy/v2/onramp';

/** Our own apps, the only ones whose users are offered to buy. Any other app's flag is ignored. */
const ONRAMP_ORIGINS: readonly string[] = ['https://my.jaw.id'];

const SYMBOL = /^[A-Za-z0-9.]{1,12}$/;
/** The most the backend takes in one list. */
const MAX_ITEMS = 50;

export const isSymbol = (value: unknown): value is string => typeof value === 'string' && SYMBOL.test(value);
export const isListOf = <T>(value: unknown, is: (item: unknown) => item is T): value is T[] =>
  Array.isArray(value) && value.length > 0 && value.length <= MAX_ITEMS && value.every(is);

/** One path segment under the backend's open route: nothing else may be opened in the user's tab. */
const OPEN_TOKEN = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const OPEN_PREFIX = `${ONRAMP_API_URL}/open/`;
export const isOpenUrl = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith(OPEN_PREFIX) && OPEN_TOKEN.test(value.slice(OPEN_PREFIX.length));

const SAVED_KEY = 'jaw-onramp-order:';
const savedKey = (address: string) => SAVED_KEY + address.toLowerCase();

/** The order kept for the account, with the offer it was made for. Null when storage is blocked or holds something else. */
function readSaved(address: string): (Omit<SavedOrder, 'fits'> & { offer: string }) | null {
  try {
    const { orderId, openUrl, expiresAt, retried, offer } =
      JSON.parse(localStorage.getItem(savedKey(address)) ?? 'null') ?? {};
    if (typeof orderId !== 'string' || !isOpenUrl(openUrl) || Number.isNaN(Date.parse(expiresAt))) return null;
    return { orderId, openUrl, expiresAt, ...(Number.isSafeInteger(retried) && { retried }), offer };
  } catch {
    return null;
  }
}

/**
 * The seller for a popup request, or undefined for no button. `origin` is the one the browser
 * vouches for; `preference` is whatever the app sent.
 */
export function popupOnramp({
  origin,
  preference,
  apiKey,
}: {
  origin: string | undefined;
  preference: unknown;
  apiKey: string | undefined;
}): OnrampClient | undefined {
  if (!origin || !ONRAMP_ORIGINS.includes(origin)) return undefined;
  const { provider, tokens } = (preference ?? {}) as { provider?: unknown; tokens?: unknown };
  if (provider !== 'moonpay') return undefined;
  if (tokens !== undefined && !isListOf(tokens, isSymbol)) return undefined;
  return keysOnramp({ apiKey, dappOrigin: origin, tokens });
}

/** Buying through this app: the server routes make and read orders, because only they hold the key for it. */
export function keysOnramp({
  apiKey,
  dappOrigin,
  tokens,
}: {
  apiKey: string | undefined;
  dappOrigin?: string;
  tokens?: string[];
}): OnrampClient {
  const sells = ({ chainId, chainIds, token }: OnrampOffer) =>
    JSON.stringify([chainId ?? null, chainIds, token ?? null, tokens ?? null]);

  return {
    // Asked from the browser, not through a route here: the answer depends on the user's region,
    // which the backend reads from the IP that calls it.
    async isAvailable({ chainIds, chainId, token }) {
      if (!apiKey) return false;
      const query = new URLSearchParams({ chainIds: chainIds.join(',') });
      if (chainId !== undefined) query.set('chainId', String(chainId));
      if (token) query.set('token', token);
      if (tokens) query.set('tokens', tokens.join(','));
      const res = await fetch(`${ONRAMP_API_URL}/availability?${query}`, {
        headers: { 'x-api-key': apiKey, ...(dappOrigin && { 'x-dapp-origin': dappOrigin }) },
      });
      if (!res.ok) return false;
      return (await res.json())?.result?.data?.available === true;
    },

    async createOrder(offer) {
      const res = await fetch('/api/onramp/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...offer, tokens }),
      });
      if (res.status === 429) return 'limited';
      if (!res.ok) throw new Error(`order refused: ${res.status}`);
      return res.json();
    },

    async orderStatus(orderId, address) {
      const res = await fetch(`/api/onramp/orders/${orderId}?address=${address}`);
      // An order the backend does not hold cannot be paid, and must not block buying for good.
      if (res.status === 404) return { status: 'EXPIRED', attempts: 0 };
      if (!res.ok) throw new Error(`status unreadable: ${res.status}`);
      const { status, attempts } = await res.json();
      return { status, attempts };
    },

    // Kept in this origin's storage, so every tab and window of keys that shares it sees one purchase.
    savedOrder(offer) {
      const saved = readSaved(offer.address);
      if (!saved) return null;
      const { offer: soldAs, ...order } = saved;
      return { ...order, fits: soldAs === sells(offer) };
    },

    saveOrder(offer, { orderId, openUrl, expiresAt, retried }) {
      try {
        const saved = JSON.stringify({ orderId, openUrl, expiresAt, retried, offer: sells(offer) });
        localStorage.setItem(savedKey(offer.address), saved);
      } catch {
        // Storage can be blocked. The purchase is then known only to the screen that started it.
      }
    },

    forgetOrder(address, orderId) {
      if (readSaved(address)?.orderId === orderId) localStorage.removeItem(savedKey(address));
    },
  };
}
