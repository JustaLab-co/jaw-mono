import { describe, expect, it } from 'vitest';
import { SAFE_LOGO_URL, safeFactoryAvatar } from './safeLogo';

describe('safeFactoryAvatar', () => {
  it("gives Safe's embedded logo for one of Safe's factories, in any case", () => {
    expect(safeFactoryAvatar('0x14F2982D601c9458F93bd70B218933A6f8165e7b')).toBe(SAFE_LOGO_URL);
    expect(safeFactoryAvatar('0x14f2982d601c9458f93bd70b218933a6f8165e7b')).toBe(SAFE_LOGO_URL);
    expect(SAFE_LOGO_URL.startsWith('data:image/svg+xml')).toBe(true);
  });

  it('gives nothing for any other address', () => {
    expect(safeFactoryAvatar('0x036CbD53842c5426634e7929541eC2318f3dCF7e')).toBeUndefined();
    expect(safeFactoryAvatar(undefined)).toBeUndefined();
  });
});
