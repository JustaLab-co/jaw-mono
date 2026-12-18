// @vitest-environment jsdom
// An account made on the keys page itself (a dapp popup or iframe, no MCP link)
// is counted once, as via page, and the count never holds up or fails creation.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createElement, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const createPasskey = vi.fn();

vi.mock('../../lib/passkey-service', () => ({
  PasskeyService: class {
    createPasskey = (...args: unknown[]) => createPasskey(...args);
  },
}));

const { useCreatePasskey } = await import('./index');

const CREATED = { address: '0x00000000000000000000000000000000000000c3', credentialId: 'cred-1', publicKey: '0x01' };

function Probe({ onDone }: { onDone: (outcome: { result?: unknown; error?: unknown }) => void }) {
  const create = useCreatePasskey();
  useEffect(() => {
    create
      .mutateAsync({ username: 'newbie', apiKey: 'key' })
      .then((result) => onDone({ result }))
      .catch((error) => onDone({ error }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

let root: Root | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

async function createAccount(): Promise<{ result?: unknown; error?: unknown }> {
  let outcome: { result?: unknown; error?: unknown } = { error: 'never settled' };
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const mounted = createRoot(document.createElement('div'));
  root = mounted;
  await act(async () => {
    mounted.render(
      createElement(QueryClientProvider, { client }, createElement(Probe, { onDone: (o) => (outcome = o) }))
    );
  });
  await act(() => Promise.resolve());
  return outcome;
}

const accountCreatedPosts = () =>
  fetchMock.mock.calls.filter(([url]) => url === '/api/account-created').map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  createPasskey.mockReset();
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  const mounted = root;
  if (mounted) act(() => mounted.unmount());
  root = null;
  vi.unstubAllGlobals();
});

describe('useCreatePasskey', () => {
  it('counts an account made without an MCP link once, as via page, with no account data', async () => {
    createPasskey.mockResolvedValue(CREATED);

    const { result, error } = await createAccount();

    expect(error).toBeUndefined();
    expect(result).toEqual(CREATED);
    expect(accountCreatedPosts()).toEqual([{ via: 'page' }]);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(CREATED.address);
  });

  it('still returns the new account when the count fails to send', async () => {
    createPasskey.mockResolvedValue(CREATED);
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    const { result, error } = await createAccount();

    expect(error).toBeUndefined();
    expect(result).toEqual(CREATED);
  });

  it('returns the new account without waiting for the count', async () => {
    createPasskey.mockResolvedValue(CREATED);
    fetchMock.mockReturnValue(new Promise(() => undefined));

    const { result } = await createAccount();

    expect(result).toEqual(CREATED);
  });

  it('counts nothing when creating the passkey fails', async () => {
    createPasskey.mockRejectedValue(new Error('passkey refused'));

    const { error } = await createAccount();

    expect(error).toBeInstanceOf(Error);
    expect(accountCreatedPosts()).toEqual([]);
  });
});
