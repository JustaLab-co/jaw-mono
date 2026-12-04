import { describe, expect, it } from 'vitest';
import { normalizeDerivePrivacyKeysParams } from './derivePrivacyKeysParams.js';

describe('normalizeDerivePrivacyKeysParams', () => {
    it.each(['privacy-pools/v1', 'backup/v2', 'a/b/c/v10'])('accepts %s', (purpose) => {
        expect(normalizeDerivePrivacyKeysParams([{ purpose }])).toEqual({ purpose });
    });

    it('drops anything but the purpose, so an app cannot name the origin', () => {
        expect(normalizeDerivePrivacyKeysParams([{ purpose: 'x/v1', origin: 'https://other.app' }])).toEqual({
            purpose: 'x/v1',
        });
    });

    it.each([
        ['no params', undefined],
        ['empty list', []],
        ['two params', [{ purpose: 'x/v1' }, {}]],
        ['not an object', ['x/v1']],
        ['missing purpose', [{}]],
        ['no version', [{ purpose: 'privacy-pools' }]],
        ['version 0', [{ purpose: 'x/v0' }]],
        ['uppercase', [{ purpose: 'Privacy/v1' }]],
        ['leading slash', [{ purpose: '/x/v1' }]],
        ['jaw.id prefix', [{ purpose: 'jaw.id/x/v1' }]],
        ['too many segments', [{ purpose: 'a/b/c/d/e/v1' }]],
    ])('refuses %s with -32602', (_, params) => {
        expect(() => normalizeDerivePrivacyKeysParams(params)).toThrow(expect.objectContaining({ code: -32602 }));
    });
});
