import { once } from 'node:events';
import { WebSocketServer } from 'ws';

import { openBridge } from './bridge';
import { expect, HTTPS, test } from './fixtures';

/**
 * The add funds card has a height cap, and the buy button, its status line and
 * the network row all take from it. The address is what a sender checks before
 * paying, so it has to be in view without a scroll on every screen. Only a real
 * browser lays the card out, which is why this is not a unit test.
 */

test.skip(HTTPS, 'the stand-in relay serves plain ws, not wss');
// Tall enough that the card's 550px cap applies, not its share of the window.
test.use({ viewport: { width: 480, height: 640 } });

const NAME = 'alice.eth';
const BASE = '0x2105';
const COIN_TYPES: Record<string, number> = { '1': 60, '8453': 0x80000000 + 8453 };

let relay: WebSocketServer;
test.beforeEach(async () => {
  relay = new WebSocketServer({ port: 0 });
  await once(relay, 'listening');
});
test.afterEach(() => {
  relay.clients.forEach((ws) => ws.terminate());
  relay.close();
});

const REQUESTS = {
  'nothing named': [],
  'a named token and network': [{ chainId: BASE, token: 'USDC' }],
};
const OUTCOMES = [
  { status: 'LINK_ISSUED', line: /^Finish paying/, button: 'Buy crypto' },
  { status: 'PROCESSING', line: /^Payment received/, button: 'Buy crypto' },
  { status: 'FAILED', line: /^Payment declined/, button: 'Try again' },
  { status: 'COMPLETED', line: /^Purchase complete/, button: 'Buy again' },
  // Two lines of status, once a payment is pending past its link.
  { status: 'PENDING', line: /^Waiting for your payment/, button: 'Start a new purchase', expired: true },
  // The tallest screen: a link to the payment page sits under the status line.
  { status: 'LINK_ISSUED', line: /^Finish paying/, button: 'Buy crypto', blocked: true },
];

for (const [named, params] of Object.entries(REQUESTS)) {
  test(`the address is in view on every screen with ${named}`, async ({ page, context, passkey }) => {
    let status = '';
    let expiresAt = '';
    // A name adds a row above the address, so the card is measured with one.
    await context.route('**/ens/v2/reverse?*', (route) => {
      const data = new URL(route.request().url()).searchParams.getAll('address').map((asked) => {
        const [address, chainId] = asked.split('@eip155:');
        return { address, name: NAME, coinType: COIN_TYPES[chainId] ?? null, records: null };
      });
      return route.fulfill({ json: { result: { data } }, headers: { 'access-control-allow-origin': '*' } });
    });
    await context.route('**/availability?*', (route) =>
      route.fulfill({
        json: { result: { data: { available: true } } },
        headers: { 'access-control-allow-origin': '*' },
      })
    );
    await context.route('**/api/onramp/orders', (route) =>
      route.fulfill({ json: { orderId: 'o1', openUrl: 'https://pay.test/', expiresAt } })
    );
    await context.route('**/api/onramp/orders/*', (route) => route.fulfill({ json: { status, attempts: 1 } }));
    // The payment tab would cover the page and pause it, so it is a stand-in here.
    await page.addInitScript(() => {
      const w = window as unknown as { blockTab: boolean };
      const ignore = () => undefined;
      window.open = () =>
        w.blockTab ? null : ({ closed: false, location: { replace: ignore }, close: ignore } as unknown as Window);
    });

    const bridge = await openBridge(page, relay, { client: 'jaw-mcp/e2e', chainId: 8453 });
    await bridge.request('eth_requestAccounts');
    // The account goes by its name once that resolves.
    await page.getByText(NAME, { exact: true }).click();
    await bridge.answer();

    const address = page.getByText(new RegExp(`^${passkey.account}$`, 'i'));
    const inView = async () => {
      await expect(page.getByText(NAME)).toBeVisible();
      // ratio 1: every pixel of it, with nothing scrolled.
      await expect(address).toBeInViewport({ ratio: 1 });
    };

    for (const outcome of OUTCOMES) {
      ({ status } = outcome);
      expiresAt = new Date(Date.now() + (outcome.expired ? -60_000 : 3_600_000)).toISOString();
      // Each outcome is a purchase of its own, and the last one is remembered.
      await page.evaluate(() =>
        Object.keys(localStorage)
          .filter((key) => key.startsWith('jaw-onramp-order:'))
          .forEach((key) => localStorage.removeItem(key))
      );
      const blocked = !!outcome.blocked;
      await page.evaluate((b) => Object.assign(window, { blockTab: b }), blocked);
      await bridge.request('wallet_addFunds', params);
      await test.step('before buying', async () => {
        await expect(page.getByRole('button', { name: 'Buy crypto' })).toBeVisible();
        await inView();
      });
      await test.step(`${outcome.status}${blocked ? ', tab blocked' : ''}`, async () => {
        await page.getByRole('button', { name: 'Buy crypto' }).click();
        await expect(page.getByRole('status').filter({ hasText: outcome.line })).toBeVisible();
        await expect(page.getByRole('button', { name: outcome.button })).toBeVisible();
        if (blocked) await expect(page.getByRole('link', { name: 'Open the payment page' })).toBeVisible();
        await inView();
      });
      await page.getByRole('button', { name: 'Done' }).click();
      await bridge.answer();
    }
  });
}
