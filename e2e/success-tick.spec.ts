import type { Page } from '@playwright/test';

import { expect, keys, test, type Dapp, type Passkey } from './fixtures';

/**
 * App-specific mode: the SDK dialog shows its success tick, goes, and only then
 * does the dApp get its answer. Until then the page is behind a modal, and from
 * then on it is the dApp's alone. Only a browser has the native modal's
 * inertness and focus return. It signs a message, which needs no chain: a
 * transaction shows its tick the same way.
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

interface Seen {
  /** Whether anything of the SDK's was on the page when the dApp was answered. */
  jawDialogOnAnswer?: boolean;
  /** The events the button in the dApp's modal heard. */
  jawHeard: string[];
}

/** Runs `action` the moment the dApp is answered, and stretches the tick so a slow runner can act in it. */
async function onTheAnswer(page: Page, action: () => void) {
  await page.evaluate(
    ({ source, container }) => {
      const { setTimeout } = window;
      // Only the tick lasts 850 ms.
      window.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) =>
        setTimeout(run, ms === 850 ? 3000 : ms, ...rest)) as typeof window.setTimeout;
      const observer = new MutationObserver(() => {
        const answered = Array.from(document.querySelectorAll('body *')).some(
          (el) => !el.children.length && /^OK · \d+ms$/.test(el.textContent ?? '')
        );
        if (!answered) return;
        observer.disconnect();
        (window as unknown as Seen).jawDialogOnAnswer = !!document.querySelector(container);
        new Function(`(${source})()`)();
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    },
    { source: action.toString(), container: CONTAINER }
  );
}

/** Signs, and returns the card once it shows the tick, with the dApp not answered yet. */
async function signToTheTick({ page, result }: { page: Page; result: Dapp['result'] }) {
  const sign = page.locator(CONTAINER).getByRole('button', { name: 'Sign', exact: true });
  await sign.click();
  await expect(page.locator(CONTAINER).getByText('Signed', { exact: true })).toBeVisible({ timeout: SETTLES });
  await expect(result()).toHaveCount(0);
  const box = await page.locator(CONTAINER).locator('[data-slot="dialog-content"]').boundingBox();
  if (!box) throw new Error('the tick is not rendered');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const signReady = (page: Page) =>
  expect(page.locator(CONTAINER).getByRole('button', { name: 'Sign', exact: true })).toBeEnabled({ timeout: SETTLES });

async function answeredWithNothingLeft(dapp: Dapp) {
  await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
  await expect
    .poll(() => dapp.page.evaluate(() => (window as unknown as Seen).jawDialogOnAnswer), { timeout: SETTLES })
    .toBe(false);
}

test('the dApp is answered after the tick, and what it does then stays', async ({ dapp, passkey }) => {
  const { page } = dapp;
  await openAppSpecific(dapp, passkey);
  await dapp.select('Signing', 'personal_sign');
  await dapp.executeWithoutDialog();
  await signReady(page);
  // The dApp focuses an input and locks the body, as a modal of its own would.
  await onTheAnswer(page, () => {
    const input = document.createElement('input');
    input.id = 'dapp-input';
    document.body.append(input);
    input.focus();
    document.body.style.pointerEvents = 'none';
  });
  await signToTheTick({ page, result: () => dapp.result() });
  // Closing the dialog in the middle of a press would let the rest of it land on the page.
  await page.mouse.click(5, 5);
  await page.keyboard.press('Escape');
  await expect(page.locator(CONTAINER).getByText('Signed', { exact: true })).toBeVisible();
  await expect(dapp.result()).toHaveCount(0);
  await answeredWithNothingLeft(dapp);

  // Past what a closing dialog does late: focus return, animations.
  await page.waitForTimeout(500);
  await page.keyboard.type('hello');
  await expect(page.locator('#dapp-input')).toHaveValue('hello');
  expect(await page.evaluate(() => document.body.style.pointerEvents)).toBe('none');
});

// The dApp's own native modal, as web components build one: in a shadow root, with slotted content
// under the card, closing on a press outside it. While the tick shows, it hears nothing. Once the
// dApp is answered it can close the modal, show it again and be clicked at once.
test('a native modal of the dApp takes no clicks under the tick, and all of them after it', async ({
  dapp,
  passkey,
}) => {
  const { page } = dapp;
  await openAppSpecific(dapp, passkey);
  await dapp.select('Signing', 'personal_sign');
  await page.evaluate(() => {
    const seen = window as unknown as Seen;
    seen.jawHeard = [];
    const style = document.createElement('style');
    style.textContent = 'dialog:not([open]) { display: none }';
    document.head.append(style);
    const host = document.createElement('div');
    host.id = 'dapp-modal';
    host.innerHTML = '<button style="width: 90vw; height: 90vh">dApp</button>';
    document.body.append(host);
    host.attachShadow({ mode: 'open' }).innerHTML = '<dialog closedby="any" style="padding: 0"><slot></slot></dialog>';
    for (const type of ['pointerdown', 'pointerup', 'click', 'auxclick', 'contextmenu', 'dblclick'])
      host.querySelector('button')?.addEventListener(type, () => seen.jawHeard.push(type));
    host.shadowRoot?.querySelector('dialog')?.showModal();
  });
  // From script: the page behind the dApp's modal takes no real click.
  await page
    .getByText('Execute', { exact: true })
    .last()
    .evaluate((el) => (el.closest('button') as HTMLButtonElement).click());
  await signReady(page);
  await onTheAnswer(page, () => {
    const modal = document.querySelector('#dapp-modal')?.shadowRoot?.querySelector('dialog');
    modal?.close();
    modal?.showModal();
  });
  const { x, y } = await signToTheTick({ page, result: () => dapp.result() });

  await page.mouse.dblclick(x, y);
  await page.mouse.click(x, y, { button: 'middle' });
  await page.mouse.click(x, y, { button: 'right' });
  const modalState = () =>
    page.evaluate(() => ({
      open: document.querySelector('#dapp-modal')?.shadowRoot?.querySelector('dialog')?.open,
      heard: (window as unknown as Seen).jawHeard,
    }));
  expect(await modalState()).toEqual({ open: true, heard: [] });
  // Otherwise the clicks came after the tick, and this proved nothing.
  await expect(page.locator(CONTAINER)).toHaveCount(1);

  await answeredWithNothingLeft(dapp);
  await page.mouse.click(x, y);
  expect(await modalState()).toEqual({ open: true, heard: ['pointerdown', 'pointerup', 'click'] });
});
