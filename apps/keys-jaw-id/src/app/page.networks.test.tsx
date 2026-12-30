// @vitest-environment jsdom
// An app sends an encrypted wallet_sendCalls to the real page, up to the passkey prompt.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  decryptContent,
  deriveSharedSecret,
  encryptContent,
  exportKeyToHexString,
  generateKeyPair,
  importKeyFromHexString,
  type RPCRequest,
  type RPCResponse,
} from '@jaw.id/core';
import { sessionManager } from '../lib/session-manager';
import { refusingAccount } from '../testing/refusing-account';
import Page from './page';

const APP = 'https://app.example';
const TO = '0x2222222222222222222222222222222222222222';
const BASE = { id: 8453, rpcUrl: 'https://rpc.example/?api-key=k' };

let root: Root;
const opener = { postMessage: vi.fn() };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.clear();
  document.body.innerHTML = '';
  opener.postMessage.mockClear();
  Object.defineProperty(window, 'opener', { configurable: true, value: opener });
  vi.spyOn(window, 'close').mockImplementation(() => undefined);
  for (const level of ['log', 'warn', 'debug', 'error'] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.restoreAllMocks();
});

function post(data: unknown) {
  const event = new MessageEvent('message', { data, origin: APP });
  Object.defineProperty(event, 'source', { value: opener });
  return act(async () => void window.dispatchEvent(event));
}

/** Renders what is pending between checks, which one act around the whole wait would hold back. */
const until = (check: () => unknown) =>
  vi.waitFor(
    async () => {
      await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
      expect(await check()).toBeTruthy();
    },
    { timeout: 4000 }
  );

const confirmButton = () =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Confirm' && !b.disabled);

/** Sends the calls from a connected app. Returns the passkey prompt and a reader of the app's answer. */
async function sendCalls(envelope: object) {
  const { account, prompt } = await refusingAccount();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = () => undefined;
      unobserve = () => undefined;
      disconnect = () => undefined;
    }
  );

  const keys = await generateKeyPair();
  const sender = await exportKeyToHexString('public', keys.publicKey);
  const session = await sessionManager.createSession({
    origin: APP,
    peerPublicKey: sender,
    account: {
      address: account.address,
      credentialId: 'refusing-credential',
      username: 'me',
      publicKey: `0x04${'11'.repeat(64)}`,
    },
  });
  const secret = await deriveSharedSecret(
    keys.privateKey,
    await importKeyFromHexString('public', session.popupPublicKey)
  );

  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <Page />
      </QueryClientProvider>
    )
  );
  await post({
    id: 'config',
    data: {
      version: '1',
      metadata: { appName: 'Shop', appLogoUrl: '', defaultChainId: BASE.id },
      preference: {},
      apiKey: 'k',
    },
  });
  const request = {
    action: {
      method: 'wallet_sendCalls',
      params: [
        {
          version: '2.0.0',
          calls: [{ to: TO, value: '0x1' }],
          capabilities: { paymasterService: { url: 'https://paymaster.example' } },
          ...envelope,
        },
      ],
    },
    chain: BASE,
  } as RPCRequest;
  const encrypted = await encryptContent(request, secret);
  await post({ id: 'request', correlationId: 'c', sender, content: { encrypted }, timestamp: new Date() });

  const answer = async () => {
    const reply = opener.postMessage.mock.calls.map(([message]) => message).find((m) => m.requestId === 'request');
    return reply && (await decryptContent<RPCResponse>(reply.content.encrypted, secret)).result;
  };
  return { prompt, answer };
}

it.each([
  ['another network', '0x89', 'wallet_sendCalls is for Polygon but the request is on Base'],
  ['another network as a number', 137, 'wallet_sendCalls is for Polygon but the request is on Base'],
  ['no valid network', 'base', 'wallet_sendCalls has an invalid chainId and the request is on Base'],
])('refuses calls for %s before any screen', async (_name, chainId, message) => {
  const { prompt, answer } = await sendCalls({ chainId });

  await until(async () => confirmButton() ?? (await answer()));
  await act(async () => confirmButton()?.click());

  expect(await answer()).toEqual({ error: { code: -32602, message } });
  expect(document.body.textContent).not.toContain('Confirm');
  expect(prompt).not.toHaveBeenCalled();
});

it.each([
  ['the same network', { chainId: '0x2105' }],
  ['no network', {}],
])('opens the screen and asks for the passkey with %s', async (_name, envelope) => {
  const { prompt } = await sendCalls(envelope);

  await until(confirmButton);
  await act(async () => confirmButton()?.click());

  await until(() => prompt.mock.calls.length);
});
