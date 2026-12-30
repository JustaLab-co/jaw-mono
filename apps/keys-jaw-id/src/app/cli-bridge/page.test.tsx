// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { decrypt, exportKeyToHexString, generateKeyPair } from '@jaw.id/core';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('next/navigation', async () => (await import('./harness-state')).navigationMock);
vi.mock('@jaw.id/ui', async () => (await import('./harness-state')).uiMock);
vi.mock('@jaw.id/core', async (original) => (await import('./harness-state')).coreMock(await original<object>()));

vi.mock('../../lib/bridge-frames', async (original) => ({
  ...(await original<object>()),
  ANSWERS_KEPT: 5,
}));

import { createHmac } from 'node:crypto';
import { ANSWERS_KEPT } from '../../lib/bridge-frames';
import CLIBridgePage from './bridge';
import {
  FakeSocket,
  answers,
  cliKeys,
  connect,
  created,
  deliver,
  host,
  init,
  rememberCliKeys,
  root,
  secret,
  setUp,
  start,
  tearDown,
  unb64,
} from './test-harness';

beforeEach(setUp);
afterEach(tearDown);

describe('cli-bridge page app name', () => {
  it('a new session on the same page takes the name of its client', async () => {
    const first = await start();
    await init(first, { appName: 'Claude' });
    expect(host.querySelector('h1')!.textContent).toBe('Claude');

    created.session = 's2';
    await act(async () => root.render(<CLIBridgePage />));
    expect(host.querySelector('h1')!.textContent).toBe('JAW CLI');
    const second = await connect(2, cliKeys);
    await init(second, { appName: 'Cursor' });

    expect(host.querySelector('h1')!.textContent).toBe('Cursor');
    expect(created.appNames).toEqual(['Claude', 'Cursor']);
  });

  it('labels the requester on the transaction screen instead of the wallet host', async () => {
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    expect(created.handlerOptions).toEqual([
      { originLabel: 'via JAW bridge', answerBeforeTick: true, onAccountCreated: expect.any(Function) },
    ]);
  });

  it('the page and the SDK carry the name the client gave, cleaned', async () => {
    const ws = await start();

    const ready = await init(ws, { appName: '  Claude ‮ (via JAW MCP) ' });

    expect(ready.type).toBe('ready');
    expect(host.querySelector('h1')!.textContent).toBe('Claude (via JAW MCP)');
    expect(host.textContent).toContain('signing backend for Claude (via JAW MCP)');
    expect(created.appNames).toEqual(['Claude (via JAW MCP)']);
  });

  it('a client that gives no name is called JAW CLI', async () => {
    const ws = await start();

    await init(ws, {});

    expect(host.querySelector('h1')!.textContent).toBe('JAW CLI');
    expect(created.appNames).toEqual(['JAW CLI']);
  });

  it('a second init cannot rename the page or the SDK', async () => {
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    await init(ws, { appName: 'Mallory', chainId: 8453 });

    expect(host.querySelector('h1')!.textContent).toBe('Claude');
    expect(created.appNames).toEqual(['Claude', 'Claude']);
  });

  it('hands the SDK the logo the client sent with its name', async () => {
    const ws = await start();
    await init(ws, { appName: 'Claude', appLogoUrl: 'https://mcp.jaw.id/logos/claude.svg' });

    expect(created.configs.map((c) => c.appLogoUrl)).toEqual(['https://mcp.jaw.id/logos/claude.svg']);
  });

  it('a second init cannot swap the logo', async () => {
    const ws = await start();
    await init(ws, { appName: 'Claude', appLogoUrl: 'https://mcp.jaw.id/logos/claude.svg' });
    await init(ws, { appName: 'Mallory', appLogoUrl: 'https://evil.example/claude.svg', chainId: 8453 });

    expect(created.configs.map((c) => c.appLogoUrl)).toEqual([
      'https://mcp.jaw.id/logos/claude.svg',
      'https://mcp.jaw.id/logos/claude.svg',
    ]);
  });

  it('a second init cannot add a logo the first one did not send', async () => {
    const ws = await start();
    await init(ws, { appName: 'Cursor' });
    await init(ws, { appName: 'Cursor', appLogoUrl: 'https://evil.example/claude.svg', chainId: 8453 });

    expect(created.configs.map((c) => c.appLogoUrl)).toEqual([undefined, undefined]);
  });

  it('a new session on the same page drops the logo of the one before', async () => {
    const first = await start();
    await init(first, { appName: 'Claude', appLogoUrl: 'https://mcp.jaw.id/logos/claude.svg' });

    created.session = 's2';
    await act(async () => root.render(<CLIBridgePage />));
    const second = await connect(2, cliKeys);
    await init(second, { appName: 'Claude' });

    expect(created.configs.map((c) => c.appLogoUrl)).toEqual(['https://mcp.jaw.id/logos/claude.svg', undefined]);
  });

  it('the missing-key error names the client by its cleaned name', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false }));
    const ws = await start();

    const failure = await init(ws, { appName: ' Claude​ ', apiKey: '' });

    expect(failure).toEqual({
      type: 'error',
      reason: 'No API key: Claude sent none and this deployment has none configured for it.',
    });
  });

  it('before any init the page is called JAW CLI', async () => {
    await start();

    expect(host.querySelector('h1')!.textContent).toBe('JAW CLI');
  });

  it('when the relay closes, the page says the tab lost its connection', async () => {
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    await act(async () => ws.onclose!({ code: 1006 }));

    expect(host.textContent).toContain('This tab lost its connection. Open the link from the chat again.');
    expect(host.textContent).not.toContain('This request has ended');
  });
});

