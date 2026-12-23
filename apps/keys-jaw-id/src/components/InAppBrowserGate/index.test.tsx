// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exportKeyToHexString, generateKeyPair } from '@jaw.id/core';

vi.mock('next/navigation', async () => (await import('../../app/cli-bridge/harness-state')).navigationMock);
vi.mock('@jaw.id/ui', async () => (await import('../../app/cli-bridge/harness-state')).uiMock);
vi.mock('@jaw.id/core', async (original) =>
  (await import('../../app/cli-bridge/harness-state')).coreMock(await original<object>())
);
const openAgain = vi.hoisted(() => vi.fn());
// jsdom cannot reload, so a test opens the address it was given itself.
vi.mock('../../lib/in-app-browser', async (original) => ({ ...(await original<object>()), openAgain }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));

import CLIBridgePage from '../../app/cli-bridge/page';
import ShortLinkPage from '../../app/a/[id]/page';
import { FakeSocket, connect, created, host, init, root, setUp, tearDown } from '../../app/cli-bridge/test-harness';

const SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1';
const CHROME =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36';
const DESKTOP =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const INSTAGRAM = `${SAFARI} Instagram 380.0.0.28`;
const WEBVIEW = CHROME.replace('; K)', '; K; wv)');
const LONG = '/cli-bridge?session=s1&relay=ws://relay.test';

let keys: CryptoKeyPair;
let fragment: string;
let mounts = 0;
const nativeGet = vi.fn((): Promise<unknown> => new Promise(() => undefined));

function browser(userAgent: string) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
}

/** Opens a link in a new page: whatever the last page had in memory is gone. */
async function open(path: string, hash = fragment, strict = false, openedAt = Date.now()) {
  vi.spyOn(performance, 'timeOrigin', 'get').mockReturnValue(openedAt);
  window.history.replaceState(null, '', path + (hash && `#${hash}`));
  const page = path.startsWith('/a/') ? await ShortLinkPage() : await CLIBridgePage();
  const Wrap = strict ? StrictMode : 'div';
  await act(async () => root.render(<Wrap key={++mounts}>{page}</Wrap>));
}

const button = (label: string) =>
  Array.from(host.querySelectorAll<HTMLElement>('a, button')).find((el) => el.textContent === label);
const click = (label: string) => act(async () => button(label)!.click());
const shown = () => button('Continue here anyway') !== undefined;
// The page derives its key before it opens a socket, so give a socket that should not open time to.
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 100)));

beforeEach(async () => {
  setUp();
  localStorage.clear();
  keys = await generateKeyPair();
  fragment = `pk=${await exportKeyToHexString('public', keys.publicKey)}`;
  created.params = { id: 'abc' };
  openAgain.mockClear();
  vi.stubGlobal('PublicKeyCredential', class {});
  Object.defineProperty(navigator, 'credentials', {
    configurable: true,
    value: { get: nativeGet, create: nativeGet },
  });
});

afterEach(() => {
  tearDown();
  vi.restoreAllMocks();
});

describe('in a known in-app browser', () => {
  it('offers Safari on iPhone with the whole link, and connects to nothing', async () => {
    browser(INSTAGRAM);
    await open(LONG);
    const link = `${window.location.origin}${LONG}#${fragment}`;
    expect(button('Open in Safari')!.getAttribute('href')).toBe(`x-safari-${link}`);
    // The app's own "open in browser" button takes the address, so the key stays in it.
    expect(window.location.href).toBe(link);
    await settle();
    expect(FakeSocket.all).toHaveLength(0);
  });

  it('offers Chrome on Android', async () => {
    browser(WEBVIEW);
    await open(LONG);
    expect(button('Open in Chrome')!.getAttribute('href')).toContain('package=com.android.chrome');
    expect(button('Open in Safari')).toBeUndefined();
  });

  it('offers it on a short link, without opening the stored request', async () => {
    browser(INSTAGRAM);
    const fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    await open('/a/abc', 'shortkey');
    expect(button('Open in Safari')!.getAttribute('href')).toBe(`x-safari-${window.location.origin}/a/abc#shortkey`);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('copies the whole link', async () => {
    browser(INSTAGRAM);
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    await open(LONG);
    await click('Copy link');
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}${LONG}#${fragment}`);
    expect(host.textContent).toContain('Link copied');
  });

  it('shows the link to copy by hand when the app blocks the clipboard', async () => {
    browser(INSTAGRAM);
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: undefined }));
    await open(LONG);
    await click('Copy link');
    expect(host.querySelector('input')!.value).toBe(`${window.location.origin}${LONG}#${fragment}`);
  });

  it('"Continue here anyway" runs the request here and strips the key', async () => {
    browser(INSTAGRAM);
    await open(LONG);
    await click('Continue here anyway');
    const ws = await connect(1, keys);
    await init(ws, { appName: 'Claude' });
    expect(host.textContent).toContain('This tab is the signing backend for Claude.');
    expect(window.location.hash).toBe('');
  });

  it('says what it always said when the link has no key to carry over', async () => {
    browser(INSTAGRAM);
    await open(LONG, '');
    expect(shown()).toBe(false);
    expect(host.textContent).toContain('This tab lost its link.');
  });
});

