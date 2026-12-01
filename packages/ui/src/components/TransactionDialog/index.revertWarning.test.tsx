// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';

vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../hooks/useBridgeContracts', () => ({ useBridgeContracts: () => ({ contracts: {}, settled: true }) }));
vi.mock('../../hooks/useBridgeBatch', () => ({
  useBridgeBatch: () => ({ bridge: undefined, tokensAndQuoteChecked: true }),
}));
vi.mock('../../hooks/useAddressIdentities', () => ({
  useAddressIdentity: () => ({}),
  useAddressIdentities: () => ({}),
}));
vi.mock('../../hooks/useReverseIdentity', () => ({ useReverseIdentity: () => ({}) }));
vi.mock('../../hooks/useDecodedCalldata', () => ({ useDecodedCalldata: () => undefined }));

import { TransactionDialog } from './index';
import type { TransactionDialogProps } from './types';

const render = (preview: Partial<TransactionDialogProps>) =>
  renderToStaticMarkup(
    <TransactionDialog
      open
      onOpenChange={() => undefined}
      transactions={[{ to: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', value: '0x1', chainId: 8453 }]}
      walletAddress="0x71f2F1c2dc94cDaBFE29Cb355119f8683AE0969b"
      gasFee="0.0001"
      gasEstimationError=""
      sponsored={false}
      onConfirm={async () => undefined}
      onCancel={() => undefined}
      isProcessing={false}
      networkName="Base"
      assetPreviewSimulated
      {...preview}
    />
  );

const reverts = (assetPreviewRevertReason?: string) =>
  render({ assetPreviewWillRevert: true, assetPreviewRevertCause: 'other', assetPreviewRevertReason });

describe('TransactionDialog likely-to-fail warning', () => {
  it('names the reason the simulation saw', () => {
    const html = reverts('0x19abf40e');
    expect(html).toContain('Transaction is likely to fail');
    expect(html).toContain('Revert reason: 0x19abf40e');
  });

  it('says no reason when the revert gave none', () => {
    const html = reverts();
    expect(html).toContain('Transaction is likely to fail');
    expect(html).not.toContain('Revert reason');
  });

  it('shows no reason without the warning', () => {
    const html = render({ assetPreviewWillRevert: false, assetPreviewRevertReason: 'boom' });
    expect(html).not.toContain('Transaction is likely to fail');
    expect(html).not.toContain('boom');
  });

  it('strips bidi and control characters from a reason the contract wrote', () => {
    const html = reverts('Safe‮ to\u0000 sign');
    expect(html).toContain('Revert reason: Safe to sign');
  });

  it('keeps only printable ASCII, so no invisible or look-alike character reaches the screen', () => {
    const html = reverts('Paused\u061C\u{E0041}\u3164\u115F\u180E\u034F\uFFF9 now\u{1F600}');
    expect(html).toContain('Revert reason: Paused now<');
  });

  it('closes up the spacing of a reason', () => {
    expect(reverts('  Too   little\treceived  ')).toContain('Revert reason: Too little received<');
  });

  it('keeps a reason of exactly the limit whole', () => {
    const html = reverts('x'.repeat(120));
    expect(html).toContain(`Revert reason: ${'x'.repeat(120)}<`);
  });

  it('cuts a long reason short', () => {
    const html = reverts('x'.repeat(500));
    expect(html).toContain(`Revert reason: ${'x'.repeat(120)}…`);
    expect(html).not.toContain('x'.repeat(121));
  });

  it('says no reason when nothing legible is left of it', () => {
    expect(reverts('​‮')).not.toContain('Revert reason');
  });
});

describe('TransactionDialog while a revert is simulated again', () => {
  const confirm = (html: string) => html.match(/<button[^>]*>(Confirm|Simulating\.\.\.)<\/button>/)?.[0] ?? '';

  it('holds Confirm and shows no warning yet', () => {
    const html = render({ assetPreviewSimulated: false, assetPreviewLoading: true, assetPreviewRechecking: true });
    expect(html).not.toContain('Transaction is likely to fail');
    expect(html).toContain('Simulating...');
    expect(confirm(html)).toContain('disabled=""');
  });

  it('lets Confirm go once the verdict is in', () => {
    const html = render({ assetPreviewLoading: false, assetPreviewRechecking: false });
    expect(html).not.toContain('Simulating...');
    expect(confirm(html)).not.toContain('disabled=""');
  });
});