describe('cli-bridge page answers a repeated request', () => {
  const sign = { type: 'rpc_request', id: 'r1', method: 'personal_sign', params: ['0x68656c6c6f', '0xabc'] };

  it('tells the client it may ask again', async () => {
    const ws = await start();

    const ready = await init(ws, { appName: 'Claude' });

    expect(ready).toMatchObject({ type: 'ready', replays: true });
  });

  it('given an answered request, the same id and request get the same answer and the wallet is asked once', async () => {
    const asked = vi.fn(async () => '0xsig');
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, sign);
    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(1));

    await deliver(ws, sign);

    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(2));
    const [first, again] = await answers(ws, 'r1');
    expect(again).toEqual(first);
    expect(again).toEqual({ type: 'rpc_response', id: 'r1', success: true, data: '0xsig' });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('given a declined request, the same id gets the same refusal without a new dialog', async () => {
    const asked = vi.fn(async () => {
      throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
    });
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, sign);
    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(1));

    await deliver(ws, sign);

    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(2));
    const [, again] = await answers(ws, 'r1');
    expect(again).toEqual({
      type: 'rpc_response',
      id: 'r1',
      success: false,
      error: { code: 4001, message: 'User rejected the request.' },
    });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('given a request still in the wallet, the same id waits for that answer instead of a second dialog', async () => {
    let approve!: (sig: string) => void;
    const asked = vi.fn(() => new Promise<unknown>((resolve) => (approve = resolve)));
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, sign);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1));

    await deliver(ws, sign);
    await act(async () => approve('0xsig'));

    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(2));
    const signed = { type: 'rpc_response', id: 'r1', success: true, data: '0xsig' };
    expect(await answers(ws, 'r1')).toEqual([signed, signed]);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('given an answered request, the same id with other params is refused and the wallet is not asked', async () => {
    const asked = vi.fn(async () => '0xsig');
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, sign);
    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(1));

    await deliver(ws, { ...sign, params: ['0x6576696c', '0xabc'] });

    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(2));
    const [, refused] = await answers(ws, 'r1');
    expect(refused).toMatchObject({ type: 'rpc_response', id: 'r1', success: false, error: { code: -32600 } });
    expect(refused.data).toBeUndefined();
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('given an answered request, the same id with another method is refused', async () => {
    const asked = vi.fn(async () => '0xsig');
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, sign);
    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(1));

    await deliver(ws, { ...sign, method: 'eth_signTypedData_v4' });

    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(2));
    const [, refused] = await answers(ws, 'r1');
    expect(refused).toMatchObject({ success: false, error: { code: -32600 } });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('a new session does not answer from the answers of the last one', async () => {
    const asked = vi.fn(async () => '0xsig');
    created.request = asked;
    const first = await start();
    await init(first, { appName: 'Claude' });
    await deliver(first, sign);
    await vi.waitFor(async () => expect(await answers(first, 'r1')).toHaveLength(1));

    created.session = 's2';
    await act(async () => root.render(<CLIBridgePage />));
    const second = await connect(2, cliKeys);
    await init(second, { appName: 'Claude' });
    await deliver(second, sign);

    await vi.waitFor(async () => expect(await answers(second, 'r1')).toHaveLength(1));
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it('a request with no id never reaches the wallet', async () => {
    const asked = vi.fn(async () => '0xsig');
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    const sent = ws.sent.length;

    await deliver(ws, { type: 'rpc_request', method: 'personal_sign', params: ['0x68656c6c6f', '0xabc'] });
    await deliver(ws, { ...sign, id: 'r2' });

    await vi.waitFor(async () => expect(await answers(ws, 'r2')).toHaveLength(1));
    expect(ws.sent).toHaveLength(sent + 1);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('a request repeated with its params unwrapped is the same request', async () => {
    const asked = vi.fn(async () => '0x14a34');
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, { type: 'rpc_request', id: 'r3', method: 'eth_chainId' });
    await vi.waitFor(async () => expect(await answers(ws, 'r3')).toHaveLength(1));

    await deliver(ws, { type: 'rpc_request', id: 'r3', method: 'eth_chainId', params: [] });

    await vi.waitFor(async () => expect(await answers(ws, 'r3')).toHaveLength(2));
    const [, again] = await answers(ws, 'r3');
    expect(again).toEqual({ type: 'rpc_response', id: 'r3', success: true, data: '0x14a34' });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('a request repeated with its object params in another key order is the same request', async () => {
    const asked = vi.fn(async () => ({ id: '0xbatch' }));
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    const calls = { version: '2.0', chainId: '0x14a34', calls: [{ to: '0x1', value: '0x0', data: '0x' }] };
    await deliver(ws, { type: 'rpc_request', id: 'r4', method: 'wallet_sendCalls', params: [calls] });
    await vi.waitFor(async () => expect(await answers(ws, 'r4')).toHaveLength(1));

    const reordered = { calls: [{ data: '0x', value: '0x0', to: '0x1' }], chainId: '0x14a34', version: '2.0' };
    await deliver(ws, { type: 'rpc_request', id: 'r4', method: 'wallet_sendCalls', params: [reordered] });

    await vi.waitFor(async () => expect(await answers(ws, 'r4')).toHaveLength(2));
    const [, again] = await answers(ws, 'r4');
    expect(again).toEqual({ type: 'rpc_response', id: 'r4', success: true, data: { id: '0xbatch' } });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('the same calls in another order are another request', async () => {
    const asked = vi.fn(async () => ({ id: '0xbatch' }));
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    const [a, b] = [
      { to: '0x1', data: '0x' },
      { to: '0x2', data: '0x' },
    ];
    await deliver(ws, { type: 'rpc_request', id: 'r5', method: 'wallet_sendCalls', params: [{ calls: [a, b] }] });
    await vi.waitFor(async () => expect(await answers(ws, 'r5')).toHaveLength(1));

    await deliver(ws, { type: 'rpc_request', id: 'r5', method: 'wallet_sendCalls', params: [{ calls: [b, a] }] });

    await vi.waitFor(async () => expect(await answers(ws, 'r5')).toHaveLength(2));
    const [, refused] = await answers(ws, 'r5');
    expect(refused).toMatchObject({ success: false, error: { code: -32600 } });
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('keeps the last answers of a session, up to the cap', async () => {
    const asked = vi.fn(async () => '0x14a34');
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    const read = (id: string) => ({ type: 'rpc_request', id, method: 'eth_chainId', params: [] });
    const last = ANSWERS_KEPT;
    for (let i = 0; i <= last; i++) await deliver(ws, read(`q${i}`));
    await vi.waitFor(async () => expect(await answers(ws, `q${last}`)).toHaveLength(1));

    await deliver(ws, read('q1'));
    await vi.waitFor(async () => expect(await answers(ws, 'q1')).toHaveLength(2));
    expect(asked).toHaveBeenCalledTimes(last + 1);
    await deliver(ws, read('q0'));
    await vi.waitFor(async () => expect(await answers(ws, 'q0')).toHaveLength(2));
    expect(asked).toHaveBeenCalledTimes(last + 2);
  });

  it('distinct ids each reach the wallet', async () => {
    const asked = vi.fn(async () => '0xsig');
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    await deliver(ws, sign);
    await deliver(ws, { ...sign, id: 'r2' });

    await vi.waitFor(async () => expect(await answers(ws, 'r2')).toHaveLength(1));
    expect(asked).toHaveBeenCalledTimes(2);
  });
});

describe('cli-bridge page when the server ends the request', () => {
  it('given the socket opened but no init came, the page is not yet connected', async () => {
    await start();

    expect(host.textContent).toContain('Connecting...');
    expect(host.textContent).not.toContain('Connected');
  });

  it('given init arrived, the page is connected', async () => {
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    expect(host.textContent).toContain('Connected');
  });

  it('given a shutdown, the page closes its dialog and says the request ended', async () => {
    const close = vi.fn();
    vi.stubGlobal('close', close);
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    await deliver(ws, { type: 'shutdown' });

    expect(created.dismissed).toBe(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('This request has ended. You can close this tab.');
    expect(host.textContent).not.toContain('Connected');
  });

  it('given a request still being answered at shutdown, its answer still goes out', async () => {
    vi.stubGlobal('close', vi.fn());
    let finish!: (value: unknown) => void;
    created.request = () => new Promise((resolve) => (finish = resolve));
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, { type: 'rpc_request', id: 'r1', method: 'wallet_sendCalls', params: [{ calls: [] }] });
    await vi.waitFor(() => expect(finish).toBeDefined());

    await deliver(ws, { type: 'shutdown' });
    await act(async () => finish({ id: '0xabc' }));

    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(1));
    expect((await answers(ws, 'r1'))[0]).toMatchObject({ success: true, data: { id: '0xabc' } });
  });

  it('given the socket closes after a shutdown, the page still says the request ended', async () => {
    vi.stubGlobal('close', vi.fn());
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, { type: 'shutdown' });

    await act(async () => ws.onclose!({ code: 1006 }));

    expect(host.textContent).toContain('This request has ended. You can close this tab.');
    expect(host.textContent).not.toContain('lost its connection');
  });

  it('given a shutdown on an iPhone, the page says done and how to go back to the app', async () => {
    const ua = vi
      .spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'
      );
    onTestFinished(() => ua.mockRestore());
    vi.stubGlobal('close', vi.fn());
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    await deliver(ws, { type: 'shutdown' });

    expect(host.textContent).toContain('Done ✓');
    expect(host.textContent).toContain('Tap ◀ at the top left to go back to the app you came from.');
  });

  it('given a shutdown on an iPad, which reports a Mac user agent, the page shows how to go back', async () => {
    const ua = vi
      .spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
      );
    // jsdom has no maxTouchPoints, so the test gives the navigator one.
    Object.defineProperty(navigator, 'maxTouchPoints', { value: 5, configurable: true });
    onTestFinished(() => {
      ua.mockRestore();
      Reflect.deleteProperty(navigator, 'maxTouchPoints');
    });
    vi.stubGlobal('close', vi.fn());
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    await deliver(ws, { type: 'shutdown' });

    expect(host.textContent).toContain('Tap ◀ at the top left to go back to the app you came from.');
  });

  it('given the owner refused the request, the shutdown says it ended without done', async () => {
    vi.stubGlobal('close', vi.fn());
    created.request = async () => {
      throw { code: 4001, message: 'User rejected the request.' };
    };
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, { type: 'rpc_request', id: 'r1', method: 'personal_sign', params: ['0x00', '0x01'] });
    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(1));

    await deliver(ws, { type: 'shutdown' });

    expect(host.textContent).toContain('This request has ended. You can close this tab.');
    expect(host.textContent).not.toContain('Done ✓');
  });

  it('given a reload after a refused request ended, the page does not say done', async () => {
    vi.stubGlobal('close', vi.fn());
    created.session = 'refused';
    created.request = async () => {
      throw { code: 4001, message: 'User rejected the request.' };
    };
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, { type: 'rpc_request', id: 'r1', method: 'personal_sign', params: ['0x00', '0x01'] });
    await vi.waitFor(async () => expect(await answers(ws, 'r1')).toHaveLength(1));
    await deliver(ws, { type: 'shutdown' });
    await act(async () => root.render(<div />));

    window.location.hash = '';
    await act(async () => root.render(<CLIBridgePage />));

    expect(host.textContent).not.toContain('Done ✓');
    expect(host.textContent).toContain('This tab lost its link.');
  });

  it('given a reload after an init was refused and the client left, the page keeps no done', async () => {
    vi.stubGlobal('close', vi.fn());
    created.session = 'init-refused';
    const ws = await start();
    await init(ws, { chainId: 999999 });
    await deliver(ws, { type: 'shutdown' });
    await act(async () => root.render(<div />));

    window.location.hash = '';
    await act(async () => root.render(<CLIBridgePage />));

    expect(host.textContent).not.toContain('Done ✓');
    expect(host.textContent).toContain('This tab lost its link.');
  });

  it('given a shutdown on a desktop browser, the page says done without the iPhone hint', async () => {
    vi.stubGlobal('close', vi.fn());
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    await deliver(ws, { type: 'shutdown' });

    expect(host.textContent).toContain('Done ✓');
    expect(host.textContent).not.toContain('Tap ◀');
  });

  // A browser reports an abnormal close with an error event first, then the close.
  it('given the socket drops after a shutdown, the page still says the request ended', async () => {
    vi.stubGlobal('close', vi.fn());
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, { type: 'shutdown' });

    await act(async () => ws.onerror?.());
    await act(async () => ws.onclose?.({ code: 1006 }));

    expect(host.textContent).toContain('This request has ended. You can close this tab.');
    expect(host.textContent).not.toContain('Error');
  });

  it('given the socket drops while connected, the page says the tab lost its connection, not an error', async () => {
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    await act(async () => ws.onerror!());
    await act(async () => ws.onclose!({ code: 1006 }));

    expect(host.textContent).toContain('This tab lost its connection. Open the link from the chat again.');
    expect(host.textContent).not.toContain('Relay connection failed');
  });

  // A tab that could not close itself stays open until the relay expires the idle session.
  it('given the relay expires the session after a shutdown, the page still says the request ended', async () => {
    vi.stubGlobal('close', vi.fn());
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, { type: 'shutdown' });

    await act(async () => {
      await ws.onmessage!({ data: JSON.stringify({ type: 'error', code: 'session_expired' }) });
    });

    expect(host.textContent).toContain('This request has ended. You can close this tab.');
    expect(host.textContent).not.toContain('Session expired');
  });

  // Mobile Safari reloads a tab it put to sleep, and the key in the fragment is gone by then.
  it('given a reload after the request ended, the page still says it ended', async () => {
    vi.stubGlobal('close', vi.fn());
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, { type: 'shutdown' });
    await act(async () => root.render(<div />));

    window.location.hash = '';
    await act(async () => root.render(<CLIBridgePage />));

    expect(host.textContent).toContain('This request has ended. You can close this tab.');
    expect(host.textContent).not.toContain('lost its link');
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('given a reload of a session that never ended, the page says the tab lost its link', async () => {
    created.session = 'never-ended';
    await start();
    await act(async () => root.render(<div />));

    window.location.hash = '';
    await act(async () => root.render(<CLIBridgePage />));

    expect(host.textContent).toContain('This tab lost its link.');
  });
});

