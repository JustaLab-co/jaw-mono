import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';

vi.mock('../../hooks', () => ({
  useChainIconURI: () => null,
  useFeeTokenPrice: () => undefined,
}));
vi.mock('../../hooks/useDecodedCalldata', () => ({
  useDecodedCalldata: () => ({ clearSigned: null, decoded: null, isLoading: false }),
}));
// The shell's close X and dismissal are what this suite checks, so the mock reports them.
vi.mock('../ShellDialog', () => ({
  ShellDialog: ({
    children,
    onClose,
    dismissable,
  }: {
    children: ReactNode;
    onClose?: () => void;
    dismissable?: boolean;
  }) => (
    <div data-close={onClose ? 'yes' : 'no'} data-dismissable={String(dismissable)}>
      {children}
    </div>
  ),
}));

import { TransactionDialog, transactionSuccessLabel } from './index';

const render = (extra: { isSuccess?: boolean; successLabel?: string; isProcessing?: boolean }) =>
  renderToStaticMarkup(
    <TransactionDialog
      open
      onOpenChange={() => undefined}
      transactions={[{ to: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', value: '0x1', chainId: 84532 }]}
      walletAddress="0x71f2F1c2dc94cDaBFE29Cb355119f8683AE0969b"
      gasFee="0"
      gasFeeLoading={false}
      gasEstimationError=""
      sponsored
      onConfirm={async () => undefined}
      onCancel={() => undefined}
      isProcessing={false}
      networkName="Base Sepolia"
      {...extra}
    />
  );

describe('TransactionDialog success', () => {
  it('shows the success tick and its label once the transaction is delivered', () => {
    const html = render({ isSuccess: true, successLabel: 'Transaction submitted' });
    expect(html).toContain('Transaction submitted');
    expect(html).toContain('jaw-check-pop');
  });

  it('replaces the review screen, so nothing is left to confirm', () => {
    const html = render({ isSuccess: true, successLabel: 'Transaction submitted' });
    expect(html).not.toContain('>Confirm<');
    expect(html).not.toContain('Network fee');
  });

  it('has no close X and cannot be dismissed while the tick shows', () => {
    const html = render({ isSuccess: true, successLabel: 'Transaction submitted' });
    expect(html).toContain('data-close="no"');
    expect(html).toContain('data-dismissable="false"');
  });

  it('shows the review screen with its close X before success', () => {
    const html = render({});
    expect(html).not.toContain('jaw-check-pop');
    expect(html).toContain('data-close="yes"');
  });

  it('shows success over processing when both are set', () => {
    const html = render({ isSuccess: true, isProcessing: true, successLabel: 'Transaction submitted' });
    expect(html).toContain('jaw-check-pop');
    expect(html).not.toContain('Submitting transaction');
  });
});

describe('transactionSuccessLabel', () => {
  it('says confirmed for eth_sendTransaction, which waits for the receipt', () => {
    expect(transactionSuccessLabel('eth_sendTransaction')).toBe('Transaction confirmed');
  });

  it('says submitted for wallet_sendCalls, which returns before the batch is mined', () => {
    expect(transactionSuccessLabel('wallet_sendCalls')).toBe('Transaction submitted');
  });
});
