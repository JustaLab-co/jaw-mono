// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REMEMBERED_MS,
  REOPENED_WITHIN_MS,
  browserLink,
  forgetCutOff,
  isInAppBrowser,
  phoneOf,
  watchPasskeyPrompts,
  wasCutOff,
} from './in-app-browser';

const IOS = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const WEBVIEW = 'Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP4A; wv) AppleWebKit/537.36 (KHTML, like Gecko)';
const SAFARI = `${IOS} Version/18.5 Mobile/15E148 Safari/604.1`;
const MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';
const CHROME_ANDROID =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36';
const CHROME_DESKTOP =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';

describe('isInAppBrowser', () => {
  it.each([
    ['Facebook on iOS', `${IOS} Mobile/15E148 [FBAN/FBIOS;FBAV/510.0.0.40;FBDV/iPhone15,2]`],
    ['Facebook on Android', `${CHROME_ANDROID} [FB_IAB/FB4A;FBAV/510.0.0.40;]`],
    ['Instagram', `${IOS} Mobile/15E148 Instagram 380.0.0.28 (iPhone15,2; iOS 18_5; en_US)`],
    ['Telegram', `${IOS} Mobile/15E148 Telegram-iOS/11.9`],
    ['X on iOS', `${IOS} Mobile/15E148 Twitter for iPhone/10.94`],
    ['X on Android', `${CHROME_ANDROID} TwitterAndroid`],
    ['LINE', `${IOS} Mobile/15E148 Safari/604.1 Line/15.8.0`],
    ['any Android WebView', `${WEBVIEW} Version/4.0 Chrome/137.0 Mobile Safari/537.36`],
  ])('is true in %s', (_, ua) => expect(isInAppBrowser(ua)).toBe(true));

  it.each([
    ['Safari on iPhone', SAFARI],
    ['Safari on iPad or a Mac', MAC],
    ['Chrome on iPhone', `${IOS} CriOS/137.0.7151.51 Mobile/15E148 Safari/604.1`],
    ['Chrome on Android', CHROME_ANDROID],
    ['Chrome on desktop', CHROME_DESKTOP],
    ['Firefox on Android', 'Mozilla/5.0 (Android 15; Mobile; rv:139.0) Gecko/139.0 Firefox/139.0'],
    ['an agent with "line/" inside another word', `${SAFARI} Offline/1.0`],
  ])('is false in %s', (_, ua) => expect(isInAppBrowser(ua)).toBe(false));
});

describe('phoneOf', () => {
  it.each([
    ['iPhone', SAFARI, 5, 'ios'],
    ['iPad, which says it is a Mac', MAC, 5, 'ios'],
    ['Android', CHROME_ANDROID, 5, 'android'],
    ['a Mac', MAC, 0, undefined],
    ['desktop Chrome', CHROME_DESKTOP, 0, undefined],
  ])('%s', (_, ua, touch, phone) => expect(phoneOf(ua, touch)).toBe(phone));
});

describe('browserLink', () => {
  const link = 'https://keys.jaw.id/cli-bridge?session=s1&relay=wss%3A%2F%2Frelay.jaw.id#pk=04ab&s=secret_-';

  it('opens Safari on the same link, key included', () => {
    expect(browserLink(link, 'ios')).toBe(`x-safari-${link}`);
  });

  it('opens Chrome on the same link, key included, as Android reads an intent', () => {
    const intent = browserLink(link, 'android')!;
    // Android takes what follows the last "#" as the intent, and the rest as the address.
    const cut = intent.lastIndexOf('#');
    expect(intent.slice(cut)).toBe('#Intent;scheme=https;package=com.android.chrome;end');
    expect(intent.slice(0, cut).replace(/^intent:/, 'https:')).toBe(link);
  });

  it('has none off a phone', () => expect(browserLink(link, undefined)).toBeUndefined());
});

