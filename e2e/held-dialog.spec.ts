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

interface Card {
  topLayer: boolean;
  /** Pixels between the middle of the card and the middle of the viewport. */
  offCentre: number;
  /** Whether a click on the middle of the card lands on it. A hidden or inert card is not hit. */
  hit: boolean;
}

/** What the dApp does with its own native modal once it is answered. */
type OnAnswer = 'keeps' | 'closes' | 'removes';

/** Where the card is once the dApp is answered and has acted on it, and whether it is on top. */
async function watchCardOnTheAnswer(page: Page, onAnswer: OnAnswer) {
  await page.evaluate(
    ({ selector, onAnswer }) => {
      const observer = new MutationObserver(() => {
        const answered = Array.from(document.querySelectorAll('body *')).some(
          (el) => !el.children.length && /^OK · \d+ms$/.test(el.textContent ?? '')
        );
        if (!answered) return;
        observer.disconnect();
        const modal = document.querySelector<HTMLDialogElement>('#dapp-modal');
        if (onAnswer === 'closes') modal?.close();
        if (onAnswer === 'removes') modal?.remove();
        setTimeout(measure);
      });
      const measure = () => {
        const container = document.querySelector(selector);
        const card = container?.querySelector('[data-slot="dialog-content"]');
        const box = card?.getBoundingClientRect() ?? new DOMRect();
        (window as { jawCard?: Card }).jawCard = {
          topLayer: container?.matches(':popover-open') ?? false,
          offCentre: Math.abs(box.top + box.height / 2 - window.innerHeight / 2),
          hit: !!card?.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)),
        };
      };
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    },
    { selector: CONTAINER, onAnswer }
  );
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
// elements outside the top layer are laid out against. The modal also makes the page around it
// inert, and the stylesheet rule, which Pico and sanitize.css ship, hides a dialog without `open`.
for (const onAnswer of ['keeps', 'closes', 'removes'] as const) {
  test(`the success tick is in view and takes clicks when the dApp ${onAnswer} its native modal on the answer`, async ({
    dapp,
    passkey,
  }) => {
    const { page } = dapp;
    await openAppSpecific(dapp, passkey);
    await dapp.select('Signing', 'personal_sign');
    await page.evaluate(() => {
      document.body.style.transform = 'translateZ(0)';
      document.body.style.height = '4000px';
      const style = document.createElement('style');
      style.textContent = 'dialog:not([open]) { display: none }';
      document.head.append(style);
      const modal = document.createElement('dialog');
      modal.id = 'dapp-modal';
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
    await watchCardOnTheAnswer(page, onAnswer);
    await sign.click();

    const card = () => page.evaluate(() => (window as { jawCard?: Card }).jawCard ?? null);
    await expect.poll(card, { timeout: SETTLES }).not.toBeNull();
    expect((await card())?.topLayer).toBe(true);
    expect((await card())?.offCentre).toBeLessThan(5);
    expect((await card())?.hit).toBe(true);

    await expect(page.locator(CONTAINER)).toHaveCount(0);
    if (onAnswer === 'keeps')
      expect(await page.locator('#dapp-modal').evaluate((el) => (el as HTMLDialogElement).open)).toBe(true);
  });
}
