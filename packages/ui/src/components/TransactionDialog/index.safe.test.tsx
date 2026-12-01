import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { encodeFunctionData, parseAbi } from 'viem';

vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../../hooks/useDecodedCalldata', () => ({
  useDecodedCalldata: () => ({ clearSigned: null, decoded: null, isLoading: false }),
}));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
// Each call is handed to the Safe check, which decides on its own whether it is one.
vi.mock('../SafeTxView', async (importOriginal) => ({
  safeCallTarget: (await importOriginal<typeof import('../SafeTxView')>()).safeCallTarget,
  SafeRequestCall: ({
    to,
    data,
    chainId,
    safeInfo,
  }: {
    to: string;
    data?: string;
    chainId: number;
    safeInfo?: unknown;
  }) => <span data-safe-call="">{`Safe check ${to} ${data} ${chainId}${safeInfo ? ' with read' : ''}`}</span>,
}));
// The Safe read is the network edge: which address it was asked for, and what it answers.
const safeRead = vi.hoisted(() => ({ asked: [] as (string | undefined)[], answer: { status: 'loading' } as object }));
vi.mock('../../hooks/useSafeRead', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useSafeRead')>()),
  useSafeRead: (safe: string | undefined) => {
    safeRead.asked.push(safe);
    return safeRead.answer;
  },
}));

import { TransactionDialog } from './index';

const SAFE = '0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0';
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const ZERO = '0x0000000000000000000000000000000000000000';
// Safe's logo is the only image on the screen in Safe's green, encoded in its data URI.
const SAFE_GREEN = '%2312FF80';

const render = (transactions: { to: string; data?: string; chainId: number }[]) =>
  renderToStaticMarkup(
    <TransactionDialog
      open
      onOpenChange={() => undefined}
      transactions={transactions}
      walletAddress="0xaf75c93ec87616FcF06C13baE41DFF436C49740A"
      gasFee="0"
      gasFeeLoading={false}
      gasEstimationError=""
      sponsored
      onConfirm={async () => undefined}
      onCancel={() => undefined}
      isProcessing={false}
      networkName="Base Sepolia"
    />
  );

describe('TransactionDialog, calls to a Safe', () => {
  it('hands each call to the Safe check, with its target, data and chain', () => {
    const out = render([
      { to: SAFE, data: '0x6a761202', chainId: 84532 },
      { to: TOKEN, data: '0xa9059cbb', chainId: 84532 },
    ]);
    expect(out).toContain(`Safe check ${SAFE} 0x6a761202 84532`);
    expect(out).toContain(`Safe check ${TOKEN} 0xa9059cbb 84532`);
    expect(out.match(/data-safe-call/g)).toHaveLength(2);
  });
});

describe('TransactionDialog, the "To" of a single Safe call', () => {
  const EXEC = encodeFunctionData({
    abi: parseAbi([
      'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)',
    ]),
    args: [TOKEN, 0n, '0x', 0, 0n, 0n, 0n, ZERO, ZERO, '0x'],
  });
  // A Safe 1.5.0 as the chain reports it, or a Safe proxy running another implementation.
  const read = (known: boolean) =>
    known
      ? {
          status: 'read',
          version: '1.5.0',
          owners: [SAFE, TOKEN],
          threshold: 2n,
          nonce: 0n,
          implementation: '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e',
        }
      : { status: 'notSafe', implementation: TOKEN, answersLikeSafe: true };

  it('names a Safe 1.5.0 with its logo, and hands its read on', () => {
    safeRead.answer = read(true);
    const out = render([{ to: SAFE, data: EXEC, chainId: 84532 }]);
    expect(out).toContain('Safe · 0xCebA...bEF0');
    // Executing has its approvals already, so the row doesn't say how many are needed.
    expect(out).not.toContain('owners must approve');
    expect(out).toContain(SAFE_GREEN);
    expect(out).toContain(`Safe check ${SAFE} ${EXEC} 84532 with read`);
  });

  it('says how many owners must approve when the call approves a Safe transaction', () => {
    safeRead.answer = read(true);
    const out = render([{ to: SAFE, data: `0xd4d9bdcd${'11'.repeat(32)}`, chainId: 84532 }]);
    expect(out).toContain('Safe · 0xCebA...bEF0');
    expect(out).toContain('2 of 2 owners must approve');
    expect(out).not.toContain('1.5.0');
  });

  it('does not call it a Safe when it runs anything but Safe 1.5.0', () => {
    safeRead.answer = read(false);
    const out = render([{ to: SAFE, data: EXEC, chainId: 84532 }]);
    expect(out).not.toContain('Safe · 0xCebA');
    expect(out).not.toContain(SAFE_GREEN);
  });

  it('reads nothing for a call that is not a Safe call, or for a batch', () => {
    safeRead.asked.length = 0;
    render([{ to: TOKEN, data: '0xa9059cbb', chainId: 84532 }]);
    render([
      { to: SAFE, data: EXEC, chainId: 84532 },
      { to: TOKEN, data: '0xa9059cbb', chainId: 84532 },
    ]);
    expect(safeRead.asked.every((safe) => safe === undefined)).toBe(true);
  });
});
