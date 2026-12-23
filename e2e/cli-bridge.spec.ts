import { once } from 'node:events';
import { expect, test, type Page } from '@playwright/test';
import { WebSocketServer } from 'ws';

import { openBridge } from './bridge';
import { Network } from './fixtures';
import { HTTPS } from './urls';

/**
 * The /cli-bridge page in WebKit on an iPhone, against a stand-in for the relay
 * and the CLI behind it. iOS ignores window.close() on a tab another app
 * opened, so the tab outlives the request, and the page has to keep saying the
 * request ended when the phone later drops its socket or reloads it.
 */

test.skip(HTTPS, 'the stand-in relay serves plain ws, not wss');

let relay: WebSocketServer;

test.beforeEach(async ({ context }) => {
  await new Network().install(context);
  relay = new WebSocketServer({ port: 0 });
  await once(relay, 'listening');
});

test.afterEach(() => {
  relay.clients.forEach((ws) => ws.terminate());
  relay.close();
});

const card = (page: Page) => page.getByRole('heading', { level: 1 }).locator('..');

test('a request that ended stays done when the phone drops the socket', async ({ page }) => {
  const bridge = await openBridge(page, relay);
  await bridge.shutdown();
  await expect(card(page)).toContainText('This request has ended');

  await bridge.drop();
  // Working means nothing changes on screen, so give an error time to show.
  await page.waitForTimeout(500);
  await expect(card(page)).toContainText('Done ✓');
  await expect(card(page)).toContainText('Tap ◀ at the top left to go back to the app you came from.');
  await expect(card(page)).not.toContainText('Relay connection failed');
  await expect(card(page)).not.toContainText('Error');
});

test('a request that ended stays done when Safari reloads the tab', async ({ page }) => {
  const bridge = await openBridge(page, relay);
  await bridge.shutdown();
  await expect(card(page)).toContainText('This request has ended');
  expect(new URL(page.url()).hash).toBe('');

  await page.reload();
  await expect(card(page)).toContainText('Done ✓');
  await expect(card(page)).not.toContainText('lost its link');
});

test('a socket dropped before the request ended reads as a lost connection', async ({ page }) => {
  const bridge = await openBridge(page, relay);
  await bridge.drop();
  await expect(card(page)).toContainText('This tab lost its connection');
  await expect(card(page)).not.toContainText('Relay connection failed');
});
