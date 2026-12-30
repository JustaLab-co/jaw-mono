import { once } from 'node:events';
import { WebSocketServer } from 'ws';

import { openBridge } from './bridge';
import { expect, test } from './fixtures';

/**
 * An app asks for an Across deposit that leaves Base for Sepolia, which no bridge completes. The
 * account has no funds, and nothing is signed or sent.
 */

const SPOKE_POOL = '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64';
// deposit() of 32-byte words: USDC on Base for USDC on Sepolia, chain 11155111 (0xaa36a7).
const DEPOSIT = [
  '0xad5425c6',
  '0000000000000000000000006ca44a56b06869530c953dfa7868973be1456769',
  '0000000000000000000000006ca44a56b06869530c953dfa7868973be1456769',
  '000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  '0000000000000000000000001c7d4b196cb0c7b01d743fbc6116a902379c7238',
  '0000000000000000000000000000000000000000000000000000000000989680',
  '0000000000000000000000000000000000000000000000000000000000987046',
  '0000000000000000000000000000000000000000000000000000000000aa36a7',
  '000000000000000000000000fd03abcadaf3f930fa4e37eb2f6ea3a44a41b7f0',
  '000000000000000000000000000000000000000000000000000000006ada128f',
  '000000000000000000000000000000000000000000000000000000006ada2eaf',
  '0000000000000000000000000000000000000000000000000000000000000003',
  '0000000000000000000000000000000000000000000000000000000000000180',
  '0000000000000000000000000000000000000000000000000000000000000000',
  '73c0de',
].join('');
const REASON = 'This bridge mixes a real network and a test network: Base and Sepolia. Use networks of the same kind.';

let relay: WebSocketServer;
test.beforeEach(async () => {
  relay = new WebSocketServer({ port: 0 });
  await once(relay, 'listening');
});
test.afterEach(() => {
  relay.clients.forEach((ws) => ws.terminate());
  relay.close();
});

test('a bridge from Base to Sepolia cannot be confirmed, and closing it tells the app why', async ({
  page,
  passkey,
}) => {
  const bridge = await openBridge(page, relay, { chainId: 8453 });
  await bridge.request('eth_requestAccounts');
  await page.getByText('e2e', { exact: true }).click();
  expect(await bridge.answer()).toMatchObject({ success: true, data: [passkey.account] });
  await bridge.request('wallet_sendCalls', [
    {
      version: '1.0',
      chainId: '0x2105',
      atomicRequired: true,
      calls: [{ to: SPOKE_POOL, data: DEPOSIT, value: '0x0' }],
    },
  ]);

  await expect(page.getByText(REASON)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: /Confirm|Estimating|Insufficient/ })).toBeDisabled();
  await page.getByText('Cancel', { exact: true }).click();
  expect(await bridge.answer()).toMatchObject({ error: { code: -32602, message: REASON } });
});
