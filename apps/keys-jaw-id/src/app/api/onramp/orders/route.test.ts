import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Read once on import. A developer's .env.local may point it at another backend.
vi.hoisted(() => vi.stubEnv('NEXT_PUBLIC_ONRAMP_API_URL', ''));
const kv = vi.hoisted(() => ({ count: vi.fn() }));
vi.mock('../../../../lib/link-kv', () => ({ linkKv: () => kv }));

import { POST } from './route';
import { GET } from './[id]/route';

const KEYS = 'https://keys.jaw.id';
const API = 'https://api.justaname.id/proxy/v2/onramp';
const ID = '0b5d1f0e-6c1a-4a0e-9d52-2f6d8c1a7e11';
const ADDRESS = '0x742149f6aB17d7d2FD3A29ae2782b26EDa9c6F82';
const BODY = { address: ADDRESS, chainId: 8453, chainIds: [8453, 1] };
const ORDER = { orderId: ID, openUrl: `${API}/open/abc_-123`, expiresAt: '2026-12-22T15:00:00.000Z' };
const SECRET = 'server-only-key';

const backend = vi.fn();
const answers = (data: unknown, status = 201) =>
  backend.mockResolvedValue(Response.json({ statusCode: status, result: { data, error: null } }, { status }));

const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request(`${KEYS}/api/onramp/orders`, {
      method: 'POST',
      headers: { origin: KEYS, 'x-real-ip': '203.0.113.7', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
const read = (id: string, query = `?address=${ADDRESS}`, headers: Record<string, string> = {}) =>
  GET(new Request(`${KEYS}/api/onramp/orders/${id}${query}`, { headers: { 'x-real-ip': '203.0.113.7', ...headers } }), {
    params: Promise.resolve({ id }),
  });

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.stubEnv('ONRAMP_API_KEY', SECRET);
  vi.stubGlobal('fetch', backend);
  backend.mockReset();
  kv.count.mockReset().mockResolvedValue(1);
  logged = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/onramp/orders', () => {
  it('makes the order with the server key and answers only what the screen needs', async () => {
    answers({ ...ORDER, replayed: false });

    const res = await post({ ...BODY, token: 'ETH', tokens: ['ETH', 'USDC'] });

    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual(ORDER);
    const [url, init] = backend.mock.calls[0];
    expect(url).toBe(`${API}/link`);
    expect(init.headers['x-api-key']).toBe(SECRET);
    expect(init.headers['idempotency-key']).toMatch(/^[\w-]{16,128}$/);
    expect(JSON.parse(init.body)).toEqual({ ...BODY, token: 'ETH', tokens: ['ETH', 'USDC'], source: 'keys' });
  });

  it('passes on nothing the screen does not send', async () => {
    answers(ORDER);
    await post({ ...BODY, source: 'mcp', fiatAmount: 500 });
    expect(JSON.parse(backend.mock.calls[0][1].body)).toEqual({ ...BODY, source: 'keys' });
  });

  it('refuses another site', async () => {
    expect((await post(BODY, { origin: 'https://evil.example' })).status).toBe(403);
    expect(backend).not.toHaveBeenCalled();
  });

  it.each([
    'not json',
    {},
    { ...BODY, address: '0x123' },
    { ...BODY, chainIds: [] },
    { ...BODY, chainIds: ['8453'] },
    { ...BODY, chainIds: Array.from({ length: 51 }, (_, i) => i + 1) },
    { ...BODY, chainId: -1 },
    { ...BODY, token: '<b>' },
    // A locked coin with no network could be bought on another one than the user meant.
    { ...BODY, chainId: undefined, token: 'USDC' },
    { ...BODY, tokens: [] },
    { ...BODY, tokens: ['USDC', 5] },
  ])('refuses a malformed order: %j', async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(backend).not.toHaveBeenCalled();
  });

  it('makes an order that names no chain', async () => {
    answers(ORDER);
    expect((await post({ ...BODY, chainId: undefined })).status).toBe(201);
    expect(JSON.parse(backend.mock.calls[0][1].body)).toEqual({
      address: ADDRESS,
      chainIds: BODY.chainIds,
      source: 'keys',
    });
  });

  it('refuses a body that is too large', async () => {
    expect((await post('x'.repeat(5000))).status).toBe(413);
  });

  it('stops reading a body that never ends', async () => {
    let pulled = 0;
    const body = new ReadableStream({
      pull(controller) {
        pulled += 1;
        if (pulled > 100) controller.close();
        else controller.enqueue(new Uint8Array(1024));
      },
    });
    const init = { method: 'POST', headers: { origin: KEYS }, body, duplex: 'half' };
    expect((await POST(new Request(`${KEYS}/api/onramp/orders`, init as RequestInit))).status).toBe(413);
    expect(pulled).toBeLessThan(20);
  });

  // The backend caps orders per day for everyone, so one visitor must not be able to use them up.
  it('limits how many orders one IP can make', async () => {
    kv.count.mockResolvedValue(21);
    expect((await post(BODY)).status).toBe(429);
    expect(kv.count.mock.calls[0][0]).toContain('203.0.113.7');
    expect(backend).not.toHaveBeenCalled();
  });

  const counting = () => {
    const counts = new Map<string, number>();
    kv.count.mockImplementation(async (key: string, _ttl: number, by = 1) => {
      counts.set(key, (counts.get(key) ?? 0) + by);
      return counts.get(key);
    });
  };
  /** Tries `times` orders, one a minute, and returns the statuses. */
  const spread = async (times: number) => {
    const statuses: number[] = [];
    for (let i = 0; i < times; i++) {
      vi.setSystemTime(Date.now() + 60_000);
      statuses.push((await post(BODY)).status);
    }
    return statuses;
  };

  // An office or a mobile carrier shares one IP, and a try that made no order costs the backend nothing.
  it.each([429, 503, 400])('does not count orders the backend refused with %i', async (refusal) => {
    counting();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T00:00:00Z') });
    try {
      answers(null, refusal);
      await spread(30);
      backend.mockImplementation(async () => Response.json({ result: { data: ORDER } }, { status: 201 }));
      const after = await spread(25);
      expect(after.filter((s) => s === 201)).toHaveLength(20);
      expect(after.slice(20)).toEqual(Array(5).fill(429));
    } finally {
      vi.useRealTimers();
    }
  });

  // Each of these may have made the order all the same.
  it.each<[string, () => void]>([
    ['a timeout', () => backend.mockRejectedValue(new DOMException('timed out', 'TimeoutError'))],
    ['a gateway timeout', () => answers(null, 504)],
    ['a server error', () => answers(null, 500)],
    ['an answer without an order', () => answers(null, 201)],
  ])('still counts %s', async (_what, fail) => {
    counting();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T00:00:00Z') });
    try {
      fail();
      expect(await spread(21)).toEqual([...Array(20).fill(502), 429]);
      expect(backend).toHaveBeenCalledTimes(20);
    } finally {
      vi.useRealTimers();
    }
  });

  it('limits attempts by the minute, even when none makes an order', async () => {
    counting();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T00:00:00Z') });
    try {
      answers(null, 503);
      for (let i = 0; i < 15; i++) await post(BODY);
      expect(backend).toHaveBeenCalledTimes(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets one IP make no more than 20 orders in a day, however it spreads them', async () => {
    counting();
    backend.mockImplementation(async () => Response.json({ result: { data: ORDER } }, { status: 201 }));
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T00:00:00Z') });
    try {
      let made = 0;
      for (let hour = 0; hour < 24; hour++) {
        vi.setSystemTime(new Date('2026-12-22T00:00:00Z').getTime() + hour * 3_600_000);
        for (let i = 0; i < 20; i++) if ((await post(BODY)).status === 201) made++;
      }
      expect(made).toBe(20);

      vi.setSystemTime(new Date('2026-12-23T00:00:00Z'));
      expect((await post(BODY)).status).toBe(201);
    } finally {
      vi.useRealTimers();
    }
  });

  it('makes no order when the limit cannot be checked', async () => {
    kv.count.mockRejectedValue(new Error('kv down'));
    expect((await post(BODY)).status).toBe(503);
    expect(backend).not.toHaveBeenCalled();
  });

  it('makes no order when this deployment has no key', async () => {
    vi.stubEnv('ONRAMP_API_KEY', '');
    expect((await post(BODY)).status).toBe(503);
    expect(backend).not.toHaveBeenCalled();
  });

  it.each([
    [429, 429],
    [403, 502],
    [503, 502],
  ])('answers a backend %i with %i and none of its text', async (from, to) => {
    answers({ secret: SECRET }, from);
    const res = await post(BODY);
    expect(res.status).toBe(to);
    await expect(res.text()).resolves.toBe('');
  });

  it('answers 502 when the backend cannot be reached', async () => {
    backend.mockRejectedValue(new Error('offline'));
    expect((await post(BODY)).status).toBe(502);
  });

  it.each(['https://evil.example/onramp/open/abc', `${API}/open/../link`, `${API}/open/`, 'javascript:alert(1)'])(
    'never sends the user to %s',
    async (openUrl) => {
      answers({ ...ORDER, openUrl });
      expect((await post(BODY)).status).toBe(502);
    }
  );

  it('logs neither the account, the IP nor the key', async () => {
    answers(ORDER);
    await post(BODY);
    const lines = JSON.stringify(logged.mock.calls);
    expect(lines).toContain('onramp');
    for (const secret of [ADDRESS, '203.0.113.7', SECRET, 'abc_-123']) expect(lines).not.toContain(secret);
  });
});

describe('GET /api/onramp/orders/[id]', () => {
  it('reads the status as the account that made the order', async () => {
    answers({ orderId: ID, status: 'PROCESSING', attempts: [{ txHash: '0x1' }] }, 200);
    const res = await read(ID);
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ status: 'PROCESSING', attempts: 1 });
    const [url, init] = backend.mock.calls[0];
    expect(url).toBe(`${API}/orders/${ID}`);
    expect(init.headers).toMatchObject({ 'x-api-key': SECRET, 'x-onramp-account': ADDRESS });
  });

  it('refuses a bad id or account without asking the backend', async () => {
    expect((await read('../link')).status).toBe(400);
    expect((await read(ID, '')).status).toBe(400);
    expect((await read(ID, '?address=0x12')).status).toBe(400);
    expect(backend).not.toHaveBeenCalled();
  });

  it('refuses another site', async () => {
    expect((await read(ID, undefined, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  });

  it('passes on that the order is not there', async () => {
    answers(null, 404);
    expect((await read(ID)).status).toBe(404);
  });

  it('answers 502 for a status it does not know', async () => {
    answers({ status: 'WAT' }, 200);
    expect((await read(ID)).status).toBe(502);
  });

  it('limits reads per IP', async () => {
    kv.count.mockResolvedValue(121);
    expect((await read(ID)).status).toBe(429);
  });
});
