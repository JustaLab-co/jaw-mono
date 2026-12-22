// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CLIBridgePage from './bridge';
import { created, deliver, host, init, root, setUp, start, tearDown } from './test-harness';

vi.mock('next/navigation', async () => (await import('./harness-state')).navigationMock);
vi.mock('@jaw.id/ui', async () => (await import('./harness-state')).uiMock);
vi.mock('@jaw.id/core', async (original) => (await import('./harness-state')).coreMock(await original<object>()));

type Socket = Awaited<ReturnType<typeof start>>;

let close: ReturnType<typeof vi.fn>;
beforeEach(() => {
  setUp();
  close = vi.fn();
  vi.stubGlobal('close', close);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }))
  );
});
afterEach(tearDown);

const offered = () => 'onramp' in (created.handlerOptions.at(-1) as object);

describe('buying on a bridge link', () => {
  it('is offered on a link from the MCP', async () => {
    await init(await start(), { client: 'jaw-mcp/1.4.0' });
    expect(offered()).toBe(true);
  });

  it.each([undefined, 'jaw-cli/0.4.0', 'jaw-mcp-fork/1.0.0', 'x-jaw-mcp/1.0.0'])(
    'is not offered on a link from %s',
    async (client) => {
      await init(await start(), { client });
      expect(offered()).toBe(false);
    }
  );

  it('keeps the tab when the session ends during a purchase', async () => {
    const ws = await start();
    await init(ws, { client: 'jaw-mcp/1.4.0' });
    created.buying = true;

    await deliver(ws, { type: 'shutdown' });

    expect(created.dismissed).toBe(1);
    expect(close).not.toHaveBeenCalled();
    // Same as a send that is still landing: the tab stays, the idle relay session does not.
    expect(ws.close).toHaveBeenCalled();
    expect(host.textContent).toContain('This request has ended');
  });

  it('closes the tab when the session ends with no purchase running', async () => {
    const ws = await start();
    await init(ws, { client: 'jaw-mcp/1.4.0' });
    await deliver(ws, { type: 'shutdown' });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('keeps the tab when the connection drops during a purchase', async () => {
    const ws = await start();
    await init(ws, { client: 'jaw-mcp/1.4.0' });
    created.buying = true;
    await act(async () => ws.onclose!({ code: 1006 }));
    expect(close).not.toHaveBeenCalled();
    // Opening the link again would offer the same purchase a second time.
    expect(host.textContent).not.toContain('Open the link');
    expect(host.textContent).not.toContain('Done');
    expect(host.textContent).toContain('This request has ended');
  });

  it('keeps the tab when the link is opened again in another one during a purchase', async () => {
    const ws = await start();
    await init(ws, { client: 'jaw-mcp/1.4.0' });
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });
    created.buying = true;
    await act(async () => ws.onclose!({ code: 4003 }));
    expect(close).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(host.textContent).toContain('This request has ended');
  });

  // A phone reloads a tab that slept while the owner paid in the other one.
  it.each([
    ['shutdown', (ws: Socket) => deliver(ws, { type: 'shutdown' })],
    ['lost connection', (ws: Socket) => act(async () => ws.onclose!({ code: 1006 }))],
  ])('does not send the owner back to the link when the kept tab is reloaded after a %s', async (_, end) => {
    const ws = await start();
    await init(ws, { client: 'jaw-mcp/1.4.0' });
    created.buying = true;
    await end(ws);
    await act(async () => root.render(<div />));

    window.location.hash = '';
    await act(async () => root.render(<CLIBridgePage />));

    expect(host.textContent).toContain('This request has ended');
    expect(host.textContent).not.toContain('Open the link');
    // Nobody knows here whether the payment went through.
    expect(host.textContent).not.toContain('Done');
  });

  const purchase = (running: boolean) =>
    (created.handlerOptions.at(-1) as { onPurchaseChange: (running: boolean) => void }).onPurchaseChange(running);
  const reload = async () => {
    await act(async () => root.render(<div />));
    window.location.hash = '';
    await act(async () => root.render(<CLIBridgePage />));
  };

  // A phone can freeze the tab while the owner pays and then discard it: no shutdown, no close.
  it('tells the owner about the payment when the tab is reloaded with no event before it', async () => {
    await init(await start(), { client: 'jaw-mcp/1.4.0' });
    purchase(true);
    await reload();
    expect(host.textContent).toContain('This request has ended');
    expect(host.textContent).toContain('If you paid for crypto');
    expect(host.textContent).not.toContain('lost its link');
    expect(host.textContent).not.toContain('Done');
  });

  it('reads as a lost link again once the purchase is over or its screen was closed', async () => {
    await init(await start(), { client: 'jaw-mcp/1.4.0' });
    purchase(true);
    purchase(false);
    await reload();
    expect(host.textContent).toContain('lost its link');
    expect(host.textContent).not.toContain('If you paid for crypto');
  });

  it('still says the request ended when the owner closes the kept screen and the tab is reloaded', async () => {
    const ws = await start();
    await init(ws, { client: 'jaw-mcp/1.4.0' });
    purchase(true);
    created.buying = true;
    await deliver(ws, { type: 'shutdown' });
    purchase(false);
    await reload();
    expect(host.textContent).toContain('This request has ended');
    expect(host.textContent).not.toContain('lost its link');
  });

  it('keeps the tab during a purchase even when an earlier send has landed', async () => {
    const ws = await start();
    await init(ws, { client: 'jaw-mcp/1.4.0' });
    const id = `0x${'ab'.repeat(32)}`;
    created.request = async ({ method }) =>
      method === 'wallet_getCallsStatus'
        ? { id, chainId: '0x14a34', status: 200, receipts: [{ status: '0x1', transactionHash: id }] }
        : { id, chainId: 84532 };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      await deliver(ws, { type: 'rpc_request', id: 's1', method: 'wallet_sendCalls', params: [{ calls: [] }] });
      await act(async () => vi.advanceTimersByTimeAsync(3_000));
      expect(host.textContent).toContain('Confirmed');

      created.buying = true;
      await deliver(ws, { type: 'shutdown' });
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
