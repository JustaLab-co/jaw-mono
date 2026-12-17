import { afterEach, describe, expect, it, vi } from 'vitest';
import { reportAccountCreated } from './account-created';

afterEach(() => {
  vi.unstubAllGlobals();
});

const posted = (fetchMock: ReturnType<typeof vi.fn>) => {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, init, body: JSON.parse(init.body as string) };
};

describe('reportAccountCreated', () => {
  it('posts an account made without an MCP link as via page', () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    reportAccountCreated({ via: 'page' });

    const { url, init, body } = posted(fetchMock);
    expect(url).toBe('/api/account-created');
    expect(init.method).toBe('POST');
    expect(init.keepalive).toBe(true);
    expect(body).toEqual({ via: 'page' });
  });

  it('posts the bridge client and app name for an account made from an MCP link', () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    reportAccountCreated({ via: 'bridge', client: 'jaw-mcp/a1b2c3d', appName: 'Claude (via JAW MCP)' });

    expect(posted(fetchMock).body).toEqual({
      via: 'bridge',
      client: 'jaw-mcp/a1b2c3d',
      appName: 'Claude (via JAW MCP)',
    });
  });

  it('leaves out an app name too long for the route to keep', () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    reportAccountCreated({ via: 'bridge', client: 'jaw-mcp/a1b2c3d', appName: 'x'.repeat(200) });

    expect(posted(fetchMock).body).toEqual({ via: 'bridge', client: 'jaw-mcp/a1b2c3d' });
  });

  it('returns nothing to wait on and throws nothing when the post is refused', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);

    expect(reportAccountCreated({ via: 'page' })).toBeUndefined();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws nothing when fetch itself throws', () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('no fetch here');
    });

    expect(() => reportAccountCreated({ via: 'page' })).not.toThrow();
  });
});
