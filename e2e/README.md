# E2E

Neither suite is part of `nx test`: both need something the test suite
deliberately does not have, a running dev server or a local registry.

## published (installed packages, runs in CI)

Packs core, wagmi and ui, publishes them to a Verdaccio registry on
`localhost:4873` under a prerelease version made for the run
(`<version>-e2e.<timestamp>`), installs them into projects outside the workspace
and checks what an integrator gets. Inside the workspace every import resolves
to `src/` through the `@jaw-mono/source` condition, so the unit tests never see
the tarballs, the exports map or the CJS build.

The run version cannot exist on npm, and every installed `@jaw.id` package must
report it, so a copy of the same release from npm cannot pass for the local
build. The released tarballs have the same bytes, so comparing files would not
tell them apart.

Core is installed alone first, so a runtime dependency that only
resolves because a sibling package installs it fails there. Then all three go
into one project, which checks that each package imports under Node, that
core's CJS build exports the same names as its ESM one, that wagmi and ui refuse
`require` with their ESM-only message, that every relative path in the
published declarations exists, and that the types resolve for a bundler-style
consumer.

```bash
bunx nx run published-e2e:e2e   # builds the three packages first
```

CI runs it through `nx affected`, whenever one of the three packages or
`.verdaccio/config.yml` changes. Each run gets its own registry storage, and
`@jaw.id/*` is never proxied to npm. Nothing leaves the machine: publish and
installs run with their own home directory and npm userconfig, so `~/.npmrc`
and any registry override in it are never read.

## Playwright suites (real browser, SDK and keys together)

`connect-flows.spec.ts`, `success-tick.spec.ts`, `iframe-transport.spec.ts` and
`passkey-blocked.spec.ts` run the SDK and the keys app together through the
playground, with Playwright Test. The config starts
both apps (or reuses them if they are already up) and mocks everything they
call on `api.justaname.id`, so no real API key and no network are needed.

The passkey is the test's own: a P-256 key held by Chromium's virtual
authenticator, with the matching account seeded in the keys app's local list.
The sign in runs the real WebAuthn ceremony with nobody at the keyboard. That
authenticator is a CDP feature, so the connect flows are Chromium only.

### connect-flows

The happy path (connect, cached connect, sign) and the ways a flow can end
badly. The rule every test holds the apps to is that the dApp always gets an
answer: a dialog that neither answers nor closes leaves it waiting forever,
since neither side times out, so each test bounds that wait.

- An expired connection shows the account screen instead of hanging on the
  loading skeleton, and a sign on a keys session with no signed-in account asks
  to sign in first. Both hung before #360 and #361, and both tests fail on the
  code from before those fixes.
- Closing the account screen, closing the popup window, cancelling a signature,
  a passkey prompt that times out, the RPC failing during sign in and an
  unreachable keys app each end with an error in the dApp, not a hang.
- A request sent while the last dialog is still closing reuses it and shows its
  screen.

### iframe-transport

The embedded iframe in a real browser: `color-scheme: normal` so the dApp shows
through, reveal gating (hidden until a request), no broken frame when the keys
app is unreachable, and the clickjacking guard that keeps an untrusted host on
the popup where the browser cannot prove the iframe is visible
(IntersectionObserver v2 is Chromium only). Runs on chromium, firefox and webkit.

### passkey-blocked

