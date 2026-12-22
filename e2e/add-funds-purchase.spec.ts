import { once } from 'node:events';
import type { Page } from '@playwright/test';
import { WebSocketServer } from 'ws';

import { openBridge } from './bridge';
import { expect, HTTPS, test } from './fixtures';

/**
 * A link opened again while a purchase runs starts a page that knows nothing of
 * the first one. Both tabs share the browser's storage, and that is all that
 * keeps the owner from paying twice, so it is tested with two real tabs.
 */

test.skip(HTTPS, 'the stand-in relay serves plain ws, not wss');

let relay: WebSocketServer;
test.beforeEach(async () => {
  relay = new WebSocketServer({ port: 0 });
  await once(relay, 'listening');
});
test.afterEach(() => {
  relay.clients.forEach((ws) => ws.terminate());
  relay.close();
});

test('a second tab follows the purchase the first one started, and never sells another', async ({
  page,
  context,
  passkey,
}) => {
  let status = 'LINK_ISSUED';
  let made = 0;
  let onrampUrl = '';
  await context.route('**/availability?*', (route) => {
    onrampUrl = route.request().url().split('/availability')[0];
    return route.fulfill({
      json: { result: { data: { available: true } } },
      headers: { 'access-control-allow-origin': '*' },
    });
  });
  await context.route('**/api/onramp/orders', (route) => {
    made++;
    return route.fulfill({
      json: { orderId: `o${made}`, openUrl: `${onrampUrl}/open/token`, expiresAt: '2100-01-01T00:00:00Z' },
    });
  });
  await context.route('**/api/onramp/orders/*', (route) => route.fulfill({ json: { status, attempts: 1 } }));

  const open = async (tab: Page) => {
    // The payment tab would cover the page and pause it, so it is a stand-in here.
    await tab.addInitScript(() => {
      const ignore = () => undefined;
      window.open = () => ({ closed: false, location: { replace: ignore }, close: ignore }) as unknown as Window;
    });
    return openBridge(tab, relay, { client: 'jaw-mcp/e2e', chainId: 8453 });
  };
  const says = (tab: Page, line: RegExp) =>
    expect(tab.getByRole('status').filter({ hasText: line })).toBeVisible({ timeout: 15_000 });

  const first = await open(page);
  await first.request('eth_requestAccounts');
  await page.getByText('e2e', { exact: true }).click();
  expect(await first.answer()).toMatchObject({ success: true, data: [passkey.account] });
  await first.request('wallet_addFunds');
  await page.getByRole('button', { name: 'Buy crypto' }).click();
  await says(page, /^Finish paying/);

  // Already signed in: the tabs share the session too.
  const other = await context.newPage();
  const second = await open(other);
  await second.request('wallet_addFunds');
  await says(other, /^Finish paying/);
  await other.getByRole('button', { name: 'Buy crypto' }).click();
  await says(other, /^Finish paying/);

  status = 'PROCESSING';
  await says(other, /^Payment received/);
  await expect(other.getByRole('button', { name: 'Buy crypto' })).toBeDisabled();
  expect(made).toBe(1);
});
