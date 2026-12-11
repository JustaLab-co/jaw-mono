// @vitest-environment jsdom
// The asset preview is display only: whatever state it is in, the fee row and Confirm read the
// same as with no preview at all. The fee estimate's own verdict is the only one they show.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import fc from 'fast-check';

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
// The preview's own rows are not under test, only what it could change around them.
vi.mock('./AssetPreview', () => ({ AssetPreview: () => null }));
// Tooltips render inline, so the detail behind a fee warning is compared too.
vi.mock('../ui/tooltip', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return { Tooltip: Pass, TooltipContent: Pass, TooltipProvider: Pass, TooltipTrigger: Pass };
});

import { TransactionDialog } from './index';
import { INSUFFICIENT_FUNDS_ERROR } from '../../utils/transactionFailure';
import type { FeeTokenOption } from '../FeeTokenSelector';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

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

/** What the fee estimate says of USDC, the ERC-20 the batch may also spend. */
const usdc = fc.oneof(
  fc.record({ isSelectable: fc.boolean(), usedByTransaction: fc.boolean(), settled: fc.boolean() }).map(
    ({ isSelectable, usedByTransaction, settled }): FeeTokenOption => ({
      uid: 'usdc',
      symbol: 'USDC',
      address: USDC,
      decimals: 6,
      balance: 10_000_000n,
      balanceFormatted: '10',
      isNative: false,
      isSelectable,
      usedByTransaction: usedByTransaction || undefined,
      gasCostFormatted: '0.02',
      gasCostMaxFormatted: settled ? '0.05' : undefined,
    })
  ),
  fc.boolean().map(
    (estimationReverted): FeeTokenOption => ({
      uid: 'usdc',
      symbol: 'USDC',
      address: USDC,
      decimals: 6,
      balance: 10_000_000n,
      balanceFormatted: '10',
      isNative: false,
      isSelectable: false,
      gasCostFormatted: 'Estimation failed',
      estimationFailure: 'The paymaster did not answer.',
      estimationReverted,
    })
  )
);

const feeState = fc.record({
  coin: fc.constantFrom(0n, 1n, 10n ** 18n),
  gasEstimationError: fc.constantFrom('', INSUFFICIENT_FUNDS_ERROR, 'Estimation failed'),
  gasFeeLoading: fc.boolean(),
  estimatingTokenCosts: fc.boolean(),
  token: fc.option(usdc, { nil: undefined }),
  payWithToken: fc.boolean(),
  onBehalfOf: fc.constantFrom(undefined, '0x2222222222222222222222222222222222222222'),
});

const preview = fc.record({
  assetsOut: fc.array(
    fc.record({
      address: fc.constantFrom(USDC, '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'),
      symbol: fc.constant('USDC'),
      decimals: fc.constant(6),
      diff: fc.bigInt({ min: -(10n ** 12n), max: -1n }),
      direction: fc.constant('out' as const),
      amountFormatted: fc.constant('1'),
      isNative: fc.boolean(),
    }),
    { maxLength: 2 }
  ),
  assetPreviewError: fc.boolean(),
  assetPreviewLoading: fc.boolean(),
  assetPreviewSimulated: fc.boolean(),
  assetPreviewWillRevert: fc.boolean(),
  assetPreviewRevertCause: fc.constantFrom(undefined, 'balance', 'other'),
});

let root: Root | null = null;

type FeeState = typeof feeState extends fc.Arbitrary<infer T> ? T : never;

/** The fee row, the actions under it, and whether Confirm is enabled. */
async function pinned(fee: FeeState, previewProps: object) {
  const container = document.createElement('div');
  root = createRoot(container);
  const selected = fee.payWithToken ? fee.token : undefined;
  await act(async () =>
    root!.render(
      <TransactionDialog
        open
        onOpenChange={() => undefined}
        transactions={[{ to: USDC, value: '0x0', data: '0xa9059cbb', chainId: 8453 }]}
        walletAddress="0x71f2F1c2dc94cDaBFE29Cb355119f8683AE0969b"
        gasFee="0.0001"
        gasFeeLoading={fee.gasFeeLoading}
        gasEstimationError={fee.gasEstimationError}
        sponsored={false}
        feeTokens={[eth(fee.coin), ...(fee.token ? [fee.token] : [])]}
        selectedFeeToken={selected}
        isPayingWithErc20={!!selected}
        estimatingTokenCosts={fee.estimatingTokenCosts}
        onRetryEstimation={() => undefined}
        onBehalfOf={fee.onBehalfOf}
        onConfirm={async () => undefined}
        onCancel={() => undefined}
        isProcessing={false}
        networkName="Base"
        mainnetRpcUrl="https://mainnet.example"
        {...previewProps}
      />
    )
  );
  // The primary action is the last button; the fee row and the actions share its grandparent.
  const confirm = [...container.querySelectorAll('button')].at(-1)!;
  const shown = { text: confirm.parentElement!.parentElement!.textContent, enabled: !confirm.disabled };
  act(() => root?.unmount());
  root = null;
  return shown;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe('TransactionDialog with the asset preview in any state', () => {
  it('shows the same fee row and Confirm as with no preview', async () => {
    await fc.assert(
      fc.asyncProperty(feeState, preview, async (fee, previewProps) => {
        expect(await pinned(fee, previewProps)).toEqual(await pinned(fee, {}));
      }),
      { numRuns: 150 }
    );
  }, 60_000);
});
