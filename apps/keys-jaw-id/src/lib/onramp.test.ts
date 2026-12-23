import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keysOnramp, popupOnramp } from './onramp';

// Read once on import. A developer's .env.local may point it at another backend.
vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_ONRAMP_API_URL', ''));

const ACCOUNT_PAGE = 'https://my.jaw.id';
const PREFERENCE = { provider: 'moonpay' };
const OFFER = {
  address: '0x742149f6aB17d7d2FD3A29ae2782b26EDa9c6F82',
  chainId: 8453,
  chainIds: [8453, 1],
  token: 'ETH',
};
const ORDER = {
  orderId: '0b5d1f0e-6c1a-4a0e-9d52-2f6d8c1a7e11',
  openUrl: 'https://api.justaname.id/x',
  expiresAt: 'z',
};

const fetched = vi.fn();
const reply = (body: unknown, status = 200) => fetched.mockResolvedValue(Response.json(body, { status }));

beforeEach(() => {
  fetched.mockReset();
  vi.stubGlobal('fetch', fetched);
});
afterEach(() => vi.unstubAllGlobals());

describe('popupOnramp', () => {
  it('is on for the account page when it asks for it', () => {
    expect(popupOnramp({ origin: ACCOUNT_PAGE, preference: PREFERENCE, apiKey: 'k' })).toBeDefined();
  });

  it('is off for the account page when it does not ask', () => {
    expect(popupOnramp({ origin: ACCOUNT_PAGE, preference: undefined, apiKey: 'k' })).toBeUndefined();
  });

  it.each([
    'https://dapp.example',
    'https://my.jaw.id.evil.example',
    'https://evil-my.jaw.id',
    'http://my.jaw.id',
    'https://my.jaw.id:8443',
    'https://playground.jaw.id',
    undefined,
  ])('is off for %s, whatever its flag says', (origin) => {
    expect(popupOnramp({ origin, preference: PREFERENCE, apiKey: 'k' })).toBeUndefined();
  });

  // Dropping a limit it cannot read would offer more than the app asked for.
  it.each([
    {},
    null,
    'moonpay',
    { provider: 'other' },
    { ...PREFERENCE, tokens: 'USDC' },
    { ...PREFERENCE, tokens: [] },
    { ...PREFERENCE, tokens: [1] },
    { ...PREFERENCE, tokens: ['USDC', 'USD₮0'] },
  ])('is off for a preference it cannot read: %j', (preference) => {
    expect(popupOnramp({ origin: ACCOUNT_PAGE, preference, apiKey: 'k' })).toBeUndefined();
  });
});

