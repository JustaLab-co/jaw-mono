// @vitest-environment jsdom
// Whether a Safe's single call runs held to safeTxGas. The simulation is the network edge, so it
// is mocked.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Address } from 'viem';

import { useSafeCallGasCheck, type SafeCallGasCheck } from './useSafeCallGasCheck';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAFE: Address = '0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0';
const CALL = { to: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address, data: '0x' as const, value: 1n };
const sim = vi.hoisted(() => ({ result: 'fits' as string, asked: [] as unknown[] }));
vi.mock('../utils/safeGas', () => ({
  checkSafeCallGas: async (args: unknown) => {
    sim.asked.push(args);
    return sim.result;
  },
}));

let root: Root | null = null;
let seen: SafeCallGasCheck | undefined;
function Probe(props: { enabled: boolean; gas: bigint | null }) {
  seen = useSafeCallGasCheck({ ...props, safe: SAFE, call: CALL, chainId: 84532 });
  return null;
}
async function check(props: { enabled: boolean; gas: bigint | null }) {
  const created = createRoot(document.createElement('div'));
  root = created;
  await act(async () => created.render(createElement(Probe, props)));
  return seen;
}

afterEach(() => {
  const mounted = root;
  if (mounted) act(() => mounted.unmount());
  root = null;
  sim.result = 'fits';
  sim.asked = [];
});

describe('useSafeCallGasCheck', () => {
  it('answers what the held run says, asking with the gas limit given', async () => {
    expect(await check({ enabled: true, gas: 26_000n })).toBe('fits');
    expect(sim.asked).toEqual([{ safe: SAFE, call: CALL, gas: 26_000n, chainId: 84532, apiKey: undefined }]);
    sim.result = 'outOfGas';
    expect(await check({ enabled: true, gas: 26_000n })).toBe('outOfGas');
  });

  it('runs nothing when not enabled, or with no limit to hold it to', async () => {
    expect(await check({ enabled: false, gas: 26_000n })).toBe('idle');
    expect(await check({ enabled: true, gas: null })).toBe('idle');
    expect(sim.asked).toEqual([]);
  });
});