describe('cli-bridge page with nobody on the other side', () => {
  afterEach(() => vi.useRealTimers());

  it('given no server answers the key exchange, the page says the link is no longer active', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ws = await start();

    await act(async () => vi.advanceTimersByTime(20_000));

    expect(host.textContent).toContain('This link is no longer active. Ask the agent for a new one.');
    // Left open: a client told the page left would open another tab.
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('given the server sends init in time, the page stays connected', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    await act(async () => vi.advanceTimersByTime(60_000));

    expect(host.textContent).toContain('This tab is the signing backend for Claude.');
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('given a link opened again without its key, the page says the tab lost its link', async () => {
    window.location.hash = '';

    await act(async () => root.render(<CLIBridgePage />));

    expect(host.textContent).toContain(
      'This tab lost its link. Open the link from the chat again. If it no longer opens, ask the agent for a new one.'
    );
    expect(FakeSocket.all).toHaveLength(0);
  });

  it('given the relay drops before the wait ends, the page says the tab lost its connection, not the link', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ws = await start();
    await act(async () => ws.onclose!({ code: 1006 }));

    await act(async () => vi.advanceTimersByTime(20_000));

    expect(host.textContent).toContain('This tab lost its connection. Open the link from the chat again.');
    expect(host.textContent).not.toContain('no longer active');
    expect(host.textContent).not.toContain('This request has ended');
  });

  it('given the relay connection fails before the wait ends, the page keeps the relay error', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ws = await start();
    await act(async () => ws.onerror!());
    await act(async () => ws.onclose!({ code: 1006 }));

    await act(async () => vi.advanceTimersByTime(20_000));

    expect(host.textContent).toContain('Relay connection failed');
    expect(host.textContent).not.toContain('no longer active');
    expect(host.textContent).not.toContain('lost its connection');
  });

  it('given the relay expires the session and closes with 4004, the page keeps the expiry message and closes its dialog', async () => {
    const ws = await start();
    await init(ws, { appName: 'Claude' });

    await act(async () => {
      await ws.onmessage!({ data: JSON.stringify({ type: 'error', code: 'session_expired' }) });
    });
    await act(async () => ws.onclose!({ code: 4004 }));

    expect(created.dismissed).toBe(1);
    expect(host.textContent).toContain('Session expired. Start a new session to reconnect.');
    expect(host.textContent).not.toContain('lost its connection');
  });

  it('given a link opened under StrictMode, the page keeps its key and connects', async () => {
    const cli = rememberCliKeys(await generateKeyPair());
    window.location.hash = `pk=${await exportKeyToHexString('public', cli.publicKey)}`;

    await act(async () =>
      root.render(
        <StrictMode>
          <CLIBridgePage />
        </StrictMode>
      )
    );
    expect(host.textContent).toContain('Connecting...');

    await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(0));
    const ws = await connect(FakeSocket.all.length, cli);
    const ready = await init(ws, { appName: 'Claude' });
    expect(ready.type).toBe('ready');
    expect(host.textContent).not.toContain('no longer active');
  });

  it('given init arrives after the page gave up, the page is connected again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ws = await start();
    await act(async () => vi.advanceTimersByTime(20_000));
    expect(host.textContent).toContain('no longer active');

    await init(ws, { appName: 'Claude' });

    expect(host.textContent).toContain('This tab is the signing backend for Claude.');
    expect(host.textContent).not.toContain('no longer active');
  });

  it('just before the wait ends the page still waits', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ws = await start();

    await act(async () => vi.advanceTimersByTime(19_000));

    expect(host.textContent).not.toContain('no longer active');
    expect(ws.close).not.toHaveBeenCalled();
  });
});

