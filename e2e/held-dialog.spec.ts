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
  // Picking the account is the whole sign-in here: there is no Connect step as in the keys dialog.
  await keys.account(dapp.page).click();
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

/** Where the card is the moment the dApp is answered, and whether it is in the top layer. */
async function watchCardOnTheAnswer(page: Page) {
  await page.evaluate((selector) => {
    const observer = new MutationObserver(() => {
      const answered = Array.from(document.querySelectorAll('body *')).some(
        (el) => !el.children.length && /^OK · \d+ms$/.test(el.textContent ?? '')
      );
      if (!answered) return;
      observer.disconnect();
      const container = document.querySelector(selector);
      const card = container?.querySelector('[data-slot="dialog-content"]')?.getBoundingClientRect();
      (window as { jawCard?: unknown }).jawCard = {
        topLayer: container?.matches(':popover-open') ?? false,
        offCentre: card ? Math.abs(card.top + card.height / 2 - window.innerHeight / 2) : null,
      };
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

// A native modal is in the top layer, above any z-index, and a transformed body is what fixed
// elements outside the top layer are laid out against.
test('the success tick is in view over a native modal and a transformed page', async ({ dapp, passkey }) => {
  const { page } = dapp;
  await openAppSpecific(dapp, passkey);
  await dapp.select('Signing', 'personal_sign');
  await page.evaluate(() => {
    document.body.style.transform = 'translateZ(0)';
    document.body.style.height = '4000px';
    const modal = document.createElement('dialog');
    modal.textContent = 'dApp modal';
    document.body.append(modal);
    modal.showModal();
  });
  // From script: the page behind the dApp's modal takes no real click.
  await page
    .getByText('Execute', { exact: true })
    .last()
    .evaluate((el) => (el.closest('button') as HTMLButtonElement).click());
  const sign = page.locator(CONTAINER).getByRole('button', { name: 'Sign', exact: true });
  await expect(sign).toBeEnabled({ timeout: SETTLES });
  await watchCardOnTheAnswer(page);
  await sign.click();

  const card = () =>
    page.evaluate(() => (window as { jawCard?: { topLayer: boolean; offCentre: number } }).jawCard ?? null);
  await expect.poll(card, { timeout: SETTLES }).not.toBeNull();
  expect((await card())?.topLayer).toBe(true);
  expect((await card())?.offCentre).toBeLessThan(5);
});