The Bitwarden extension refuses every passkey prompt in an iframe the page added
after it loaded, with the error Permissions Policy gives
(bitwarden/clients#22777). The spec makes the keys iframe refuse the same way and
holds keys to moving the request to a popup, where the virtual authenticator
answers. A sign in and a signature continue in the popup on their own. A refusal
that comes after the click's user activation has expired shows a **Continue in
new window** button instead, since the browser would block the popup. Over https
only, Chromium only.

### cli-bridge

The keys `/cli-bridge` page on an iPhone (`webkit-iphone` project: WebKit with
the iPhone 15 profile), the way a person reaches it from a chat app. The spec
runs its own stand-in for the relay and the CLI behind it: a local WebSocket
server that does the key exchange, sends `init`, waits for `ready` and then
ends the request the way a test asks. Only the keys app is used.

iOS ignores `window.close()` on a tab another app opened, so the tab outlives
the request. The tests hold the page to saying the request ended when the
socket then drops without a close frame or the tab reloads without its `#pk`
fragment, and to saying the connection was lost when the socket drops before
the request ended.

The stand-in relay serves plain `ws://` only, so the suite skips over https.

```bash
bunx playwright test --config playwright.config.ts --project webkit-iphone
```

### add-funds-layout

Holds the add funds card to showing the whole wallet address without a scroll,
with the buy button on screen: before buying, and with every status line, for a
request that names nothing and one that names a token and network. The card's
height is capped and only a real browser lays it out. It opens the screen
through `/cli-bridge` with the same stand-in relay as `cli-bridge` (`bridge.ts`),
so it skips over https too. Chromium, so `e2e.yml` runs it.

### add-funds-purchase

Opens an MCP link in a second tab while a purchase runs in the first. The second
tab has to show that purchase and make no order of its own: the browser's storage
is all that tells it. Set up like `add-funds-layout`, and Chromium for the same reason.

### http and https

The SDK only uses the iframe on an https origin; plain http routes every dialog
to a popup. So by default the suites run over http and the connect flows go
through the popup, and `JAW_E2E_HTTPS=1` serves both apps with
`next dev --experimental-https`, which exercises the iframe instead and enables
`iframe-transport` (skipped over http, where it would test nothing).

```bash
bunx playwright install chromium firefox webkit   # once
bunx nx run-many -t build -p @jaw.id/core @jaw.id/wagmi @jaw.id/ui
cd e2e

bunx playwright test --config playwright.config.ts                     # http: connect flows through the popup
JAW_E2E_HTTPS=1 bunx playwright test --config playwright.config.ts     # https: iframe, all engines
bunx playwright test --config playwright.config.ts -g "expired"        # one test
```

The playground consumes the built dist of the SDK packages, so rebuild them
after changing one. A dev server that was running during a rebuild can keep
serving stale chunks; stop it and delete the app's `.next` if a suite fails in
a way the code does not explain.

The trusted host run asserts the see-through iframe on every engine. It needs
the keys app started with the host allow-listed:

```bash
JAW_TRUSTED_HOSTS=localhost JAW_E2E_HTTPS=1 JAW_E2E_TRUSTED=1 bunx playwright test --config playwright.config.ts iframe-transport
```

### CI

`.github/workflows/e2e.yml` runs `connect-flows` on Chromium over http, against
production builds, on every PR that touches the keys app, the SDK packages or
`e2e/`, and uploads the report and traces when it fails. It is skipped while the
PR is a draft and runs when the PR is marked ready for review.

`.github/workflows/e2e-iframe.yml` runs every suite over https on chromium,
firefox and webkit, with a throwaway certificate made on the runner. It is
heavier, so on PRs it only runs when something the iframe depends on changes:
the SDK transport and the checks that route to it, the keys app, `ui` or
`e2e/`, and is skipped on drafts too. Both can also be run from the Actions tab.

Neither runs `cli-bridge`: `e2e.yml` runs only the chromium project, and
`e2e-iframe.yml` serves https, where the suite skips.

## Manual QA (real Safari — not coverable headlessly)

Playwright's `webkit` ≈ Safari but isn't identical, and the passkey ceremonies
need a virtual authenticator that only Chromium exposes. Verify on a real Mac +
Safari:

- **Passkey creation** falls back to a popup (Safari blocks `create()` in a cross-origin iframe).
- **Trusted-host iframe** renders see-through (dApp visible around the card) — requires the host to be on the trusted list.
- **Portability**: connect on dApp-A, then on dApp-B (different origin) → Import → **same account address**.

## Overrides

- `JAW_E2E_KEYS_URL` (default `http://localhost:3001`, or https with `JAW_E2E_HTTPS=1`)
- `JAW_E2E_PLAYGROUND_URL` (default `http://localhost:3002`, likewise)
- `JAW_E2E_TLS_CERT`, `JAW_E2E_TLS_KEY`: a certificate for the https run instead of the one `next dev` makes
