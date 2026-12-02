import { expect, test, type Page } from '@playwright/test';

import { HTTPS, KEYS_URL } from './urls';

/**
 * The embedded iframe transport in a real browser: CSS compositing, the
 * iframe `color-scheme` canvas and the per-engine clickjacking guard, none of
 * which jsdom can see. Runs on chromium, firefox and webkit (about Safari).
 *
 * The guard only lets an untrusted host embed the iframe where the browser can
 * prove it is visible, through IntersectionObserver v2, which only Chromium
 * has. Firefox and WebKit fall back to the popup unless the host is trusted.
 */

const IFRAME = 'dialog[data-jaw] iframe';

// Over plain http the SDK never mounts the iframe, so every check here would
// pass without testing anything.
test.skip(!HTTPS, 'the iframe transport needs an https origin: run with JAW_E2E_HTTPS=1');

test.use({ colorScheme: 'dark', viewport: { width: 1000, height: 800 } });

test.beforeEach(async ({ page }) => {
  // OS dark, dApp forced light: theme sync must follow the dApp, not the OS.
  await page.addInitScript(() => localStorage.setItem('theme', 'light'));
});

/** The state of the keys document inside the embedded iframe. */
async function keysFrame(page: Page) {
  const frame = page.frames().find((f) => f.url().startsWith(KEYS_URL));
  return frame?.evaluate(() => ({
    embedded: document.documentElement.classList.contains('jaw-embedded'),
    bodyBackground: getComputedStyle(document.body).backgroundColor,
  }));
}

/** What holds on every engine once the iframe is mounted. */
async function expectSeeThroughCore(page: Page) {
  const iframe = page.locator(IFRAME);
  await expect(iframe).toBeAttached({ timeout: 15_000 });
  await expect(iframe).toHaveAttribute('src', new RegExp(`^${KEYS_URL}`));
  // Any other color-scheme makes the browser paint an opaque canvas over the dApp.
  await expect(iframe).toHaveCSS('color-scheme', 'normal');
  await expect.poll(async () => (await keysFrame(page))?.embedded, { timeout: 10_000 }).toBe(true);
}

test('the prewarmed iframe is see-through and hidden until a request', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium can embed an untrusted host');
  await page.goto('/wagmi', { waitUntil: 'networkidle' });

  await expectSeeThroughCore(page);
  // Theme sync is left to the unit tests: under a forced OS scheme the
  // playground's theme resolution races the prewarm and flakes in CI.
  expect((await keysFrame(page))?.bodyBackground).toBe('rgba(0, 0, 0, 0)');
  // Handshaken but not shown: the user never sees the dialog unprompted.
  await expect(page.locator(IFRAME)).toHaveCSS('visibility', 'hidden');
});

test('an untrusted host is not embedded without a visibility guarantee', async ({ page, browserName }) => {
  test.skip(browserName === 'chromium', 'Chromium can prove visibility and embeds');
  test.skip(process.env.JAW_E2E_TRUSTED === '1', 'the trusted-host run embeds on purpose');
  await page.goto('/wagmi', { waitUntil: 'networkidle' });
  await page.waitForTimeout(5_000);

  await expect(page.locator(IFRAME)).toHaveCount(0);
});

test('an unreachable keys app never shows a broken frame and the dApp keeps working', async ({ page, context }) => {
  const keysHost = new URL(KEYS_URL).host;
  await context.route('**/*', (route) =>
    new URL(route.request().url()).host === keysHost ? route.abort() : route.continue()
  );
  await page.goto('/wagmi', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4_000);

  const iframe = page.locator(IFRAME);
  if ((await iframe.count()) > 0) await expect(iframe).toHaveCSS('visibility', 'hidden');
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
});

// Safari can't create a passkey in a cross-origin iframe, and a recovery start
// always creates one, so the start goes to the popup even where a connect would
// embed. Only a trusted host tells the two apart on WebKit: an untrusted one gets
// the popup for every request, start or not. No passkey is made: the start
// screen opening in the popup is the whole check.
test('a recovery start opens the popup on WebKit even for a trusted host', async ({ page, context, browserName }) => {
  test.skip(browserName !== 'webkit', 'only WebKit keeps a passkey-creating request off the iframe');
  test.skip(process.env.JAW_E2E_TRUSTED !== '1', 'set JAW_E2E_TRUSTED=1 against a keys app that trusts localhost');
  // The start screen reads nothing before an account is typed; anything else the apps ask is answered empty.
  await context.route('https://api.justaname.id/**', (route) => route.fulfill({ status: 404, json: {} }));
  await page.goto('/core', { waitUntil: 'networkidle' });
  const start = page.getByRole('button', { name: 'wallet_startRecovery', exact: true });
  if (!(await start.isVisible())) await page.getByRole('button', { name: /^Recovery/ }).click();
  await start.click();

  const [popup] = await Promise.all([
    context.waitForEvent('page'),
    page
      .getByRole('button', { name: /^Execute/ })
      .last()
      .click(),
  ]);
  await expect(popup.getByText('Recover your account.')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('dialog[data-jaw][open]')).toHaveCount(0);
});

// Needs the keys app started with JAW_TRUSTED_HOSTS=localhost, so it only runs
// when asked for. A connect is the only way the iframe mounts off Chromium.
test('a trusted host gets the see-through iframe on every engine', async ({ page, browserName }) => {
  test.skip(process.env.JAW_E2E_TRUSTED !== '1', 'set JAW_E2E_TRUSTED=1 against a keys app that trusts localhost');
  await page.goto('/wagmi', { waitUntil: 'networkidle' });
  await page.waitForTimeout(4_000);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('button', { name: 'Execute' }).click();

  await expectSeeThroughCore(page);
  // Off Chromium the trusted iframe mounts late and its reveal timing varies.
  if (browserName === 'chromium') await expect(page.locator(IFRAME)).toHaveCSS('visibility', 'visible');
});
