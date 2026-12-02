import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeFunctionData, parseAbi, type Hex } from 'viem';

const sim = vi.hoisted(() => ({
  result: { status: 'success', gasUsed: 30_000n, data: '0x' } as Record<string, unknown> | Error,
  asked: [] as unknown[],
}));
vi.mock('viem/actions', () => ({
  simulateCalls: async (_client: unknown, args: unknown) => {
    sim.asked.push(args);
    if (sim.result instanceof Error) throw sim.result;
    return { results: [sim.result] };
  },
}));
vi.mock('./publicClient', () => ({ getJawPublicClient: () => ({}) }));

import { calldataFloorGas, checkSafeCallGas, intrinsicGas, safeCallGasBounds, safeCallGasLimit } from './safeGas';

const TOKEN = parseAbi([
  'function transfer(address to, uint256 amount)',
  'function approve(address spender, uint256 amount)',
]);
const SAFE = '0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const RECIPIENT = '0x65Dca2A2E86e9a02A4169dCb0D6dE0a8a2D921e0';
const transfer = (amount: bigint): Hex =>
  encodeFunctionData({ abi: TOKEN, functionName: 'transfer', args: [RECIPIENT, amount] });

afterEach(() => {
  sim.result = { status: 'success', gasUsed: 30_000n, data: '0x' };
  sim.asked = [];
});

describe('intrinsicGas and calldataFloorGas', () => {
  it('are 21,000 plus 4 and 16, or 10 and 40, per zero and other byte of calldata', () => {
    expect(intrinsicGas('0x')).toBe(21_000n);
    expect(intrinsicGas('0x00ff')).toBe(21_020n);
    expect(calldataFloorGas('0x')).toBe(21_000n);
    expect(calldataFloorGas('0x00ff')).toBe(21_050n);
  });
});

describe('safeCallGasLimit', () => {
  it('is what the transaction pays before running, plus safeTxGas', () => {
    const data = transfer(1n);
    expect(safeCallGasLimit({ data, value: 0n }, 23_680n)).toBe(intrinsicGas(data) + 23_680n);
  });

  it('adds the 2,300 a value transfer carries inside the Safe', () => {
    expect(safeCallGasLimit({ data: '0x', value: 1n }, 5_000n)).toBe(21_000n + 5_000n + 2_300n);
  });

  it('is null when the calldata floor is above it, so no run can be held to safeTxGas', () => {
    const data: Hex = `0x${'ff'.repeat(100)}`;
    expect(calldataFloorGas(data) - intrinsicGas(data)).toBe(2_400n);
    expect(safeCallGasLimit({ data, value: 0n }, 2_399n)).toBeNull();
    expect(safeCallGasLimit({ data, value: 0n }, 2_400n)).toBe(calldataFloorGas(data));
  });
});

describe('safeCallGasBounds', () => {
  it("counts a call's run after its refund as the least it needs, and adds the most a refund gives back", () => {
    const data = transfer(1n);
    const ran = 45_047n - intrinsicGas(data);
    expect(safeCallGasBounds([{ data }], [45_047n], { batch: false })).toEqual({
      atLeast: ran,
      atMost: ran + 11_262n,
    });
  });

  // Measured on a Base Sepolia fork with a Safe 1.5.0 and USDC (review on #705): a transfer of
  // part of the balance ran from 23,680; one of the whole balance, which clears its slot and gets
  // a refund, failed at 22,000 and ran at 26,000. Each must fall where the bounds put it.
  it('never says for certain that a call fails when it runs, nor that one fits when it fails', () => {
    const part = safeCallGasBounds([{ data: transfer(1n) }], [45_047n], { batch: false });
    expect(part.atLeast).toBeLessThanOrEqual(23_680n);
    const whole = safeCallGasBounds([{ data: transfer(1_000_000n) }], [40_259n], { batch: false });
    expect(whole.atLeast).toBeLessThanOrEqual(22_000n);
    expect(whole.atMost).toBeGreaterThan(22_000n);
  });

  it('counts a call charged the calldata floor as needing nothing for certain', () => {
    const data: Hex = `0x${'ff'.repeat(100)}`;
    expect(safeCallGasBounds([{ data }], [calldataFloorGas(data)], { batch: false }).atLeast).toBe(0n);
  });

  it('adds, in a batch, a cold call to each target and its own work, to the most only', () => {
    const { atLeast, atMost } = safeCallGasBounds([{ data: '0x' }, { data: '0x' }], [40_000n, 21_000n], {
      batch: true,
    });
    expect(atLeast).toBe(19_000n);
    expect(atMost).toBe(10_000n + (19_000n + 10_000n + 2_600n) + (0n + 5_250n + 2_600n));
  });
});

describe('checkSafeCallGas', () => {
  const check = () =>
    checkSafeCallGas({ safe: SAFE, call: { to: USDC, data: transfer(1n), value: 0n }, gas: 45_000n, chainId: 84532 });

  it('runs the call from the Safe with the gas limit given', async () => {
    expect(await check()).toBe('fits');
    expect(sim.asked).toEqual([{ account: SAFE, calls: [{ to: USDC, data: transfer(1n), value: 0n, gas: 45_000n }] }]);
  });

  it('is outOfGas when the held run reverts', async () => {
    sim.result = { status: 'failure', gasUsed: 45_000n, data: '0x' };
    expect(await check()).toBe('outOfGas');
  });

  it('is unknown when the node refused the call, or the simulation failed', async () => {
    sim.result = { status: 'failure', gasUsed: 0n, data: '0x' };
    expect(await check()).toBe('unknown');
    sim.result = new Error('eth_simulateV1 not supported');
    expect(await check()).toBe('unknown');
  });
});