describe('a passkey prompt cut off by the app closing the page', () => {
  const LINK = '/a/abc';
  const ASKED = 1_000;
  let settle: { resolve: (v: Credential | null) => void; reject: (e: Error) => void };
  let credentials: CredentialsContainer;
  let native: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    native = vi.fn(() => new Promise((resolve, reject) => (settle = { resolve, reject })));
    credentials = { get: native, create: native } as unknown as CredentialsContainer;
  });
  afterEach(() => vi.unstubAllGlobals());

  const prompt = () => {
    watchPasskeyPrompts(credentials, LINK, () => ASKED);
    return credentials.get({});
  };

  it.each(['get', 'create'] as const)('is seen when the link opens again under %s', (ceremony) => {
    watchPasskeyPrompts(credentials, LINK, () => ASKED);
    void credentials[ceremony]({});
    expect(wasCutOff(LINK, ASKED + 500)).toBe(true);
  });

  it('is still seen by the page after the next one, however long the sheet stayed up', () => {
    void prompt();
    expect(wasCutOff(LINK, ASKED + 500)).toBe(true);
    expect(wasCutOff(LINK, ASKED + 60_000)).toBe(true);
    expect(wasCutOff(LINK, ASKED + REMEMBERED_MS + 1)).toBe(false);
  });

  it.each([
    ['before', false],
    ['after', true],
  ])('is seen when the closed page lives on and hears its prompt fail %s the next page loads', async (_, seenFirst) => {
    const asked = prompt();
    if (seenFirst) expect(wasCutOff(LINK, ASKED + 500)).toBe(true);
    settle.reject(new Error('aborted'));
    if (!seenFirst) await expect(asked).rejects.toThrow('aborted');
    expect(wasCutOff(LINK, ASKED + 500)).toBe(true);
  });

  it.each([
    ['later than an app would open it', REOPENED_WITHIN_MS + 1],
    ['before the prompt, in another tab', -1],
  ])('is not seen by a page opened %s', (_, since) => {
    void prompt();
    expect(wasCutOff(LINK, ASKED + since)).toBe(false);
  });

  // The closed page keeps the session while the next one offers the browser, so its refusal would end the request.
  it('the closed page never hears its prompt fail once the next page has loaded', async () => {
    const heard = vi.fn();
    prompt().then(heard, heard);
    expect(wasCutOff(LINK, ASKED + 500)).toBe(true);
    settle.reject(new DOMException('aborted', 'NotAllowedError'));
    await new Promise((resolve) => setTimeout(resolve));
    expect(heard).not.toHaveBeenCalled();
  });

  it('the closed page still hands over a passkey that came through', async () => {
    const asked = prompt();
    expect(wasCutOff(LINK, ASKED + 500)).toBe(true);
    const passkey = { id: 'passkey' } as Credential;
    settle.resolve(passkey);
    await expect(asked).resolves.toBe(passkey);
  });

  it('a prompt started after "Continue here anyway" is heard as usual', async () => {
    void prompt();
    expect(wasCutOff(LINK, ASKED + 500)).toBe(true);
    forgetCutOff();
    const again = credentials.get({});
    settle.reject(new DOMException('cancelled', 'NotAllowedError'));
    await expect(again).rejects.toThrow('cancelled');
  });

  it('is not seen on another link', () => {
    void prompt();
    expect(wasCutOff('/a/other', ASKED + 500)).toBe(false);
  });

  it('is not seen after it is forgotten', () => {
    void prompt();
    forgetCutOff();
    expect(wasCutOff(LINK, ASKED + 500)).toBe(false);
  });

  it('counts from when the page began to load, not from when its code ran', () => {
    vi.stubGlobal('performance', { timeOrigin: ASKED + 500 });
    void prompt();
    expect(wasCutOff(LINK)).toBe(true);
  });

  it('hands the browser the same options in the same tick as the tap, and gives back its answer', async () => {
    watchPasskeyPrompts(credentials, LINK);
    const options = { publicKey: {} as PublicKeyCredentialRequestOptions };
    const answer = credentials.get(options);
    expect(native).toHaveBeenCalledWith(options);
    expect(native.mock.contexts[0]).toBe(credentials);
    const passkey = { id: 'passkey' } as Credential;
    settle.resolve(passkey);
    await expect(answer).resolves.toBe(passkey);
  });

  it('puts the browser functions back', () => {
    const { get, create } = credentials;
    watchPasskeyPrompts(credentials, LINK)();
    expect(credentials.get).toBe(get);
    expect(credentials.create).toBe(create);
  });

  it('leaves the page working when the browser functions are locked', () => {
    const locked = Object.freeze({ get: native, create: native }) as unknown as CredentialsContainer;
    expect(() => watchPasskeyPrompts(locked, LINK)()).not.toThrow();
  });

  it('never breaks a prompt when storage is blocked', async () => {
    const blocked = () => {
      throw new Error('blocked');
    };
    vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: blocked });
    const asked = prompt();
    settle.resolve(null);
    await expect(asked).resolves.toBeNull();
    expect(wasCutOff(LINK, ASKED + 500)).toBe(false);
  });
});
