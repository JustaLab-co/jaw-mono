import { describe, expect, it } from 'vitest';
import { encodeFunctionData, parseAbi } from 'viem';
import { gasBeforeRefund, intrinsicGas, safeCallGasNeeded } from './safeGas';

const TOKEN = parseAbi([
  'function transfer(address to, uint256 amount)',
  'function approve(address spender, uint256 amount)',
]);
const RECIPIENT = '0x65Dca2A2E86e9a02A4169dCb0D6dE0a8a2D921e0';

describe('intrinsicGas', () => {
  it('is 21,000 plus 4 per zero byte and 16 per other byte of calldata', () => {
    expect(intrinsicGas('0x')).toBe(21_000n);
    expect(intrinsicGas('0x00ff')).toBe(21_020n);
  });
});

describe('gasBeforeRefund', () => {
  it('is at most a quarter more than the gas used, since the refund is at most a fifth of it', () => {
    expect(gasBeforeRefund(40_000n)).toBe(50_000n);
    expect(gasBeforeRefund(1n)).toBe(2n);
    expect(gasBeforeRefund(0n)).toBe(0n);
  });
});

describe('safeCallGasNeeded', () => {
  it("is a single call's gas before its refund, without what the transaction paid before it ran", () => {
    // 21,000 + 16 + 4 is what the transaction paid before the call ran.
    expect(safeCallGasNeeded([{ data: '0x00ff' }], [40_000n], { batch: false })).toBe(50_000n - 21_020n);
  });

  it('adds, in a batch, its own work and a cold call to each target', () => {
    expect(safeCallGasNeeded([{ data: '0x' }, { data: '0x' }], [40_000n, 21_000n], { batch: true })).toBe(
      10_000n + (29_000n + 2_600n) + (5_250n + 2_600n)
    );
  });

  it('never counts a call below nothing, nor one the simulation has no gas for', () => {
    expect(safeCallGasNeeded([{ data: '0xffff' }], [16_000n], { batch: false })).toBe(0n);
    expect(safeCallGasNeeded([{ data: '0x' }], [], { batch: false })).toBe(0n);
  });

  // Measured on a Base Sepolia fork with a Safe 1.5.0 and USDC (review on #705): calls that clear
  // a storage slot get a refund, so their gasUsed is below what they need when given exactly
  // safeTxGas. Each failed on chain at the safeTxGas given here.
  it("covers a transfer of the Safe's whole balance, which clears its slot and failed with 22,000", () => {
    const data = encodeFunctionData({ abi: TOKEN, functionName: 'transfer', args: [RECIPIENT, 1_000_000n] });
    expect(safeCallGasNeeded([{ data }], [40_259n], { batch: false })).toBeGreaterThan(22_000n);
  });

  it('covers revoking an allowance, which clears its slot and failed with 16,000', () => {
    const data = encodeFunctionData({ abi: TOKEN, functionName: 'approve', args: [RECIPIENT, 0n] });
    // gasUsed as simulated: the estimate before this change, 14,541, was it less the intrinsic gas.
    const gasUsed = 14_541n + intrinsicGas(data) - 2_600n;
    expect(safeCallGasNeeded([{ data }], [gasUsed], { batch: false })).toBeGreaterThan(16_000n);
  });
});
