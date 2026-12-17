import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

// `after` runs its task at once, unless a test holds it to check that the event
// waits for the response.
const deferred = vi.hoisted(() => ({ hold: false, tasks: [] as Array<() => unknown> }));
vi.mock('next/server', () => ({
  after: (task: () => unknown) => (deferred.hold ? deferred.tasks.push(task) : task()),
}));

const URL_ = 'https://keys.jaw.id/api/account-created';
const ORIGIN = { origin: 'https://keys.jaw.id' };
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('POSTHOG_PROJECT_TOKEN', 'phc_test');
  vi.stubEnv('POSTHOG_HOST', 'https://eu.i.posthog.com');
  vi.stubEnv('VERCEL_ENV', 'production');
  deferred.hold = false;
  deferred.tasks = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const post = (body: unknown, headers: Record<string, string> = ORIGIN) =>
  POST(
    new Request(URL_, {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
    })
  );

const sentEvent = () => {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, init, body: JSON.parse(init.body as string) };
};

const ANON = { environment: 'production', $process_person_profile: false, $geoip_disable: true };

describe('POST /api/account-created', () => {
  it('records an account made from an MCP link with the bridge client, the app and the country', async () => {
    const response = await post(
      { via: 'bridge', client: 'jaw-mcp/a1b2c3d', appName: 'Claude (via JAW MCP)' },
      { ...ORIGIN, 'x-vercel-ip-country': 'CH', 'x-forwarded-for': '203.0.113.7', 'x-vercel-ip-city': 'Zurich' }
    );

    expect(response.status).toBe(204);
    const { url, init, body } = sentEvent();
    expect(url).toBe('https://eu.i.posthog.com/i/v0/e/');
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(body).sort()).toEqual(['api_key', 'distinct_id', 'event', 'properties']);
    expect(body.api_key).toBe('phc_test');
    expect(body.event).toBe('keys_account_created');
    expect(body.distinct_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(body.properties).toEqual({
      via: 'bridge',
      client: 'jaw-mcp/a1b2c3d',
      app: 'Claude',
      app_self_registered: false,
      country: 'CH',
      ...ANON,
    });
    expect(init.body).not.toContain('203.0.113.7');
    expect(init.body).not.toContain('Zurich');
  });

  it('marks a self-registered app as such', async () => {
    await post({ via: 'bridge', client: 'jaw-mcp/a1b2c3d', appName: 'My Agent (self-registered, via JAW MCP)' });

    expect(sentEvent().body.properties).toMatchObject({ app: 'My Agent', app_self_registered: true });
  });

  it('records an account made without an MCP link with no client or app', async () => {
    const response = await post({ via: 'page' }, { ...ORIGIN, 'x-vercel-ip-country': 'FR' });

    expect(response.status).toBe(204);
    expect(sentEvent().body.properties).toEqual({ via: 'page', country: 'FR', ...ANON });
  });

  it('ignores a client or app sent with via page', async () => {
    await post({ via: 'page', client: 'jaw-mcp/a1b2c3d', appName: 'Claude (via JAW MCP)' });

    expect(sentEvent().body.properties).toEqual({ via: 'page', ...ANON });
  });

  it.each([
    ['missing', undefined],
    ['lowercase', 'ch'],
    ['three letters', 'CHE'],
    ['a digit', 'C1'],
    ['empty', ''],
    ['split by a space', 'C H'],
  ])('sends no country when the header is %s', async (_label, country) => {
    const headers: Record<string, string> = { ...ORIGIN };
    if (country !== undefined) headers['x-vercel-ip-country'] = country;

    const response = await post({ via: 'page' }, headers);

    expect(response.status).toBe(204);
    expect(sentEvent().body.properties).not.toHaveProperty('country');
  });

  it.each([
    ['no JAW MCP suffix', 'Some CLI app'],
    ['only the default name', 'JAW MCP'],
    ['an empty name', ' (via JAW MCP)'],
    ['a name over 40 characters', `${'a'.repeat(41)} (via JAW MCP)`],
    ['characters outside the plain set', 'Cl<aude> (via JAW MCP)'],
    ['a URL', 'https://evil.example (via JAW MCP)'],
    ['not a string', 42],
  ])('sends no app for %s', async (_label, appName) => {
    await post({ via: 'bridge', client: 'jaw-mcp/a1b2c3d', appName });

    const { properties } = sentEvent().body;
    expect(properties).not.toHaveProperty('app');
    expect(properties).not.toHaveProperty('app_self_registered');
    expect(properties.client).toBe('jaw-mcp/a1b2c3d');
  });

  it('keeps an app name of exactly 40 plain characters', async () => {
    const name = 'Ab 1._-'.padEnd(40, 'x');
    await post({ via: 'bridge', client: 'jaw-mcp/a1b2c3d', appName: `${name} (via JAW MCP)` });

    expect(sentEvent().body.properties.app).toBe(name);
  });

  it.each([['Not A Client'], ['jaw-mcp'], [`jaw-mcp/${'a'.repeat(65)}`], [7]])(
    'sends no client for %j',
    async (client) => {
      await post({ via: 'bridge', client });

      expect(sentEvent().body.properties).toEqual({ via: 'bridge', ...ANON });
    }
  );

  it('never forwards an address or any field it does not know', async () => {
    await post({
      via: 'bridge',
      client: 'jaw-mcp/a1b2c3d',
      address: '0x00000000000000000000000000000000000000c3',
      username: 'newbie',
    });

    const { init } = sentEvent();
    expect(init.body).not.toContain('0x00000000000000000000000000000000000000c3');
    expect(init.body).not.toContain('newbie');
  });

  it('sends the event only after the response is ready', async () => {
    deferred.hold = true;

    const response = await post({ via: 'page' });

    expect(response.status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(deferred.tasks).toHaveLength(1);
    await deferred.tasks[0]();
    expect(sentEvent().body.event).toBe('keys_account_created');
  });

  it('answers 204 and throws nothing when the PostHog send fails', async () => {
    fetchMock.mockRejectedValue(new Error('PostHog is down'));
    deferred.hold = true;

    const response = await post({ via: 'page' });

    expect(response.status).toBe(204);
    await expect(Promise.resolve(deferred.tasks[0]())).resolves.toBeUndefined();
  });

  it('answers 204 when PostHog answers with an error', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 500 }));

    expect((await post({ via: 'page' })).status).toBe(204);
  });

  it.each([
    ['not production', () => vi.stubEnv('VERCEL_ENV', 'preview')],
    ['no token', () => vi.stubEnv('POSTHOG_PROJECT_TOKEN', '')],
    ['no host', () => vi.stubEnv('POSTHOG_HOST', '')],
  ])('sends nothing when %s', async (_label, setUp) => {
    setUp();

    expect((await post({ via: 'page' })).status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a post from another origin', async () => {
    expect((await post({ via: 'page' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ via: 'page' }, {})).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a body over 512 bytes', async () => {
    const response = await post({ via: 'bridge', appName: 'x'.repeat(600) });

    expect(response.status).toBe(413);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([['{}'], ['{"via":"popup"}'], ['not json'], ['null'], ['[]']])('refuses the body %s', async (body) => {
    expect((await post(body)).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
