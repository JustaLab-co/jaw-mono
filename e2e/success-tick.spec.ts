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

/** What the dApp does with its own native modal once it is answered. */
const ON_ANSWER = {
  keeps: () => undefined,
  closes: (modal: HTMLDialogElement) => modal.close(),
  removes: (modal: HTMLDialogElement) => modal.remove(),
  'replaces the contents of': (modal: HTMLDialogElement) => modal.replaceChildren('Done'),
  'hides, with visibility,': (modal: HTMLDialogElement) => (modal.style.visibility = 'hidden'),
  'hides, with display,': (modal: HTMLDialogElement) => (modal.style.display = 'none'),
} satisfies Record<string, (modal: HTMLDialogElement) => unknown>;

interface Seen {
  jawAnswered?: boolean;
  /** The events the button in the dApp's modal heard. */
  jawHeard: string[];
}

/** Opens the dApp's native modal, with a button that fills it and so is under the card. */
async function openPageModal(page: Page, where: 'page' | 'open' | 'closed') {
  await page.evaluate((where) => {
    const seen = window as unknown as Seen;
    seen.jawHeard = [];
    document.body.style.transform = 'translateZ(0)';
    document.body.style.height = '4000px';
    const style = document.createElement('style');
    style.textContent = 'dialog:not([open]) { display: none }';
    document.head.append(style);
    const host = document.createElement('div');
    host.id = 'dapp-modal-host';
    document.body.append(host);
    const root = where === 'page' ? host : host.attachShadow({ mode: where });
    const modal = document.createElement('dialog');
    modal.style.cssText = 'width: 90vw; height: 90vh; padding: 0';
    const button = document.createElement('button');
    button.style.cssText = 'width: 100%; height: 100%';
    modal.append(button);
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
      button.addEventListener(type, () => seen.jawHeard.push(type));
    root.append(modal);
    modal.showModal();
  }, where);
}

/** Runs `action` on the dApp's modal the moment it is answered, and stretches the hold to be clicked in. */
async function onTheAnswer(page: Page, action: (modal: HTMLDialogElement) => unknown) {
  await page.evaluate((source) => {
    const { setTimeout } = window;
    // Only the hold lasts 850 ms.
    window.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) =>
      setTimeout(run, ms === 850 ? 3000 : ms, ...rest)) as typeof window.setTimeout;
    const observer = new MutationObserver(() => {
      const answered = Array.from(document.querySelectorAll('body *')).some(
        (el) => !el.children.length && /^OK · \d+ms$/.test(el.textContent ?? '')
      );
      if (!answered) return;
      observer.disconnect();
      const modal = document.querySelector('#dapp-modal-host dialog');
      if (modal) new Function('modal', `(${source})(modal)`)(modal);
      setTimeout(() => ((window as unknown as Seen).jawAnswered = true));
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  }, action.toString());
}

/** The card once the dApp is answered, or null when it is not rendered. */
const heldCard = (page: Page) =>
  page.evaluate((selector) => {
    const container = document.querySelector(selector);
    const card = container?.querySelector('[data-slot="dialog-content"]');
    const box = card?.getBoundingClientRect();
    if (!card || !box?.width || getComputedStyle(card).visibility !== 'visible') return null;
    return {
      topLayer: container?.matches(':popover-open'),
      x: box.left + box.width / 2,
      y: box.top + box.height / 2,
      offCentre: Math.abs(box.top + box.height / 2 - window.innerHeight / 2),
    };
  }, CONTAINER);

const heard = (page: Page) => page.evaluate(() => (window as unknown as Seen).jawHeard);

/** Signs under the dApp's modal, and answers with the card held over it. */
async function signUnderPageModal(
  dapp: Dapp,
  passkey: Passkey,
  where: 'page' | 'open' | 'closed',
  action: (modal: HTMLDialogElement) => unknown = () => undefined
) {
  const { page } = dapp;
  await openAppSpecific(dapp, passkey);
  await dapp.select('Signing', 'personal_sign');
  await openPageModal(page, where);
  // From script: the page behind the dApp's modal takes no real click.
  await page
    .getByText('Execute', { exact: true })
    .last()
    .evaluate((el) => (el.closest('button') as HTMLButtonElement).click());
  const sign = page.locator(CONTAINER).getByRole('button', { name: 'Sign', exact: true });
  await expect(sign).toBeEnabled({ timeout: SETTLES });
  await onTheAnswer(page, action);
  await sign.click();
  await page.waitForFunction(() => (window as unknown as Seen).jawAnswered, undefined, { timeout: SETTLES });
  const card = await heldCard(page);
  expect(card).not.toBeNull();
  return card as NonNullable<typeof card>;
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
// elements outside the top layer are laid out against. The stylesheet rule, which Pico and
// sanitize.css ship, hides a dialog without `open`.
for (const [does, action] of Object.entries(ON_ANSWER)) {
  test(`the success tick is in view when the dApp ${does} its native modal on the answer`, async ({
    dapp,
    passkey,
  }) => {
    const card = await signUnderPageModal(dapp, passkey, 'page', action);
    expect(card.topLayer).toBe(true);
    expect(card.offCentre).toBeLessThan(5);
    await expect(dapp.page.locator(CONTAINER)).toHaveCount(0);
  });
}

// The modal makes the card inert, so what the browser hits is the modal's button under it.
for (const where of ['page', 'open', 'closed'] as const) {
  const place = where === 'page' ? 'the page' : `a shadow root (${where})`;
  test(`a click on the success tick does not press a native modal in ${place}`, async ({ dapp, passkey }) => {
    const { page } = dapp;
    const { x, y } = await signUnderPageModal(dapp, passkey, where);
    await page.mouse.click(x, y);
    // Otherwise the click came after the hold, and this proved nothing.
    expect(await heldCard(page)).not.toBeNull();
    expect(await heard(page)).toEqual([]);

    await expect(page.locator(CONTAINER)).toHaveCount(0);
    await page.mouse.click(x, y);
    expect(await heard(page)).toEqual(['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']);
  });
}
