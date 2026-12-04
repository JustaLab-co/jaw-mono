// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';

vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../hooks/useBridgeContracts', async () => {
  const { snapshotContracts } = await import('../../utils/bridgeCalls/table');
  return { useBridgeContracts: () => ({ contracts: snapshotContracts(), settled: true }) };
});
vi.mock('../../hooks/useBridgeBatch', () => ({
  useBridgeBatch: () => ({ bridge: undefined, tokensAndQuoteChecked: true }),
}));
vi.mock('../../hooks/useAddressIdentities', () => ({
  useAddressIdentity: () => ({}),
  useAddressIdentities: () => ({}),
}));
vi.mock('../../hooks/useReverseIdentity', () => ({ useReverseIdentity: () => ({}) }));
vi.mock('../../hooks/useDecodedCalldata', () => ({ useDecodedCalldata: () => ({}) }));

import { TransactionDialog } from './index';
import { INSUFFICIENT_FUNDS_ERROR } from '../../utils/transactionFailure';
import type { FeeTokenOption } from '../FeeTokenSelector';
import type { AssetDelta } from '../../utils/assetPreview';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const eth = (balance: bigint): FeeTokenOption => ({
  uid: 'eth',
  symbol: 'ETH',
  address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
  decimals: 18,
  balance,
  balanceFormatted: '0',
  isNative: true,
  isSelectable: balance > 0n,
});

const usdcOut: AssetDelta = {
  address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
  symbol: 'USDC',
  decimals: 6,
  diff: -5_000_000n,
  direction: 'out',
  amountFormatted: '5',
  isNative: false,
};

let root: Root | null = null;

async function render(over: { previewError: boolean; funded: boolean; assetsOut?: AssetDelta[] }) {
  act(() => root?.unmount());
  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <TransactionDialog
        open
        onOpenChange={() => undefined}
        transactions={[
          {
            to: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
            data: '0xa9059cbb000000000000000000000000d8da6bf26964af9d7eed9e03e53415d37aa960450000000000000000000000000000000000000000000000000000000000989680',
            chainId: 8453,
          },
        ]}
        walletAddress="0x71f2F1c2dc94cDaBFE29Cb355119f8683AE0969b"
        gasFee={over.funded ? '0.0001' : ''}
        gasFeeLoading={false}
        gasEstimationError={over.funded ? '' : INSUFFICIENT_FUNDS_ERROR}
        sponsored={false}
        feeTokens={[eth(over.funded ? 10n ** 18n : 0n)]}
        estimatingTokenCosts={false}
        assetsOut={over.assetsOut ?? []}
        assetsIn={[]}
        assetPreviewError={over.previewError}
        assetPreviewSimulated={over.previewError && !!over.assetsOut}
        onConfirm={async () => undefined}
        onCancel={() => undefined}
        isProcessing={false}
        networkName="Base"
        mainnetRpcUrl="https://mainnet.example"
      />
    )
  );
  const confirm = [...container.querySelectorAll('button')].at(-1)!;
  return { text: container.textContent ?? '', confirm };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe('TransactionDialog with a failed asset preview', () => {
  it.each([true, false])('shows no simulation notice and leaves Confirm as it was (funded %s)', async (funded) => {
    const failed = await render({ previewError: true, funded });
    const clean = await render({ previewError: false, funded });

    expect(failed.text).not.toContain('Could not simulate');
    expect(failed.text).not.toContain('Balance changes are unknown');
    expect(failed.confirm.disabled).toBe(clean.confirm.disabled);
    expect(failed.confirm.disabled).toBe(!funded);
  });

  it('shows none of the rows of a simulation it could not read in full', async () => {
    const { text } = await render({ previewError: true, funded: true, assetsOut: [usdcOut] });

    expect(text).not.toContain('You send');
    expect(text).not.toContain('Could not simulate');
  });
});
