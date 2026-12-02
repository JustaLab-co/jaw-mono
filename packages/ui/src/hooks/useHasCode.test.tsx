// @vitest-environment jsdom
// Whether an address has code. The JAW client is the network edge, so it is mocked.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Address } from 'viem';

import { useHasCode, type HasCode } from './useHasCode';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ADDRESS: Address = '0x65Dca2A2E86e9a02A4169dCb0D6dE0a8a2D921e0';
const chain = vi.hoisted(() => ({ code: undefined as string | undefined | Error, asked: 0 }));
vi.mock('../utils/publicClient', () => ({
  getJawPublicClient: () => ({
    getCode: async () => {
      chain.asked += 1;
      if (chain.code instanceof Error) throw chain.code;
      return chain.code;
    },
  }),
}));

let root: Root | null = null;
let seen: HasCode | undefined;
function Probe({ address }: { address?: Address }) {
  seen = useHasCode(address, 84532);
  return null;
}
async function read(address?: Address) {
  const created = createRoot(document.createElement('div'));
  root = created;
  await act(async () => created.render(createElement(Probe, { address })));
  return seen;
}

afterEach(() => {
  const mounted = root;
  if (mounted) act(() => mounted.unmount());
  root = null;
  chain.code = undefined;
  chain.asked = 0;
});

describe('useHasCode', () => {
  it('is none for an account with no code', async () => {
    chain.code = undefined;
    expect(await read(ADDRESS)).toBe('none');
    chain.code = '0x';
    expect(await read(ADDRESS)).toBe('none');
  });

  it('is code for a contract, and for an EIP-7702 delegation', async () => {
    chain.code = '0x6080604052';
    expect(await read(ADDRESS)).toBe('code');
    chain.code = '0xef0100edd160febbd92e350d4d398fb636302fccd67c7e';
    expect(await read(ADDRESS)).toBe('code');
  });

  it('is unavailable when the read fails', async () => {
    chain.code = new Error('HTTP request failed');
    expect(await read(ADDRESS)).toBe('unavailable');
  });

  it('reads nothing with no address', async () => {
    expect(await read()).toBe('loading');
    expect(chain.asked).toBe(0);
  });
});
