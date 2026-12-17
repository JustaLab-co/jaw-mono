// @vitest-environment jsdom
// An account made from an MCP link is made by the ReactUIHandler the bridge
// builds, which calls onAccountCreated once the account exists. The bridge
// counts it with the client and app name from the init, and the count never
// changes what the bridge answers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', async () => (await import('./harness-state')).navigationMock);
vi.mock('@jaw.id/ui', async () => (await import('./harness-state')).uiMock);
vi.mock('@jaw.id/core', async (original) => (await import('./harness-state')).coreMock(await original<object>()));

import { answers, created, deliver, init, setUp, start, tearDown } from './test-harness';

const NEW_ACCOUNT = '0x00000000000000000000000000000000000000c3';
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  setUp();
  localStorage.clear();
  fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(tearDown);

const accountCreatedPosts = () =>
  fetchMock.mock.calls
    .filter(([url]) => url === '/api/account-created')
    .map(([, request]) => JSON.parse((request as RequestInit).body as string));

const onAccountCreated = () =>
  (created.handlerOptions.at(-1) as { onAccountCreated?: () => void } | undefined)?.onAccountCreated;

/** The dialog creates an account while answering the connect, as ReactUIHandler does. */
function connectCreatesAnAccount() {
  created.request = async () => {
    const report = onAccountCreated();
    if (!report) throw new Error('the bridge passed no onAccountCreated');
    report();
    return [NEW_ACCOUNT];
  };
}

async function connect(ws: Awaited<ReturnType<typeof start>>) {
  await deliver(ws, { type: 'rpc_request', id: 'c1', method: 'eth_requestAccounts', params: [] });
  await vi.waitFor(async () => expect(await answers(ws, 'c1')).toHaveLength(1));
  return (await answers(ws, 'c1'))[0];
}

describe('cli-bridge account creation count', () => {
  it('counts an account made from an MCP link once, with the client and app name', async () => {
    connectCreatesAnAccount();
    const ws = await start();
    await init(ws, { appName: 'Claude (via JAW MCP)', client: 'jaw-mcp/a1b2c3d' });

    const answer = await connect(ws);

    expect(answer.data).toEqual([NEW_ACCOUNT]);
    expect(accountCreatedPosts()).toEqual([
      { via: 'bridge', client: 'jaw-mcp/a1b2c3d', appName: 'Claude (via JAW MCP)' },
    ]);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(NEW_ACCOUNT);
  });

  it('counts it as via bridge with no client when the init names none', async () => {
    connectCreatesAnAccount();
    const ws = await start();
    await init(ws, { appName: 'jaw-cli' });

    await connect(ws);

    expect(accountCreatedPosts()).toEqual([{ via: 'bridge', appName: 'jaw-cli' }]);
  });

  it('counts nothing for a connect that signs in to an existing account', async () => {
    created.request = async () => [NEW_ACCOUNT];
    const ws = await start();
    await init(ws, { appName: 'Claude (via JAW MCP)', client: 'jaw-mcp/a1b2c3d' });

    await connect(ws);

    expect(accountCreatedPosts()).toEqual([]);
  });

  it('answers with the new account when the count fails to send', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/account-created') throw new TypeError('Failed to fetch');
      return new Response(null, { status: 204 });
    });
    connectCreatesAnAccount();
    const ws = await start();
    await init(ws, { appName: 'Claude (via JAW MCP)', client: 'jaw-mcp/a1b2c3d' });

    const answer = await connect(ws);

    expect(answer.data).toEqual([NEW_ACCOUNT]);
    expect(answer.success).toBe(true);
  });

  it('answers with the new account without waiting for the count', async () => {
    fetchMock.mockImplementation((url: string) =>
      url === '/api/account-created'
        ? new Promise(() => undefined)
        : Promise.resolve(new Response(null, { status: 204 }))
    );
    connectCreatesAnAccount();
    const ws = await start();
    await init(ws, { appName: 'Claude (via JAW MCP)', client: 'jaw-mcp/a1b2c3d' });

    expect((await connect(ws)).data).toEqual([NEW_ACCOUNT]);
  });
});
