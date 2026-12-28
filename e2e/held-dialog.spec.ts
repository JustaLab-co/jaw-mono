import type { Page } from '@playwright/test';

import { expect, keys, test, type Dapp, type Passkey } from './fixtures';

/**
 * App-specific mode, after the dApp has its answer. The SDK dialog stays up for
 * a moment to show its success tick, and by then the page belongs to the dApp
 * again. Only a browser has the native modal's inertness and focus return.
 * It signs a message, which needs no chain: a transaction holds its tick the
 * same way.
 */

const SETTLES = 15_000;
const CONTAINER = '[data-jaw-modal-container]';

async function openAppSpecific(dapp: Dapp, passkey: Passkey) {
  await dapp.page.evaluate(
    ({ credentialId, publicKey }) =>
      localStorage.setItem(
        'jaw:passkey:accounts',
        JSON.stringify([
          { credentialId, publicKey, username: 'e2e', creationDate: new Date().toISOString(), isImported: false },
        ])
      ),
    { credentialId: passkey.credentialId, publicKey: passkey.publicKey }
  );
  await dapp.page.goto('/core?mode=app-specific');
  await dapp.executeWithoutDialog();
  await keys.account(dapp.page).click();
  await dapp.page.locator(CONTAINER).getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
  await expect(dapp.page.locator(CONTAINER)).toHaveCount(0);
}

/** The dApp focuses an input and locks the body, as a modal of its own would, once it is answered. */
async function actOnTheAnswer(page: Page) {
  await page.evaluate((container) => {
    const input = document.createElement('input');
    input.id = 'dapp-input';
    document.body.append(input);
    const seen = window as { jawHeldOnAnswer?: boolean };
    const observer = new MutationObserver(() => {
      const answered = Array.from(document.querySelectorAll('body *')).some(
        (el) => !el.children.length && /^OK · \d+ms$/.test(el.textContent ?? '')
      );
      if (!answered) return;
      observer.disconnect();
      seen.jawHeldOnAnswer = !!document.querySelector(container);
      input.focus();
      document.body.style.pointerEvents = 'none';
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }, CONTAINER);
}

test('what the dApp does on the answer outlives the success tick', async ({ dapp, passkey }) => {
  const { page } = dapp;
  await openAppSpecific(dapp, passkey);
  await dapp.select('Signing', 'personal_sign');
  await dapp.executeWithoutDialog();
  const sign = page.locator(CONTAINER).getByRole('button', { name: 'Sign', exact: true });
  await expect(sign).toBeEnabled({ timeout: SETTLES });
  await expect(dapp.result()).toHaveCount(0);
  await actOnTheAnswer(page);
  await sign.click();

  await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
  await expect(page.locator(CONTAINER)).toHaveCount(0);
  // Otherwise the dApp acted after the dialog was gone, and this proved nothing.
  expect(await page.evaluate(() => (window as { jawHeldOnAnswer?: boolean }).jawHeldOnAnswer)).toBe(true);

  await page.keyboard.type('hello');
  await expect(page.locator('#dapp-input')).toHaveValue('hello');
  expect(await page.evaluate(() => document.body.style.pointerEvents)).toBe('none');
});
