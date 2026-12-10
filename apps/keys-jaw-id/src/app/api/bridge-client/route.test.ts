import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

// `after` runs its task at once, unless a test holds it to check that the event
// waits for the response.
const deferred = vi.hoisted(() => ({ hold: false, tasks: [] as Array<() => unknown> }));
vi.mock('next/server', () => ({
  after: (task: () => unknown) => (deferred.hold ? deferred.tasks.push(task) : task()),
}));

const URL_ = 'https://keys.jaw.id/api/bridge-client';
let warn: ReturnType<typeof vi.spyOn>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('POSTHOG_PROJECT_TOKEN', '');
  vi.stubEnv('POSTHOG_HOST', '');
  vi.stubEnv('VERCEL_ENV', '');
  deferred.hold = false;
  deferred.tasks = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const enablePostHog = () => {
  vi.stubEnv('POSTHOG_PROJECT_TOKEN', 'phc_test');
  vi.stubEnv('POSTHOG_HOST', 'https://eu.i.posthog.com');
  vi.stubEnv('VERCEL_ENV', 'production');
};

const sentEvent = () => {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, init, body: JSON.parse(init.body as string) };
};

const post = (body: string, headers: Record<string, string> = { origin: 'https://keys.jaw.id' }) =>
  POST(new Request(URL_, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } }));

