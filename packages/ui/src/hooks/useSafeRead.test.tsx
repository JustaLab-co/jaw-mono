// @vitest-environment jsdom
// What a Safe reports about itself, and whether it is a Safe this screen supports. The JAW
// client is the network edge, so it is mocked; the reading and the version check are real.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Address } from 'viem';

import { isKnownSafe, useSafeRead, type SafeRead } from './useSafeRead';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAFE: Address = '0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0';
const OWNER: Address = '0xaf75c93ec87616FcF06C13baE41DFF436C49740A';
const SAFE_L2_1_5_0 = '0xedd160febbd92e350d4d398fb636302fccd67c7e';
const SAFE_L2_1_4_1 = '0x29fcb43b46531bca003ddc8fcb67ffe91900c762';

const chain = vi.hoisted(() => ({
  answers: {} as Record<string, unknown>,
  asked: [] as string[],
}));
vi.mock('../utils/publicClient', () => ({
  getJawPublicClient: () => ({
    readContract: async ({ functionName }: { functionName: string }) => {
      chain.asked.push(functionName);
      if (!(functionName in chain.answers)) throw new Error('execution reverted');
      return chain.answers[functionName];
    },
  }),
}));

const safeAnswers = (implementation: string) => ({
  VERSION: '1.5.0',
  getOwners: [OWNER],
  getThreshold: 1n,
  nonce: 4n,
  masterCopy: implementation,
});

let root: Root | null = null;
let seen: SafeRead | undefined;
function Probe({ safe }: { safe?: Address }) {
  seen = useSafeRead(safe, 84532);
  return null;
}
async function read(safe?: Address) {
  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root?.render(createElement(Probe, { safe })));
  await vi.waitFor(() => expect(seen?.status).not.toBe('loading'), { timeout: 200 }).catch(() => undefined);
  return seen;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  seen = undefined;
  chain.answers = {};
  chain.asked = [];
});

describe('useSafeRead', () => {
  it('reads the version, owners, threshold, nonce and implementation, and knows Safe 1.5.0', async () => {
    chain.answers = safeAnswers(SAFE_L2_1_5_0);
    const result = await read(SAFE);
    expect(result).toEqual({
      status: 'read',
      version: '1.5.0',
      owners: [OWNER],
      threshold: 1n,
      nonce: 4n,
      implementation: '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e',
      known: true,
    });
    expect(isKnownSafe(result as SafeRead)).toBe(true);
  });

  it('does not take any other implementation for a supported Safe, even one that answers every read', async () => {
    chain.answers = safeAnswers(SAFE_L2_1_4_1);
    const result = await read(SAFE);
    expect(result?.status === 'read' && result.known).toBe(false);
    expect(isKnownSafe(result as SafeRead)).toBe(false);
  });

  it('is unreadable when any read fails, as for a contract that is not a Safe', async () => {
    chain.answers = { VERSION: '1.5.0', getOwners: [OWNER], getThreshold: 1n, nonce: 4n };
    expect(await read(SAFE)).toEqual({ status: 'unreadable' });
  });

  it('reads nothing without an address', async () => {
    chain.answers = safeAnswers(SAFE_L2_1_5_0);
    expect(await read(undefined)).toEqual({ status: 'loading' });
    expect(chain.asked).toEqual([]);
  });
});
