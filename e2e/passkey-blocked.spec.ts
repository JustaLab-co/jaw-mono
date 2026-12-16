import type { Page } from '@playwright/test';

import { expect, HTTPS, keys, refusePasskeysInKeysIframe, test, type Dapp } from './fixtures';

/**
 * The Bitwarden extension refuses passkeys in an iframe the page added after it
 * loaded, whatever its `allow` attribute says (bitwarden/clients#22777), and
 * the SDK always adds the keys iframe late. The request has to continue in a
 * popup, where the prompt runs top-level and the passkey answers. Chromium
 * only: the passkey is the virtual authenticator.
 */

/** How long a dApp may wait on a dialog before the test calls it a hang. */
const SETTLES = 15_000;

test.skip(!HTTPS, 'over http every dialog is already a popup');

/** Starts a request, picks the account in the embedded dialog and returns the popup the request moves to. */
async function pickAccountExpectingPopup(dapp: Dapp): Promise<Page> {
  const dialog = await dapp.execute();
  await expect(keys.accountScreen(dialog)).toBeVisible({ timeout: SETTLES });
  const popup = dapp.page.context().waitForEvent('page');
  await keys.account(dialog).click();
  return popup;
}

/** Signs in again in the popup and approves the connection. */
async function connectIn(popup: Page) {
  await keys.account(popup).click();
  await keys.button(popup, 'Connect').click();
}

test.describe('a passkey refused in the keys iframe', () => {
  test('moves the sign-in to a popup, where it connects', async ({ dapp, context, passkey }) => {
    await refusePasskeysInKeysIframe(context);
    await dapp.open();

    const popup = await pickAccountExpectingPopup(dapp);
    expect(new URL(popup.url()).searchParams.get('switch-reason')).toBe('webauthn-blocked');
    await connectIn(popup);

    await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
    await expect(dapp.response()).toContainText(new RegExp(passkey.account, 'i'));
  });

  test('moves a signature to a popup, where it signs', async ({ dapp, context }) => {
    await refusePasskeysInKeysIframe(context);
    await dapp.open();
    await connectIn(await pickAccountExpectingPopup(dapp));
    await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });

    await dapp.select('Signing', 'personal_sign');
    const dialog = await dapp.execute();
    const popup = context.waitForEvent('page');
    await keys.button(dialog, 'Sign').click();
    await keys.button(await popup, 'Sign').click();

    await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
    await expect(dapp.response()).toContainText(/^0x[0-9a-f]+/i);
  });

  // Past the click's user activation the SDK's window.open would be blocked
  // (in a headed browser), so the dialog asks for a click instead.
  test('asks for a click when the refusal comes after the click has expired', async ({ dapp, context, passkey }) => {
    test.slow();
    await refusePasskeysInKeysIframe(context, { afterMs: 5_500 });
    await dapp.open();

    const dialog = await dapp.execute();
    await expect(keys.accountScreen(dialog)).toBeVisible({ timeout: SETTLES });
    await keys.account(dialog).click();
    // Nothing may run in the page meanwhile: Playwright evaluates with a user
    // gesture, which would give the frame a fresh activation.
    await dapp.page.waitForTimeout(6_000);

    await expect(dialog.getByText('Continue in a new window.')).toBeVisible();
    // The offer takes the place of the screen it interrupted.
    await expect(keys.accountScreen(dialog)).toBeHidden();
    const popup = context.waitForEvent('page');
    await dialog.getByRole('button', { name: 'Continue in new window' }).click();
    await connectIn(await popup);

    await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
    await expect(dapp.response()).toContainText(new RegExp(passkey.account, 'i'));
  });
});