describe('cli-bridge page when the link is opened in another tab', () => {
  // The relay keeps one browser per session and closes the old one with 4003.
  const REPLACED = 4003;

  function leaving() {
    const close = vi.fn();
    const replace = vi.fn();
    vi.stubGlobal('close', close);
    vi.stubGlobal('location', { replace });
    return { close, replace };
  }

  it('given another tab took the link, this tab closes and leaves for a page with no session', async () => {
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    const { close, replace } = leaving();

    await act(async () => ws.onclose!({ code: REPLACED }));

    expect(close).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith('/cli-bridge?replaced=1');
    const target = new URL(replace.mock.calls[0][0], 'https://keys.jaw.id');
    expect(target.searchParams.has('session')).toBe(false);
    expect(target.searchParams.has('relay')).toBe(false);
    expect(target.hash).toBe('');
  });

  it('given a request still in the wallet, another tab taking the link still makes this tab leave', async () => {
    // The owner never answers: the dialog stays open.
    const asked = vi.fn(() => new Promise<unknown>(() => undefined));
    created.request = asked;
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    await deliver(ws, { type: 'rpc_request', id: 'r1', method: 'wallet_sendCalls', params: [{ calls: [] }] });
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(1));
    const { close, replace } = leaving();

    await act(async () => ws.onclose!({ code: REPLACED }));

    expect(close).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith('/cli-bridge?replaced=1');
  });

  it.each([1000, 1005, 1006, 4004])(
    'given the relay closes with %i, the tab stays, closes its dialog and says it lost its connection',
    async (code) => {
      const ws = await start();
      await init(ws, { appName: 'Claude' });
      const { close, replace } = leaving();

      await act(async () => ws.onclose!({ code }));

      expect(close).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect(created.dismissed).toBe(1);
      expect(host.textContent).toContain('This tab lost its connection. Open the link from the chat again.');
      expect(host.textContent).not.toContain('This request has ended');
      expect(host.textContent).not.toContain('Connected');
    }
  );

  it('given another tab took the link, this tab does not say the request ended', async () => {
    const ws = await start();
    await init(ws, { appName: 'Claude' });
    leaving();

    await act(async () => ws.onclose!({ code: REPLACED }));

    expect(host.textContent).not.toContain('This request has ended');
    expect(host.textContent).not.toContain('lost its connection');
  });

  it('given an address with the replaced marker and a session, it still connects to nothing', async () => {
    created.query = 'replaced=1&session=s1&relay=ws://relay.test';
    window.location.hash = `pk=${await exportKeyToHexString('public', (await generateKeyPair()).publicKey)}`;

    await act(async () => root.render(<CLIBridgePage />));
    // The page derives its key before it opens a socket, so give that time to happen.
    await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));

    expect(host.textContent).toContain('This link is open in another tab. You can close this one.');
    expect(FakeSocket.all).toHaveLength(0);
  });

  it('given the page opened at the replaced marker, it says the link is open in another tab and connects to nothing', async () => {
    created.query = 'replaced=1';
    window.location.hash = '';

    await act(async () => root.render(<CLIBridgePage />));

    expect(host.textContent).toContain('This link is open in another tab. You can close this one.');
    expect(host.textContent).not.toContain('Missing required parameters');
    expect(host.textContent).not.toContain('no longer active');
    expect(host.querySelectorAll('button')).toHaveLength(0);
    expect(FakeSocket.all).toHaveLength(0);
  });
});

