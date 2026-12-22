import { randomUUID } from 'node:crypto';
import { on } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, type Page } from '@playwright/test';
import type { WebSocket, WebSocketServer } from 'ws';

import { KEYS_URL } from './urls';

// The wire format the CLI speaks: ECDH P-256 keys as SPKI hex, and frames in
// AES-256-GCM with base64 fields.
const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
const encode = (data: ArrayBuffer | Uint8Array, as: 'hex' | 'base64') => Buffer.from(new Uint8Array(data)).toString(as);
const decode = (text: string, as: 'hex' | 'base64') => new Uint8Array(Buffer.from(text, as));

/** Opens the link the CLI prints and plays the CLI until the page is ready. */
export async function openBridge(page: Page, relay: WebSocketServer, init: object = {}) {
  const cli = await crypto.subtle.generateKey(ECDH, true, ['deriveKey']);
  const pk = encode(await crypto.subtle.exportKey('spki', cli.publicKey), 'hex');
  const relayUrl = `ws://localhost:${(relay.address() as AddressInfo).port}`;
  // Buffers frames from the moment the page connects, which can be before
  // goto returns.
  const connected = new Promise<[WebSocket, ReturnType<typeof on>]>((resolve) =>
    relay.once('connection', (ws) => resolve([ws, on(ws, 'message')]))
  );
  const pageSocket = page.waitForEvent('websocket', (socket) => socket.url().startsWith(relayUrl));
  await page.goto(`${KEYS_URL}/cli-bridge?session=${randomUUID()}&relay=${encodeURIComponent(relayUrl)}#pk=${pk}`);

  const [ws, frames] = await connected;
  const receive = async () => JSON.parse(String((await frames.next()).value[0]));
  const { publicKey } = await receive();
  const pageKey = await crypto.subtle.importKey('spki', decode(publicKey, 'hex'), ECDH, false, []);
  const secret = await crypto.subtle.deriveKey(
    { name: 'ECDH', public: pageKey },
    cli.privateKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  const send = async (frame: object) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new TextEncoder().encode(JSON.stringify(frame));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, secret, plain);
    ws.send(JSON.stringify({ type: 'encrypted', iv: encode(iv, 'base64'), ciphertext: encode(ciphertext, 'base64') }));
  };

  await send({ type: 'init', chainId: 84532, apiKey: 'k', appName: 'Claude', ...init });
  const answer = async () => {
    const { iv, ciphertext } = await receive();
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: decode(iv, 'base64') },
      secret,
      decode(ciphertext, 'base64')
    );
    return JSON.parse(new TextDecoder().decode(plain));
  };
  expect(await answer()).toMatchObject({ type: 'ready' });

  const socket = await pageSocket;
  return {
    request: (method: string, params: unknown[] = []) =>
      send({ type: 'rpc_request', id: randomUUID(), method, params }),
    answer,
    shutdown: () => send({ type: 'shutdown' }),
    // No close frame, as when iOS drops the socket of a tab in the
    // background, so the page sees code 1006.
    drop: async () => {
      const closed = new Promise((resolve) => socket.once('close', resolve));
      ws.terminate();
      await closed;
    },
  };
}
