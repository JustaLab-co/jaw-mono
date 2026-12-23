import type { BrowserContext, Page } from '@playwright/test';

import { Dapp, expect, HTTPS, KEYS_URL, keys, test, type Dialog } from './fixtures';

/**
 * What a person sees while the dialog opens (ENGR-1235). A request should open
 * on its own screen: the skeleton first, then the screen, with no stop on a
 * screen that belongs to another flow in between.
 */

const SETTLES = 15_000;

/** Records, in every keys document, whether the account screen was ever on it. */
async function watchForAccountScreen(context: BrowserContext) {
  await context.addInitScript((keysOrigin) => {
    if (location.origin !== keysOrigin) return;
    const seen = window as { jawSawAccountScreen?: boolean };
    seen.jawSawAccountScreen = false;
    new MutationObserver(() => {
      if (document.body?.textContent?.includes('Welcome back.')) seen.jawSawAccountScreen = true;
    }).observe(document, { childList: true, subtree: true, characterData: true });
  }, new URL(KEYS_URL).origin);
}

async function sawAccountScreen(dapp: Dapp, dialog: Dialog): Promise<boolean> {
  const read = () => (window as { jawSawAccountScreen?: boolean }).jawSawAccountScreen ?? false;
  if (!HTTPS) return (dialog as Page).evaluate(read);
  const frame = dapp.page.frames().find((f) => f.url().startsWith(KEYS_URL));
  if (!frame) throw new Error('the keys iframe is gone');
  return frame.evaluate(read);
}

async function connect(dapp: Dapp) {
  const dialog = await dapp.execute();
  await keys.account(dialog).click();
  await keys.button(dialog, 'Connect').click();
  await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
  await dapp.closed(dialog);
}

test.describe('opening the dialog', () => {
  // Keys used to put the account screen up as soon as the dApp's config arrived,
  // before it knew the request, so a signature request flashed "Welcome back"
  // with the account on it before its own screen replaced it.
  test('a sign request opens on its own screen, never on the account screen', async ({ dapp, context }) => {
    await connect(dapp);
    await watchForAccountScreen(context);

    await dapp.select('Signing', 'personal_sign');
    const dialog = await dapp.execute();
    await expect(keys.button(dialog, 'Sign')).toBeEnabled({ timeout: SETTLES });

    expect(await sawAccountScreen(dapp, dialog)).toBe(false);
    await keys.button(dialog, 'Sign').click();
    await expect(dapp.result()).toHaveText(/^OK/, { timeout: SETTLES });
  });

  test('a connect still opens on the account screen', async ({ dapp, context }) => {
    await watchForAccountScreen(context);

    const dialog = await dapp.execute();

    await expect(keys.accountScreen(dialog)).toBeVisible({ timeout: SETTLES });
    expect(await sawAccountScreen(dapp, dialog)).toBe(true);
  });

  // The page rendered nothing until its scripts ran (2 MiB of them), so a popup
  // stayed blank for over half a second. The skeleton is in the HTML now, and
  // paints with it.
  test('the dialog page paints the skeleton from its HTML, before any script runs', async ({ page }) => {
    const html = await (await page.request.get(KEYS_URL)).text();

    expect(html).toContain('data-jaw-shell');
    expect(html).toContain('data-slot="skeleton"');
  });
});
