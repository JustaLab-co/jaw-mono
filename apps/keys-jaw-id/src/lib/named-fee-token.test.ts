import { beforeEach, describe, expect, it, vi } from 'vitest';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const TOKEN = '0x4444444444444444444444444444444444444444';
const readContract = vi.fn();
const readTokenInfo = vi.fn();

vi.mock('@jaw.id/ui', () => ({ getJawPublicClient: () => ({ readContract }), readTokenInfo }));

const { loadNamedFeeToken } = await import('./named-fee-token');

beforeEach(() => {
  readTokenInfo.mockResolvedValue({ decimals: 6, symbol: 'EURC' });
  readContract.mockResolvedValue(1_500_000n);
});

describe('loadNamedFeeToken', () => {
  it('offers the token with its balance', async () => {
    expect(await loadNamedFeeToken(TOKEN, ACCOUNT, 8453)).toEqual([
      {
        uid: `8453:${TOKEN}`,
        symbol: 'EURC',
        address: TOKEN,
        decimals: 6,
        balance: 1_500_000n,
        balanceFormatted: '1.5',
        isNative: false,
        isSelectable: true,
      },
    ]);
  });

  it.each([
    [0n, false],
    [1n, true],
  ])('a balance of %s can be selected: %s', async (balance, isSelectable) => {
    readContract.mockResolvedValue(balance);
    expect(await loadNamedFeeToken(TOKEN, ACCOUNT, 8453)).toMatchObject([{ balance, isSelectable }]);
  });

  it('refuses a request that names no token, without reading anything', async () => {
    readTokenInfo.mockClear();
    await expect(loadNamedFeeToken(null, ACCOUNT, 8453)).rejects.toThrow('the request names no fee token');
    expect(readTokenInfo).not.toHaveBeenCalled();
  });

  it('refuses a token whose decimals cannot be read', async () => {
    readTokenInfo.mockResolvedValue({ decimals: null, symbol: TOKEN });
    await expect(loadNamedFeeToken(TOKEN, ACCOUNT, 8453)).rejects.toThrow('the fee token could not be read');
  });
});
