import { describe, expect, it } from 'vitest';
import { openerCountry } from './opener-country';

// A raw getter, since \`Headers\` itself trims the whitespace these cases carry.
const withCountry = (value: string) => ({ get: (name: string) => (name === 'x-vercel-ip-country' ? value : null) });

describe('openerCountry', () => {
  it("keeps Vercel's two-letter country code", () => {
    expect(openerCountry(withCountry('AR'))).toBe('AR');
  });

  it('gives nothing when the header is missing', () => {
    expect(openerCountry(new Headers())).toBeUndefined();
  });

  it.each(['', 'ar', 'Ar', 'ARG', 'A', 'A1', 'XX-1', ' AR', 'AR ', 'AR\n', '<s>'])(
    'gives nothing for the header %j',
    (value) => {
      expect(openerCountry(withCountry(value))).toBeUndefined();
    }
  );

  it("reads no other of Vercel's geo headers", () => {
    const headers = new Headers({
      'x-vercel-ip-city': 'Beirut',
      'x-vercel-ip-country-region': 'BA',
      'x-vercel-ip-latitude': '33.89',
      'x-vercel-ip-longitude': '35.50',
    });
    expect(openerCountry(headers)).toBeUndefined();
  });
});
