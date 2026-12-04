import { describe, expect, it } from 'vitest';
import { normalizeGetPrivacyAccountParams } from './getPrivacyAccountParams.js';

describe('normalizeGetPrivacyAccountParams', () => {
    it.each([
        ['no params', undefined],
        ['null', null],
        ['an empty list', []],
        ['one empty object', [{}]],
    ])('accepts %s', (_, params) => {
        expect(normalizeGetPrivacyAccountParams(params)).toEqual({});
    });

    it.each([
        ['an origin, so an app cannot name another site', [{ origin: 'https://other.app' }]],
        ['a purpose from the old derive method', [{ purpose: 'privacy-pools/v1' }]],
        ['two params', [{}, {}]],
        ['a bare string', ['privacy-pools/v1']],
        ['an object instead of a list', { origin: 'https://other.app' }],
    ])('refuses %s with -32602', (_, params) => {
        expect(() => normalizeGetPrivacyAccountParams(params)).toThrow(expect.objectContaining({ code: -32602 }));
    });
});
