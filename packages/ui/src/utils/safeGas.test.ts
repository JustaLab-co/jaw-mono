import { describe, expect, it } from 'vitest';
import { intrinsicGas, safeCallGasNeeded } from './safeGas';

describe('intrinsicGas', () => {
  it('is 21,000 plus 4 per zero byte and 16 per other byte of calldata', () => {
    expect(intrinsicGas('0x')).toBe(21_000n);
    expect(intrinsicGas('0x00ff')).toBe(21_020n);
  });
});

describe('safeCallGasNeeded', () => {
  it('is what the simulated call ran on, without the transaction overhead, plus a cold call', () => {
    // 21,000 + 16 + 4 is what the transaction paid before the call ran.
    expect(safeCallGasNeeded([{ data: '0x00ff' }], [51_020n], { batch: false })).toBe(30_000n + 2_600n);
  });

  it("adds the batch's own work and each call of it", () => {
    expect(safeCallGasNeeded([{ data: '0x' }, { data: '0x' }], [31_000n, 21_000n], { batch: true })).toBe(
      10_000n + (10_000n + 2_600n) + (0n + 2_600n)
    );
  });

  it('never counts a call below nothing, nor one the simulation has no gas for', () => {
    expect(safeCallGasNeeded([{ data: '0xffff' }], [21_000n], { batch: false })).toBe(2_600n);
    expect(safeCallGasNeeded([{ data: '0x' }], [], { batch: false })).toBe(2_600n);
  });
});
