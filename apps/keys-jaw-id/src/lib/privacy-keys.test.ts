import { describe, expect, it } from 'vitest';
import { bytesToHex } from 'viem';
import { derivePrfKeys } from '@jaw.id/core/internal';
import { privacyKeysLabel } from './privacy-keys';

const CREDENTIAL_ID = 'AQID';

/** The key a site gets: one passkey (one fixed PRF output) through the real HKDF step. */
async function keyFor(origin: string, purpose: string, prfOutput = new Uint8Array(32).fill(7)): Promise<string> {
  const label = privacyKeysLabel(origin, purpose);
  const getFn = async () => ({
    id: CREDENTIAL_ID,
    getClientExtensionResults: () => ({ prf: { results: { first: new Uint8Array(prfOutput) } } }),
  });
  const { keys } = await derivePrfKeys({ rpId: 'keys.jaw.id', credentialId: CREDENTIAL_ID, getFn }, [label]);
  return bytesToHex(keys[label]);
}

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

describe('the key each origin gets from one passkey', () => {
  it('is fixed for a passkey, origin and purpose', async () => {
    // Pinned: a change to the label, the HKDF salt or the HKDF step gives every app new
    // keys, and its users new, empty private accounts. Computed outside this codebase:
    // HKDF-SHA256 (RFC 5869) with Python's hmac, ikm = 32 bytes of 0x07,
    // salt = "jaw.id/prf/hkdf/v1", info = the label pinned above.
    expect(await keyFor('http://localhost:3100', 'privacy-pools/v1')).toBe(
      '0x847f10f340a21a8ed3143c0cfc5c98c4fdf3980f6cfa1502c28f129f7823fba7'
    );
  });

  // Origins that differ in one part only: scheme, host, subdomain, port, case-insensitive spelling.
  const origins = [
    'https://demo.example',
    'https://www.demo.example',
    'https://demo.example:8443',
    'https://demo.example.com',
    'https://example',
    'https://xn--dem-una.example', // demö.example
    'http://localhost:3100',
    'http://localhost:3101',
    'http://localhost',
    'http://127.0.0.1:3100',
    'http://[::1]:3100',
  ];

  it('is different for every origin', async () => {
    const keys = await Promise.all(origins.map((origin) => keyFor(origin, 'privacy-pools/v1')));
    expect(new Set(keys).size).toBe(origins.length);
  });

  it('is the same for one origin however the browser spells it', async () => {
    expect(await keyFor('https://DEMO.example:443', 'privacy-pools/v1')).toBe(
      await keyFor('https://demo.example', 'privacy-pools/v1')
    );
    expect(await keyFor('https://demö.example', 'privacy-pools/v1')).toBe(
      await keyFor('https://xn--dem-una.example', 'privacy-pools/v1')
    );
  });

  it('is different for each purpose of one origin', async () => {
    const a = await keyFor('https://demo.example', 'privacy-pools/v1');
    expect(await keyFor('https://demo.example', 'privacy-pools/v2')).not.toBe(a);
    expect(await keyFor('https://demo.example', 'other/v1')).not.toBe(a);
  });

  it('cannot be reached by one site naming another site in its purpose', async () => {
    // The origin hash is a fixed 32 hex characters with no "/", so a purpose can never
    // shift where it ends: no origin and purpose pair gives another pair's label.
    const label = privacyKeysLabel('https://a.example', 'privacy-pools/v1');
    expect(label.split('/')).toHaveLength(5);
    expect(await keyFor('https://b.example', 'privacy-pools/v1')).not.toBe(
      await keyFor('https://a.example', 'privacy-pools/v1')
    );
  });

  it('is different for another passkey', async () => {
    expect(await keyFor('https://demo.example', 'privacy-pools/v1', new Uint8Array(32).fill(8))).not.toBe(
      await keyFor('https://demo.example', 'privacy-pools/v1')
    );
  });
});