describe('POST /api/bridge-client', () => {
  it('answers 204 and logs one line naming only the client', async () => {
    const response = await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }));

    expect(response.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(JSON.stringify({ msg: 'bridge client', client: 'jaw-cli/0.7.2' }));
  });

  it('adds the country to the log line when Vercel gives one', async () => {
    const response = await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }), {
      origin: 'https://keys.jaw.id',
      'x-vercel-ip-country': 'FR',
    });

    expect(response.status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('{"msg":"bridge client","client":"jaw-cli/0.7.2","country":"FR"}');
  });

  it.each(['fr', 'FRA', 'F1', '', 'XX-1'])('logs no country for the header %j', async (country) => {
    await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }), {
      origin: 'https://keys.jaw.id',
      'x-vercel-ip-country': country,
    });

    expect(warn).toHaveBeenCalledWith('{"msg":"bridge client","client":"jaw-cli/0.7.2"}');
  });

  it('sends one anonymous keys_bridge_opened event with the country in production', async () => {
    enablePostHog();

    const response = await post(JSON.stringify({ client: 'jaw-mcp/abc1234' }), {
      origin: 'https://keys.jaw.id',
      'x-vercel-ip-country': 'FR',
      'x-forwarded-for': '203.0.113.7',
      'x-vercel-ip-city': 'Paris',
    });

    expect(response.status).toBe(204);
    const { url, init, body } = sentEvent();
    expect(url).toBe('https://eu.i.posthog.com/i/v0/e/');
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(Object.keys(body).sort()).toEqual(['api_key', 'distinct_id', 'event', 'properties']);
    expect(body.api_key).toBe('phc_test');
    expect(body.event).toBe('keys_bridge_opened');
    expect(body.distinct_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(body.properties).toEqual({
      client: 'jaw-mcp/abc1234',
      country: 'FR',
      environment: 'production',
      $process_person_profile: false,
      $geoip_disable: true,
    });
    expect(init.body).not.toContain('203.0.113.7');
    expect(init.body).not.toContain('Paris');
  });

  it('sends the event only after the response is ready', async () => {
    enablePostHog();
    deferred.hold = true;

    const response = await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }));

    expect(response.status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(deferred.tasks).toHaveLength(1);
    await deferred.tasks[0]();
    expect(sentEvent().body.event).toBe('keys_bridge_opened');
  });

  it('sends the event without a country when the header is missing', async () => {
    enablePostHog();

    await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }));

    expect(sentEvent().body.properties).not.toHaveProperty('country');
  });

  it('sends the event without a country when the header is malformed', async () => {
    enablePostHog();

    await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }), {
      origin: 'https://keys.jaw.id',
      'x-vercel-ip-country': 'fr',
    });

    expect(sentEvent().body.properties).not.toHaveProperty('country');
  });

  it('uses a new distinct id for every page load', async () => {
    enablePostHog();

    await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }));
    await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }));

    const ids = fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).distinct_id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it.each([
    ['the token is unset', 'POSTHOG_PROJECT_TOKEN', ''],
    ['the host is unset', 'POSTHOG_HOST', ''],
    ['the deploy is a preview', 'VERCEL_ENV', 'preview'],
    ['the deploy is development', 'VERCEL_ENV', 'development'],
    ['VERCEL_ENV is unset', 'VERCEL_ENV', ''],
  ])('sends no event and still answers 204 when %s', async (_, name, value) => {
    enablePostHog();
    vi.stubEnv(name, value);

    const response = await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }), {
      origin: 'https://keys.jaw.id',
      'x-vercel-ip-country': 'FR',
    });

    expect(response.status).toBe(204);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('{"msg":"bridge client","client":"jaw-cli/0.7.2","country":"FR"}');
  });

  it.each([
    ['rejects', () => Promise.reject(new TypeError('fetch failed'))],
    ['answers 500', () => Promise.resolve(new Response(null, { status: 500 }))],
    [
      'throws before returning',
      () => {
        throw new Error('boom');
      },
    ],
  ])('still answers 204 and logs one line when PostHog %s', async (_, impl) => {
    enablePostHog();
    fetchMock.mockImplementation(impl);

    const response = await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(response.status).toBe(204);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('answers 403 and logs nothing when the origin is missing', async () => {
    enablePostHog();
    expect((await post(JSON.stringify({ client: 'jaw-mcp/abc1234' }), {})).status).toBe(403);
    expect(warn).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['bad JSON', '{nope'],
    ['no client', '{}'],
    ['a client that is not a string', JSON.stringify({ client: 5 })],
    ['a client that does not match', JSON.stringify({ client: 'jaw cli/1' })],
    ['an array body', '[]'],
  ])('answers 400 and logs nothing for %s', async (_, body) => {
    enablePostHog();
    expect((await post(body)).status).toBe(400);
    expect(warn).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 403 and logs nothing for another origin', async () => {
    enablePostHog();
    const response = await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }), { origin: 'https://evil.example' });

    expect(response.status).toBe(403);
    expect(warn).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 413 and logs nothing for a body over 256 bytes', async () => {
    enablePostHog();
    const body = JSON.stringify({ client: 'jaw-cli/0.7.2', pad: 'x'.repeat(300) });

    expect((await post(body)).status).toBe(413);
    expect(warn).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 413 when content-length lies about a large body', async () => {
    enablePostHog();
    const body = JSON.stringify({ client: 'jaw-cli/0.7.2', pad: 'x'.repeat(300) });

    expect((await post(body, { origin: 'https://keys.jaw.id', 'content-length': '10' })).status).toBe(413);
    expect(warn).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('answers 413 when content-length announces a large body', async () => {
    const response = await post(JSON.stringify({ client: 'jaw-cli/0.7.2' }), {
      origin: 'https://keys.jaw.id',
      'content-length': '5000',
    });

    expect(response.status).toBe(413);
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers 413 for a chunked body over 256 bytes and stops reading', async () => {
    let pulled = 0;
    const chunk = new TextEncoder().encode('x'.repeat(100));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(chunk);
      },
    });
    const request = new Request(URL_, {
      method: 'POST',
      body: stream,
      headers: { origin: 'https://keys.jaw.id' },
      duplex: 'half',
    } as RequestInit);

    expect((await POST(request)).status).toBe(413);
    expect(warn).not.toHaveBeenCalled();
    expect(pulled).toBeLessThan(10);
  });

  it('answers 204 for a chunked body split across chunks', async () => {
    const encoder = new TextEncoder();
    const parts = ['{"client":', '"jaw-cli/0.7.2"}'];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        parts.forEach((part) => controller.enqueue(encoder.encode(part)));
        controller.close();
      },
    });
    const request = new Request(URL_, {
      method: 'POST',
      body: stream,
      headers: { origin: 'https://keys.jaw.id' },
      duplex: 'half',
    } as RequestInit);

    expect((await POST(request)).status).toBe(204);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('logs at a level that production builds keep', () => {
    const config = readFileSync(new URL('../../../../next.config.js', import.meta.url), 'utf8');
    const kept = /exclude:\s*\[([^\]]*)\]/.exec(config)?.[1] ?? '';

    expect(kept).toContain("'warn'");
  });
});
