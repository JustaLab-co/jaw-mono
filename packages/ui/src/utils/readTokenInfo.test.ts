import { describe, expect, it, vi } from 'vitest';
import { readTokenInfo } from './readTokenInfo';

const TOKEN = '0x3333333333333333333333333333333333333333';

/** A node that answers the decimals of the token, and its symbol when it has one. */
function tokenNode(decimals: number, symbol?: string) {
  const readContract = vi.fn(async ({ address, functionName }) => {
    if (address !== TOKEN) throw new Error('not a read of the token');
    if (functionName === 'decimals') return decimals;
    if (functionName === 'symbol' && symbol) return symbol;
    throw new Error(`unexpected read ${functionName}`);
  });
  return { readContract } as unknown as Parameters<typeof readTokenInfo>[0];
}

describe('readTokenInfo', () => {
  it('answers the decimals and the symbol of the token', async () => {
    expect(await readTokenInfo(tokenNode(6, 'USDC'), TOKEN)).toEqual({ decimals: 6, symbol: 'USDC' });
  });

  it('answers unknown decimals and no symbol when the decimals do not fit a uint8', async () => {
    expect(await readTokenInfo(tokenNode(256, 'USDC'), TOKEN)).toEqual({ decimals: null, symbol: '' });
  });

  it('answers unknown decimals and no symbol when the token has no symbol', async () => {
    expect(await readTokenInfo(tokenNode(6), TOKEN)).toEqual({ decimals: null, symbol: '' });
  });

  it('answers unknown decimals and no symbol when the node fails', async () => {
    const down = { readContract: vi.fn().mockRejectedValue(new Error('unavailable')) };

    expect(await readTokenInfo(down, TOKEN)).toEqual({ decimals: null, symbol: '' });
  });
});