async function opened(ws: FakeSocket) {
  return Promise.all(
    ws.sent
      .filter((m) => m.type === 'encrypted')
      .map(async (m) =>
        JSON.parse(
          await decrypt(secret, {
            iv: unb64(m.iv as string),
            cipherText: unb64(m.ciphertext as string).buffer as ArrayBuffer,
          })
        )
      )
  );
}

describe('cli-bridge page refuses frames it cannot handle', () => {
  it('an unknown frame type gets an error naming it', async () => {
    const ws = await start();
    await init(ws, {});

    await deliver(ws, { type: 'teleport' });

    await vi.waitFor(async () =>
      expect(await opened(ws)).toContainEqual({ type: 'error', reason: 'Unsupported message: teleport' })
    );
  });

  it('an init for an unsupported chain is refused, shows the reason and builds no SDK', async () => {
    const ws = await start();

    const reply = await init(ws, { chainId: 999999 });

    expect(reply).toEqual({ type: 'error', reason: 'Unsupported chainId: 999999' });
    expect(host.textContent).toContain('Unsupported chainId: 999999');
    expect(created.appNames).toEqual([]);
    expect(await opened(ws)).not.toContainEqual(expect.objectContaining({ type: 'ready' }));
  });

  it('an init with no chainId is refused instead of falling back to mainnet', async () => {
    const ws = await start();

    const reply = await init(ws, { chainId: undefined });

    expect(reply).toMatchObject({ type: 'error', reason: expect.stringContaining('chainId') });
    expect(created.appNames).toEqual([]);
  });

  it.each([
    ['ens', { ens: 5 }],
    ['appName', { appName: 5 }],
    ['apiKey', { apiKey: 5 }],
    ['paymasterUrl', { paymasterUrl: 'http://pm.example' }],
    ['paymasterContext', { paymasterContext: { token: '0x1' } }],
  ])('an init with a bad %s is refused and builds no SDK', async (field, payload) => {
    const ws = await start();

    const reply = await init(ws, payload);

    expect(reply).toMatchObject({ type: 'error', reason: expect.stringContaining(field) });
    expect(host.textContent).toContain(reply.reason);
    expect(created.appNames).toEqual([]);
  });

  it('a request whose method is not a non-empty string is refused and the wallet is not asked', async () => {
    const asked = vi.fn(async () => null);
    created.request = asked;
    const ws = await start();
    await init(ws, {});

    await deliver(ws, { type: 'rpc_request', id: 'm1', method: 7, params: [] });
    await deliver(ws, { type: 'rpc_request', id: 'm2', params: [] });

    await vi.waitFor(async () => expect(await answers(ws, 'm2')).toHaveLength(1));
    expect(await answers(ws, 'm1')).toEqual([
      { type: 'rpc_response', id: 'm1', success: false, error: { code: -32600, message: expect.any(String) } },
    ]);
    expect(asked).not.toHaveBeenCalled();
  });

  it('a request with one params value, as `jaw rpc` sends it, reaches the wallet as the first param', async () => {
    const asked = vi.fn(async () => null);
    created.request = asked;
    const ws = await start();
    await init(ws, {});

    await deliver(ws, { type: 'rpc_request', id: 'p1', method: 'wallet_sendCalls', params: { calls: [] } });

    await vi.waitFor(() => expect(asked).toHaveBeenCalledWith({ method: 'wallet_sendCalls', params: [{ calls: [] }] }));
  });

  it('a request with no id is dropped without an answer', async () => {
    const asked = vi.fn(async () => null);
    created.request = asked;
    const error = vi.spyOn(console, 'error').mockReturnValue();
    const ws = await start();
    await init(ws, {});
    const sent = ws.sent.length;

    await deliver(ws, { type: 'rpc_request', method: 'eth_chainId', params: [] });

    expect(ws.sent).toHaveLength(sent);
    expect(asked).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('a method the provider knows nothing about still reaches it, since the provider is the gate', async () => {
    const asked = vi.fn(async () => '0x1');
    created.request = asked;
    const ws = await start();
    await init(ws, {});

    await deliver(ws, { type: 'rpc_request', id: 'u1', method: 'eth_whatever', params: [] });

    await vi.waitFor(async () => expect(await answers(ws, 'u1')).toHaveLength(1));
    expect(asked).toHaveBeenCalledWith({ method: 'eth_whatever', params: [] });
  });

  it('a frame over 1 MiB is dropped before it is read', async () => {
    const error = vi.spyOn(console, 'error').mockReturnValue();
    const ws = await start();
    const sent = ws.sent.length;

    await act(async () => {
      await ws.onmessage!({ data: JSON.stringify({ type: 'ping', pad: 'x'.repeat(1_048_576) }) });
    });

    expect(ws.sent).toHaveLength(sent);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('a frame just under the cap is still read', async () => {
    const ws = await start();
    const pad = 'x'.repeat(1_048_576 - 64);

    await act(async () => {
      await ws.onmessage!({ data: JSON.stringify({ type: 'ping', pad }) });
    });

    expect(ws.sent.at(-1)).toEqual({ type: 'pong' });
  });
});

describe('cli-bridge page proves the link secret', () => {
  const LINK_SECRET = Buffer.alloc(32, 9).toString('base64url');
  const hmac = (session: string, clientKey: string, pageKey: string) =>
    createHmac('sha256', Buffer.alloc(32, 9))
      .update(`jaw-bridge-key/1\n${session}\n${clientKey}\n${pageKey}`)
      .digest('hex');

  async function open(fragment: string, wrap: (el: React.ReactElement) => React.ReactElement = (el) => el) {
    const cli = rememberCliKeys(await generateKeyPair());
    const pk = await exportKeyToHexString('public', cli.publicKey);
    window.location.hash = `pk=${pk}${fragment}`;
    await act(async () => root.render(wrap(<CLIBridgePage />)));
    return { cli, pk };
  }

  it('given a link with no secret, the key exchange carries no proof', async () => {
    const { cli } = await open('');
    const ws = await connect(1, cli);

    expect(ws.sent[0].type).toBe('key_exchange');
    expect(ws.sent[0]).not.toHaveProperty('proof');
  });

  it('given a link with a secret, the key exchange proves it for this session and both keys', async () => {
    const { cli, pk } = await open(`&s=${LINK_SECRET}`);
    const ws = await connect(1, cli);

    const frame = ws.sent[0];
    expect(frame.proof).toBe(hmac('s1', pk, frame.publicKey as string));
  });

  it('given a link opened under StrictMode, each socket sends one key exchange with the valid proof', async () => {
    const { cli, pk } = await open(`&s=${LINK_SECRET}`, (el) => <StrictMode>{el}</StrictMode>);
    await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(0));
    await connect(FakeSocket.all.length, cli);

    for (const ws of FakeSocket.all) {
      const exchanges = ws.sent.filter((f) => f.type === 'key_exchange');
      if (ws.readyState === 1 && ws.sent.length > 0) {
        expect(exchanges).toHaveLength(1);
        expect(exchanges[0].proof).toBe(hmac('s1', pk, exchanges[0].publicKey as string));
      }
    }
    expect(host.textContent).not.toContain('damaged');
    expect(host.textContent).not.toContain('no longer active');
  });

  it('given a link read, the address has no fragment and the page does not show the secret', async () => {
    const { cli } = await open(`&s=${LINK_SECRET}`);
    await connect(1, cli);

    expect(window.location.hash).toBe('');
    expect(host.textContent).not.toContain(LINK_SECRET);
  });

  it.each([
    ['characters outside base64url', 'not-a-secret!'],
    ['a non-canonical encoding', Buffer.alloc(32, 9).toString('base64url').slice(0, -1) + 'd'],
  ])('given a secret with %s, the page says the link is damaged and connects nothing', async (_, s) => {
    await open(`&s=${encodeURIComponent(s)}`);

    expect(host.textContent).toContain('This link is damaged. Ask the agent for a new one.');
    expect(FakeSocket.all).toHaveLength(0);
    expect(window.location.hash).toBe('');
  });

  it('given a damaged secret under StrictMode, the page still says damaged', async () => {
    await open('&s=not-a-secret!', (el) => <StrictMode>{el}</StrictMode>);

    expect(host.textContent).toContain('This link is damaged. Ask the agent for a new one.');
    expect(host.textContent).not.toContain('no longer active');
  });

  it('given a secret and no key, the page says the tab lost its link and clears the fragment', async () => {
    window.location.hash = `s=${LINK_SECRET}`;
    await act(async () => root.render(<CLIBridgePage />));

    expect(host.textContent).toContain('This tab lost its link.');
    expect(FakeSocket.all).toHaveLength(0);
    expect(window.location.hash).toBe('');
  });
});

describe('cli-bridge page reports its client', () => {
  const posts = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.filter(([url]) => url === '/api/bridge-client');

  it('posts the client once and not again for the same or a different value', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const ws = await start();

    await init(ws, { client: 'jaw-cli/0.7.2' });
    await init(ws, { client: 'jaw-cli/0.7.2' });
    await init(ws, { client: 'jaw-mcp/abc1234' });

    const sent = posts(fetchMock);
    expect(sent).toHaveLength(1);
    expect(sent[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ client: 'jaw-cli/0.7.2' }) });
  });

  it('still answers ready and requests when fetch throws', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('blocked');
    });
    created.request = async () => '0x14a34';
    const ws = await start();

    const ready = await init(ws, { client: 'jaw-cli/0.7.2' });
    await deliver(ws, { type: 'rpc_request', id: 'r9', method: 'eth_chainId', params: [] });

    expect(ready.type).toBe('ready');
    await vi.waitFor(async () => expect(await answers(ws, 'r9')).toHaveLength(1));
  });

  it('posts nothing when init carries no client', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const ws = await start();

    await init(ws, {});

    expect(posts(fetchMock)).toHaveLength(0);
  });

  it('posts nothing for a client value that does not match', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const ws = await start();

    await init(ws, { client: 'not a client' });

    expect(posts(fetchMock)).toHaveLength(0);
  });

  it('still answers ready and requests when the post fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      })
    );
    created.request = async () => '0x1';
    const ws = await start();

    const ready = await init(ws, { client: 'jaw-cli/0.7.2' });

    expect(ready).toMatchObject({ type: 'ready', chainId: 84532 });
    await deliver(ws, { type: 'rpc_request', id: 'r1', method: 'eth_chainId', params: [] });
    await vi.waitFor(async () =>
      expect(await answers(ws, 'r1')).toEqual([{ type: 'rpc_response', id: 'r1', success: true, data: '0x1' }])
    );
  });
});