describe('when the app closes the page under a passkey prompt, as ChatGPT on iPhone does', () => {
  it('offers Safari on the page it opens next, and on the one after', async () => {
    browser(SAFARI);
    await open(LONG);
    await connect(1, keys);
    expect(shown()).toBe(false);
    void navigator.credentials.get({});

    await open(LONG);
    expect(button('Open in Safari')).toBeDefined();
    await open(LONG);
    expect(button('Open in Safari')).toBeDefined();
    await settle();
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('points at the toolbar button too, in case the link does nothing', async () => {
    browser(SAFARI);
    await open(LONG);
    void navigator.credentials.get({});
    await open(LONG);
    expect(host.textContent).toContain('tap the compass button');
  });

  it('"Continue here anyway" is not asked again until another prompt is cut off', async () => {
    browser(SAFARI);
    await open(LONG);
    void navigator.credentials.get({});
    await open(LONG);
    await click('Continue here anyway');
    await open(LONG);
    expect(shown()).toBe(false);
  });
});

describe('when the browser cannot make a passkey', () => {
  it.each([
    ['iPhone', SAFARI],
    ['Android', CHROME],
  ])('%s without passkey support never shows the sign in screen', async (_, ua) => {
    browser(ua);
    vi.stubGlobal('PublicKeyCredential', undefined);
    await open(LONG);
    expect(shown()).toBe(true);
    await settle();
    expect(FakeSocket.all).toHaveLength(0);
  });

  it('a computer without passkey support is left as it was', async () => {
    browser(DESKTOP);
    vi.stubGlobal('PublicKeyCredential', undefined);
    await open(LONG);
    expect(shown()).toBe(false);
  });

  it('an empty answer, as in the Claude app, opens the whole link again on the offer', async () => {
    browser(SAFARI);
    await open(LONG);
    await connect(1, keys);
    expect(window.location.hash).toBe('');
    nativeGet.mockResolvedValueOnce(null);
    await act(async () => void (await navigator.credentials.create({})));
    expect(openAgain).toHaveBeenCalledExactlyOnceWith(`${window.location.origin}${LONG}#${fragment}`);

    await open(LONG);
    expect(button('Open in Safari')).toBeDefined();
  });
});

describe('in normal Safari and Chrome nothing changes', () => {
  it.each([
    ['Safari', SAFARI],
    ['Chrome on Android', CHROME],
  ])('%s stays on the page when the owner cancels a prompt', async (_, ua) => {
    browser(ua);
    await open(LONG);
    nativeGet.mockRejectedValueOnce(new DOMException('cancelled', 'NotAllowedError'));
    await expect(navigator.credentials.create({})).rejects.toThrow('cancelled');
    expect(openAgain).not.toHaveBeenCalled();
    expect(shown()).toBe(false);
  });

  it.each([
    ['Safari', SAFARI],
    ['Chrome on Android', CHROME],
    ['desktop Chrome', DESKTOP],
  ])('%s connects straight away and answers init', async (_, ua) => {
    browser(ua);
    await open(LONG);
    expect(shown()).toBe(false);
    const ws = await connect(1, keys);
    const ready = await init(ws, { appName: 'Claude' });
    expect(ready.type).toBe('ready');
    expect(window.location.hash).toBe('');
  });

  it.each([
    ['Safari', SAFARI],
    ['Chrome on Android', CHROME],
  ])('%s reloaded in the middle of a prompt never shows it, since a reload has no key', async (_, ua) => {
    browser(ua);
    await open(LONG);
    void navigator.credentials.get({});
    await open(LONG, '');
    expect(shown()).toBe(false);
    expect(host.textContent).toContain('This tab lost its link.');
  });

  it.each([
    ['Safari', SAFARI],
    ['Chrome on Android', CHROME],
  ])('%s never shows it when the owner opens the link again during a prompt', async (_, ua) => {
    browser(ua);
    await open(LONG);
    void navigator.credentials.get({});
    await open(LONG, fragment, false, Date.now() + 4_000);
    expect(shown()).toBe(false);
  });

  it('desktop leaves the browser passkey functions alone', async () => {
    browser(DESKTOP);
    const { credentials } = navigator;
    await open(LONG);
    expect(credentials.get).toBe(nativeGet);
  });

  it('connects under StrictMode', async () => {
    browser(SAFARI);
    await open(LONG, fragment, true);
    await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(0));
    expect(shown()).toBe(false);
  });
});