describe('the keys onramp client', () => {
  it('asks the backend itself whether anything can be bought, so the backend sees the IP of the user', async () => {
    reply({ result: { data: { available: true } } });
    const client = keysOnramp({ apiKey: 'app-key', dappOrigin: ACCOUNT_PAGE, tokens: ['USDC', 'ETH'] });

    await expect(client.isAvailable(OFFER)).resolves.toBe(true);

    const [url, init] = fetched.mock.calls[0];
    const { origin, pathname, searchParams } = new URL(url);
    expect(origin + pathname).toBe('https://api.justaname.id/proxy/v2/onramp/availability');
    expect(Object.fromEntries(searchParams)).toEqual({
      chainIds: '8453,1',
      chainId: '8453',
      token: 'ETH',
      tokens: 'USDC,ETH',
    });
    expect(init.headers).toEqual({ 'x-api-key': 'app-key', 'x-dapp-origin': ACCOUNT_PAGE });
  });

  it('asks about no chain in particular when none was named', async () => {
    reply({ result: { data: { available: true } } });
    await keysOnramp({ apiKey: 'k' }).isAvailable({ address: OFFER.address, chainIds: [8453, 1] });
    expect(Object.fromEntries(new URL(fetched.mock.calls[0][0]).searchParams)).toEqual({ chainIds: '8453,1' });
  });

  it('is not available without a clear yes', async () => {
    const client = keysOnramp({ apiKey: 'k' });
    reply({ result: { data: { available: 'yes' } } });
    await expect(client.isAvailable(OFFER)).resolves.toBe(false);
    reply({ result: { data: { available: true } } }, 503);
    await expect(client.isAvailable(OFFER)).resolves.toBe(false);
  });

  it('asks nothing when it has no key to ask with', async () => {
    await expect(keysOnramp({ apiKey: undefined }).isAvailable(OFFER)).resolves.toBe(false);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('makes the order through this app, with the tokens the app allows', async () => {
    reply(ORDER);
    await expect(keysOnramp({ apiKey: 'k', tokens: ['USDC'] }).createOrder(OFFER)).resolves.toEqual(ORDER);

    const [url, init] = fetched.mock.calls[0];
    expect(url).toBe('/api/onramp/orders');
    expect(JSON.parse(init.body)).toEqual({ ...OFFER, tokens: ['USDC'] });
  });

  it('fails when the order was refused', async () => {
    reply({}, 502);
    await expect(keysOnramp({ apiKey: 'k' }).createOrder(OFFER)).rejects.toThrow('502');
  });

  it('tells a limit apart from any other refusal', async () => {
    reply({}, 429);
    await expect(keysOnramp({ apiKey: 'k' }).createOrder(OFFER)).resolves.toBe('limited');
  });

  it('reads the status of an order for its account', async () => {
    const state = { status: 'PROCESSING', attempts: 1 };
    reply(state);
    await expect(keysOnramp({ apiKey: 'k' }).orderStatus(ORDER.orderId, OFFER.address)).resolves.toEqual(state);
    expect(fetched.mock.calls[0][0]).toBe(`/api/onramp/orders/${ORDER.orderId}?address=${OFFER.address}`);
  });

  // Otherwise one kept order the backend lost would stop this account from ever buying again.
  it('reads an order the backend does not hold as expired', async () => {
    reply({}, 404);
    await expect(keysOnramp({ apiKey: 'k' }).orderStatus(ORDER.orderId, OFFER.address)).resolves.toMatchObject({
      status: 'EXPIRED',
    });
  });

  it('fails when the status cannot be read', async () => {
    reply({}, 502);
    await expect(keysOnramp({ apiKey: 'k' }).orderStatus(ORDER.orderId, OFFER.address)).rejects.toThrow('502');
  });
});

describe('the order kept in the browser', () => {
  const order = {
    orderId: ORDER.orderId,
    openUrl: 'https://api.justaname.id/proxy/v2/onramp/open/abc_-123',
    expiresAt: '2026-12-22T15:00:00.000Z',
  };
  let store: Map<string, string>;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
  });

  it('is there for every tab, however the account is spelled, and for no other account', () => {
    keysOnramp({ apiKey: 'k' }).saveOrder(OFFER, order);
    const otherTab = keysOnramp({ apiKey: 'k' });
    expect(otherTab.savedOrder({ ...OFFER, address: OFFER.address.toLowerCase() })).toEqual({ ...order, fits: true });
    expect(otherTab.savedOrder({ ...OFFER, address: `0x${'1'.repeat(40)}` })).toBeNull();
  });

  it.each([
    ['another coin', undefined, { ...OFFER, token: 'USDC' }],
    ['another network', undefined, { ...OFFER, chainId: 1 }],
    ['fewer networks', undefined, { ...OFFER, chainIds: [8453] }],
    ['an app that allows fewer coins', ['ETH'], OFFER],
  ])('does not fit %s', (_what, tokens, offer) => {
    keysOnramp({ apiKey: 'k' }).saveOrder(OFFER, order);
    expect(keysOnramp({ apiKey: 'k', tokens }).savedOrder(offer)).toEqual({ ...order, fits: false });
  });

  it('keeps that it was opened again after a failed payment', () => {
    keysOnramp({ apiKey: 'k' }).saveOrder(OFFER, { ...order, retried: 2 });
    expect(keysOnramp({ apiKey: 'k' }).savedOrder(OFFER)).toEqual({ ...order, fits: true, retried: 2 });
  });

  it('is forgotten only while it is still the last one', () => {
    const client = keysOnramp({ apiKey: 'k' });
    client.saveOrder(OFFER, order);
    client.forgetOrder(OFFER.address, 'an-older-order');
    expect(client.savedOrder(OFFER)).not.toBeNull();
    client.forgetOrder(OFFER.address, order.orderId);
    expect(client.savedOrder(OFFER)).toBeNull();
  });

  it.each(['not json', '5', JSON.stringify({ ...order, openUrl: 'https://evil.example/open/abc' })])(
    'is ignored when it cannot be trusted: %s',
    (value) => {
      const client = keysOnramp({ apiKey: 'k' });
      client.saveOrder(OFFER, order);
      store.set([...store.keys()][0], value);
      expect(client.savedOrder(OFFER)).toBeNull();
    }
  );

  it('is none when storage is blocked', () => {
    const blocked = () => {
      throw new Error('blocked');
    };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: blocked });
    const client = keysOnramp({ apiKey: 'k' });
    client.saveOrder(OFFER, order);
    expect(client.savedOrder(OFFER)).toBeNull();
  });
});
