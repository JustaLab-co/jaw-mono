import { describe, expect, it } from 'vitest';
import { privacyKeysLabel } from './privacy-keys';

describe('privacyKeysLabel', () => {
  it('fits the PRF label grammar', () => {
    expect(privacyKeysLabel('https://demo.example', 'privacy-pools/v1')).toMatch(
      /^jaw\.id\/(?:[a-z0-9][a-z0-9-]*\/)+v[1-9][0-9]*$/
    );
  });

  it('is fixed for an origin and purpose', () => {
    // Pinned: a change here would give every app a different key. The hash is
    // `printf '%s' 'http://localhost:3100' | shasum -a 256 | cut -c1-32`.
    expect(privacyKeysLabel('http://localhost:3100', 'privacy-pools/v1')).toBe(
      'jaw.id/app-key/9dfdb2d9c0203f548d27a717291a334d/privacy-pools/v1'
    );
  });

  it('gives each origin its own label', () => {
    expect(privacyKeysLabel('https://a.example', 'x/v1')).not.toBe(privacyKeysLabel('https://b.example', 'x/v1'));
    expect(privacyKeysLabel('http://localhost:3100', 'x/v1')).not.toBe(
      privacyKeysLabel('http://localhost:3101', 'x/v1')
    );
  });

  it('reads the same origin the same way however it is spelled', () => {
    expect(privacyKeysLabel('https://A.example:443', 'x/v1')).toBe(privacyKeysLabel('https://a.example', 'x/v1'));
  });
});

describe('privacyKeysLabel refuses origins that cannot hold a key of their own', () => {
  it.each([
    ['a browser extension', 'chrome-extension://abcdefghijklmnop'],
    ['a local file', 'file:///Users/someone/page.html'],
    ['an opaque origin', 'null'],
    ['plain http on a public host', 'http://example.com'],
    ['plain http on a LAN address', 'http://192.168.1.10:3000'],
    ['a data URL', 'data:text/html,hi'],
  ])('%s', (_what, origin) => {
    expect(() => privacyKeysLabel(origin, 'x/v1')).toThrow();
  });

  it('accepts https and local development over http', () => {
    for (const origin of [
      'https://demo.example',
      'http://localhost:3100',
      'http://127.0.0.1:8080',
      'http://[::1]:3000',
    ]) {
      expect(privacyKeysLabel(origin, 'x/v1')).toMatch(/^jaw\.id\/app-key\/[0-9a-f]{32}\/x\/v1$/);
    }
  });

  it('never gives two opaque origins one shared key', () => {
    // Both read as the origin "null"; without the refusal they would derive the same key.
    expect(() => privacyKeysLabel('chrome-extension://aaaa', 'x/v1')).toThrow();
    expect(() => privacyKeysLabel('moz-extension://bbbb', 'x/v1')).toThrow();
  });
});