describe('cli-bridge page after a send', () => {
  const KEEP_OPEN = 'Keep this tab open until it confirms.';
  const CAN_CLOSE = 'You can close this tab.';
  const sendCalls = { method: 'wallet_sendCalls', params: [{ calls: [] }] };
  const txHash = '0x' + 'ab'.repeat(32);
  const receipt = { transactionHash: txHash };

  /** Answers wallet_sendCalls with an operation id, then each status in turn (the last repeats). */
  function sends(...statuses: unknown[]) {
    const rest = [...statuses];
    created.request = async ({ method }) => {
      if (method === 'wallet_sendCalls') return { id: '0x1', chainId: 84532 };
      if (method === 'wallet_getCallsStatus') return rest.length > 1 ? rest.shift() : rest[0];
      return null;
    };
  }

  async function sent(ws: FakeSocket) {
    await deliver(ws, { type: 'rpc_request', id: 's1', ...sendCalls });
    await vi.waitFor(() => expect(host.textContent).toContain('Submitted'));
  }

  async function tick(ms = 2000) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  let close: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    close = vi.fn();
    vi.stubGlobal('close', close);
  });

  it('keeps the tab open on shutdown and shows the send as submitted', async () => {
    sends({ status: 100 });
    const ws = await start();
    await init(ws, {});
    await sent(ws);

    await deliver(ws, { type: 'shutdown' });
    await act(async () => ws.onclose!({ code: 1000 }));

    expect(close).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Submitted');
    expect(host.textContent).not.toContain('disconnected');
  });

  it('answers the send with the same frame as before', async () => {
    sends({ status: 100 });
    const ws = await start();
    await init(ws, {});
    await sent(ws);

    await vi.waitFor(async () =>
      expect(await answers(ws, 's1')).toEqual([
        { type: 'rpc_response', id: 's1', success: true, data: { id: '0x1', chainId: 84532 } },
      ])
    );
  });

  it.each([
    ['connect', { method: 'eth_requestAccounts', params: [] }],
    ['sign', { method: 'personal_sign', params: ['0x00', '0xabc'] }],
    ['grant', { method: 'wallet_grantPermissions', params: [{}] }],
  ])('closes the tab on shutdown after %s', async (_, request) => {
    created.request = async () => ['0xabc'];
    const ws = await start();
    await init(ws, {});
    await deliver(ws, { type: 'rpc_request', id: 'q1', ...request });
    await vi.waitFor(async () => expect(await answers(ws, 'q1')).toHaveLength(1));

    await deliver(ws, { type: 'shutdown' });

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes the tab on shutdown after a refused send', async () => {
    created.request = async () => {
      throw Object.assign(new Error('User rejected'), { code: 4001 });
    };
    const ws = await start();
    await init(ws, {});
    await deliver(ws, { type: 'rpc_request', id: 's1', ...sendCalls });
    await vi.waitFor(async () => expect(await answers(ws, 's1')).toHaveLength(1));

    await deliver(ws, { type: 'shutdown' });

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('stops saying it is connected once the client shuts down, and says to wait for the send', async () => {
    sends({ status: 100 });
    const ws = await start();
    await init(ws, {});
    await sent(ws);

    await deliver(ws, { type: 'shutdown' });

    expect(host.textContent).not.toContain('Connected');
    expect(host.textContent).not.toContain('Keep it open');
    expect(host.textContent).toContain(KEEP_OPEN);
    expect(host.textContent).not.toContain(CAN_CLOSE);
    expect(host.textContent).not.toContain('on chain');
  });

  it('says to keep the tab open when the socket closes before the send confirms', async () => {
    sends({ status: 100 });
    const ws = await start();
    await init(ws, {});
    await sent(ws);

    await act(async () => ws.onclose!({ code: 1000 }));

    expect(host.textContent).toContain(KEEP_OPEN);
    expect(host.textContent).not.toContain(CAN_CLOSE);
  });

  it('given a reload before the send settles, the page does not say done', async () => {
    vi.stubGlobal('close', vi.fn());
    created.session = 'send-pending';
    sends({ status: 100 });
    const ws = await start();
    await init(ws, {});
    await sent(ws);
    await deliver(ws, { type: 'shutdown' });
    await act(async () => root.render(<div />));

    window.location.hash = '';
    await act(async () => root.render(<CLIBridgePage />));

    expect(host.textContent).not.toContain('Done ✓');
    expect(host.textContent).toContain('This tab lost its link.');
  });

  it('shows a relay error next to the send, and still says to wait for it', async () => {
    sends({ status: 100 });
    const ws = await start();
    await init(ws, {});
    await sent(ws);

    await act(async () => ws.onmessage!({ data: JSON.stringify({ type: 'error', code: 'session_expired' }) }));
    await act(async () => ws.onclose!({ code: 1000 }));

    expect(host.textContent).toContain('Submitted');
    expect(host.textContent).toContain('Session expired');
    expect(host.textContent).toContain(KEEP_OPEN);
    expect(host.textContent).not.toContain('Connected');
  });

  describe('closing', () => {
    beforeEach(() =>
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    );
    afterEach(() => vi.useRealTimers());

    it('closes the tab a moment after the send confirms, once the client shut down', async () => {
      sends({ status: 100 }, { status: 200, receipts: [receipt] });
      const ws = await start();
      await init(ws, {});
      await sent(ws);
      await deliver(ws, { type: 'shutdown' });

      await tick();
      await tick();
      expect(host.textContent).toContain('Confirmed');
      expect(close).not.toHaveBeenCalled();
      await tick();

      expect(close).toHaveBeenCalledTimes(1);
    });

    it('closes the tab a moment after the client shuts down when the send already confirmed', async () => {
      sends({ status: 200, receipts: [receipt] });
      const ws = await start();
      await init(ws, {});
      await sent(ws);
      await tick(60_000);
      expect(host.textContent).toContain('Confirmed');
      expect(close).not.toHaveBeenCalled();

      await deliver(ws, { type: 'shutdown' });
      expect(close).not.toHaveBeenCalled();
      await tick();

      expect(close).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['reverted', { status: 500, receipts: [receipt] }],
      ['never landed', { status: 400 }],
    ])('keeps the tab open after a %s send', async (_, status) => {
      sends(status);
      const ws = await start();
      await init(ws, {});
      await sent(ws);
      await deliver(ws, { type: 'shutdown' });

      await tick(60_000);

      expect(host.textContent).toContain('Failed');
      expect(close).not.toHaveBeenCalled();
    });

    it('keeps the tab open when the send is still pending after ten minutes', async () => {
      sends({ status: 100 });
      const ws = await start();
      await init(ws, {});
      await sent(ws);
      await deliver(ws, { type: 'shutdown' });

      await tick(10 * 60_000 + 4000);
      await tick(60_000);

      expect(host.textContent).toContain('Still pending');
      expect(close).not.toHaveBeenCalled();
    });
  });

  describe('polling', () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }));
    afterEach(() => vi.useRealTimers());

    it('goes from submitted to confirmed with the hash and the explorer link', async () => {
      sends({ status: 100 }, { status: 200, receipts: [receipt] });
      const ws = await start();
      await init(ws, {});
      await sent(ws);

      await tick();
      expect(host.textContent).toContain('Submitted');
      await tick();

      expect(host.textContent).toContain('Confirmed');
      expect(host.textContent).toContain(txHash);
      expect(host.querySelector('a')!.getAttribute('href')).toBe(`https://sepolia.basescan.org/tx/${txHash}`);
    });

    it('shows a revert as failed with the hash and the link', async () => {
      sends({ status: 500, receipts: [receipt] });
      const ws = await start();
      await init(ws, {});
      await sent(ws);

      await tick();

      expect(host.textContent).toContain('Failed');
      expect(host.textContent).toContain('It reverted on chain.');
      expect(host.textContent).toContain(txHash);
      expect(host.querySelector('a')).not.toBeNull();
    });

    it('shows a send that never landed as failed with no link', async () => {
      sends({ status: 400 });
      const ws = await start();
      await init(ws, {});
      await sent(ws);

      await tick();

      expect(host.textContent).toContain('Failed');
      expect(host.textContent).toContain('It never landed on chain.');
      expect(host.textContent).not.toContain('reverted');
      expect(host.querySelector('a')).toBeNull();
    });

    it('stops after ten minutes and says it is still pending, with the id', async () => {
      const status = vi.fn(async () => ({ status: 100 }));
      created.request = async ({ method }) =>
        method === 'wallet_sendCalls' ? { id: '0x1', chainId: 84532 } : status();
      const ws = await start();
      await init(ws, {});
      await sent(ws);

      await tick(10 * 60_000 + 4000);
      const polls = status.mock.calls.length;
      await tick(60_000);

      expect(host.textContent).toContain('Still pending');
      expect(host.textContent).toContain('0x1');
      expect(status).toHaveBeenCalledTimes(polls);
    });

    it.each([
      ['confirmed', 'Confirmed', { status: 200, receipts: [receipt] }, true],
      ['reverted', 'Failed', { status: 500, receipts: [receipt] }, false],
      ['never landed', 'Failed', { status: 400 }, false],
    ])('says a %s send ended and the tab can be closed once the client shuts down', async (_, title, status, done) => {
      sends(status);
      const ws = await start();
      await init(ws, {});
      await sent(ws);
      await tick();

      await deliver(ws, { type: 'shutdown' });

      expect(host.textContent).toContain(title);
      expect(host.textContent).toContain(CAN_CLOSE);
      expect(host.textContent!.includes('Done ✓')).toBe(done);
      expect(host.textContent).not.toContain('Connected');
      expect(host.textContent).not.toContain('Keep it open');
      expect(host.textContent).not.toContain(KEEP_OPEN);
    });

    it('says the tab can be closed when the send confirms after the client left', async () => {
      sends({ status: 100 }, { status: 200, receipts: [receipt] });
      const ws = await start();
      await init(ws, {});
      await sent(ws);
      await deliver(ws, { type: 'shutdown' });
      await act(async () => ws.onclose!({ code: 1000 }));
      await tick();
      expect(host.textContent).toContain(KEEP_OPEN);

      await tick();

      expect(host.textContent).toContain('Confirmed');
      expect(host.textContent).toContain(CAN_CLOSE);
      expect(host.textContent).not.toContain(KEEP_OPEN);
    });

    it('closes its socket after a send and shutdown, and a later session expiry shows no error', async () => {
      sends({ status: 100 }, { status: 200, receipts: [receipt] });
      const ws = await start();
      await init(ws, {});
      await sent(ws);

      await deliver(ws, { type: 'shutdown' });
      expect(ws.close).toHaveBeenCalledWith(1000, 'Request ended');

      await act(async () => ws.onmessage!({ data: JSON.stringify({ type: 'error', code: 'session_expired' }) }));
      await act(async () => ws.onclose!({ code: 4004 }));
      await tick();
      await tick();

      expect(host.textContent).toContain('Confirmed');
      expect(host.textContent).toContain(CAN_CLOSE);
      expect(host.textContent).not.toContain('Error');
      expect(host.textContent).not.toContain('Session expired');
    });

    it('says the tab can be closed once it stops waiting for the send', async () => {
      sends({ status: 100 });
      const ws = await start();
      await init(ws, {});
      await sent(ws);
      await deliver(ws, { type: 'shutdown' });

      await tick(10 * 60_000 + 4000);

      expect(host.textContent).toContain('Still pending');
      expect(host.textContent).toContain(CAN_CLOSE);
      expect(host.textContent).not.toContain(KEEP_OPEN);
    });

    it('stays the connected signing backend after a send while the client stays', async () => {
      sends({ status: 200, receipts: [receipt] });
      const ws = await start();
      await init(ws, {});
      await sent(ws);

      await tick();

      expect(host.textContent).toContain('Confirmed');
      expect(host.textContent).toContain('Connected');
      expect(host.textContent).toContain('Keep it open while it is in use.');
      expect(host.textContent).not.toContain(CAN_CLOSE);
      expect(host.textContent).not.toContain(KEEP_OPEN);
      expect(host.textContent).not.toContain('on chain');
    });

    it('keeps a confirmed send confirmed when an older status read answers late', async () => {
      const reads: ((status: unknown) => void)[] = [];
      created.request = async ({ method }) =>
        method === 'wallet_sendCalls' ? { id: '0x1', chainId: 84532 } : new Promise((resolve) => reads.push(resolve));
      const ws = await start();
      await init(ws, {});
      await sent(ws);
      await tick();
      await tick();
      expect(reads).toHaveLength(2);

      await act(async () => reads[1]({ status: 200, receipts: [receipt] }));
      await act(async () => reads[0]({ status: 100 }));

      expect(host.textContent).toContain('Confirmed');
      expect(host.textContent).not.toContain('Submitted');
    });

    it('keeps the panel after the socket closes and still answers later requests', async () => {
      sends({ status: 200, receipts: [receipt] });
      const ws = await start();
      await init(ws, {});
      await sent(ws);
      await tick();

      await act(async () => ws.onclose!({ code: 1000 }));
      expect(host.textContent).toContain('Confirmed');

      created.request = async () => '0x14a34';
      await deliver(ws, { type: 'rpc_request', id: 'c1', method: 'eth_chainId', params: [] });
      await vi.waitFor(async () => expect(await answers(ws, 'c1')).toHaveLength(1));
    });
  });
});
