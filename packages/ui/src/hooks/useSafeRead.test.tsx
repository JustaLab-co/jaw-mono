// @vitest-environment jsdom
// What a Safe reports about itself, and whether it is a Safe this screen supports. The JAW
// client is the network edge, so it is mocked; the reading and the identity check are real.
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
// A Safe 1.5.0 proxy's runtime code, read with `cast code` from a Safe on Base Sepolia.
const PROXY_1_5_0 =
  '0x608060405260005463a619486e60003560e01c14156024578060601b606c5260206060f35b3660008037600080366000845af43d6000803e806040573d6000fd5b3d6000f3fea2646970667358221220e61834ebd2d8cd909d362bf67c47ef58fd665df38e6dd036ce65611101d072e964736f6c63430007060033';
const slot = (address: string) => `0x${address.slice(2).padStart(64, '0')}`;

// A read that fails the way a network error does.
const FAILS = 'request fails';
const chain = vi.hoisted(() => ({
  answers: {} as Record<string, unknown>,
  code: undefined as string | undefined,
  slot0: undefined as string | undefined,
  asked: [] as string[],
}));
vi.mock('../utils/publicClient', () => ({
  getJawPublicClient: () => ({
    readContract: async ({ functionName }: { functionName: string }) => {
      chain.asked.push(functionName);
      if (!(functionName in chain.answers)) throw new Error('execution reverted');
      return chain.answers[functionName];
    },
    getCode: async () => {
      chain.asked.push('getCode');
      if (chain.code === FAILS) throw new Error('HTTP request failed');
      return chain.code;
    },
    getStorageAt: async ({ slot: at }: { slot: string }) => {
      chain.asked.push(`getStorageAt ${at}`);
      if (chain.slot0 === FAILS) throw new Error('HTTP request failed');
      return chain.slot0;
    },
  }),
}));

// The four calls answered as a Safe would. A contract can answer them all, masterCopy() too,
// so only the code and slot 0 decide whether it is a Safe.
const safeAnswers = { VERSION: '1.5.0', getOwners: [OWNER], getThreshold: 1n, nonce: 4n, masterCopy: SAFE_L2_1_5_0 };

let root: Root | null = null;
let seen: SafeRead | undefined;
function Probe({ safe }: { safe?: Address }) {
  seen = useSafeRead(safe, 84532);
  return null;
}
async function read(safe?: Address) {
  // A fresh render each time, so one read never passes on an earlier one's result.
  await act(async () => root?.unmount());
  seen = undefined;
  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root?.render(createElement(Probe, { safe })));
  // eslint-disable-next-line ci-checks/no-swallowed-errors -- a probe still loading is returned as it is
  await vi.waitFor(() => expect(seen?.status).not.toBe('loading'), { timeout: 200 }).catch(() => undefined);
  return seen;
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  seen = undefined;
  chain.answers = {};
  chain.code = undefined;
  chain.slot0 = undefined;
  chain.asked = [];
});

describe('useSafeRead', () => {
  it('reads the version, owners, threshold and nonce, and knows a Safe 1.5.0 by its code and slot 0', async () => {
    chain.answers = safeAnswers;
    chain.code = PROXY_1_5_0;
    chain.slot0 = slot(SAFE_L2_1_5_0);
    const result = await read(SAFE);
    expect(result).toEqual({
      status: 'read',
      version: '1.5.0',
      owners: [OWNER],
      threshold: 1n,
      nonce: 4n,
      implementation: '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e',
    });
    expect(isKnownSafe(result as SafeRead)).toBe(true);
    // Its identity comes from the chain's state, never from asking it masterCopy().
    expect(chain.asked).toEqual(expect.arrayContaining(['getCode', 'getStorageAt 0x0']));
    expect(chain.asked).not.toContain('masterCopy');
  });

  it("does not take a contract that answers every read as a Safe, without a Safe proxy's code", async () => {
    chain.answers = safeAnswers;
    chain.code = '0x6080604052';
    chain.slot0 = slot(SAFE_L2_1_5_0);
    const result = await read(SAFE);
    expect(result).toEqual({ status: 'notSafe', implementation: null, answersLikeSafe: true });
    expect(isKnownSafe(result as SafeRead)).toBe(false);
  });

  it("is not a Safe when its code isn't a Safe's, even when the Safe calls fail", async () => {
    chain.code = '0x6080604052';
    chain.slot0 = slot(SAFE_L2_1_5_0);
    expect(await read(SAFE)).toEqual({ status: 'notSafe', implementation: null, answersLikeSafe: false });
  });

  it('does not take a Safe proxy running another implementation for a supported Safe', async () => {
    chain.answers = safeAnswers;
    chain.code = PROXY_1_5_0;
    chain.slot0 = slot(SAFE_L2_1_4_1);
    expect(await read(SAFE)).toEqual({
      status: 'notSafe',
      implementation: '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762',
      answersLikeSafe: true,
    });
  });

  it('is unavailable, not "not a Safe", when the code or slot 0 can\'t be read', async () => {
    // A failed request says nothing about the address.
    chain.answers = safeAnswers;
    chain.code = FAILS;
    chain.slot0 = slot(SAFE_L2_1_5_0);
    expect(await read(SAFE)).toEqual({ status: 'unavailable' });
    chain.code = PROXY_1_5_0;
    chain.slot0 = FAILS;
    expect(await read(SAFE)).toEqual({ status: 'unavailable' });
  });

  it("is unavailable when a Safe 1.5.0's calls can't be read", async () => {
    chain.answers = { VERSION: '1.5.0', getOwners: [OWNER], getThreshold: 1n };
    chain.code = PROXY_1_5_0;
    chain.slot0 = slot(SAFE_L2_1_5_0);
    expect(await read(SAFE)).toEqual({ status: 'unavailable' });
  });

  it('reads nothing without an address', async () => {
    chain.answers = safeAnswers;
    expect(await read(undefined)).toEqual({ status: 'loading' });
    expect(chain.asked).toEqual([]);
  });
});
