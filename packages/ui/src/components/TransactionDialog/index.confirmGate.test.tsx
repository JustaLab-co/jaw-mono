// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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
import { INSUFFICIENT_FUNDS_ERROR } from '../../utils/transactionFailure';
import type { FeeTokenOption } from '../FeeTokenSelector';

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

const usdc = (isSelectable: boolean): FeeTokenOption => ({
  uid: 'usdc',
  symbol: 'USDC',
  address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  decimals: 6,
  balance: 10_000_000n,
  balanceFormatted: '10',
  isNative: false,
  isSelectable,
  gasCostFormatted: '0.02',
  gasCostMaxFormatted: '0.05',
});

let root: Root | null = null;
let container: HTMLDivElement;

async function renderConfirm(over: {
  gasFeeLoading?: boolean;
  estimatingTokenCosts?: boolean;
  funded?: boolean;
  feeToken?: FeeTokenOption;
  previewLoading?: boolean;
  onBehalfOf?: `0x${string}`;
}) {
  container = document.createElement('div');
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <TransactionDialog
        open
        onOpenChange={() => undefined}
        transactions={[{ to: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', value: '0x1', chainId: 8453 }]}
        walletAddress="0x71f2F1c2dc94cDaBFE29Cb355119f8683AE0969b"
        gasFee=""
        gasFeeLoading={over.gasFeeLoading ?? false}
        gasEstimationError={over.funded ? '' : INSUFFICIENT_FUNDS_ERROR}
        sponsored={false}
        feeTokens={[eth(over.funded ? 1_000_000_000_000_000n : 0n), ...(over.feeToken ? [over.feeToken] : [])]}
        selectedFeeToken={over.feeToken}
        isPayingWithErc20={!!over.feeToken}
        estimatingTokenCosts={over.estimatingTokenCosts ?? false}
        assetPreviewLoading={over.previewLoading ?? false}
        onBehalfOf={over.onBehalfOf}
        onConfirm={async () => undefined}
        onCancel={() => undefined}
        isProcessing={false}
        networkName="Base"
        mainnetRpcUrl="https://mainnet.example"
      />
    )
  );
  // The primary action is the last button: Cancel comes first.
  return [...container.querySelectorAll('button')].at(-1)!;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe('TransactionDialog Confirm while the fee is estimating', () => {
  it('enables Confirm once a funded fee has settled', async () => {
    const confirm = await renderConfirm({ funded: true });

    expect(confirm.textContent).toBe('Confirm');
    expect(confirm.disabled).toBe(false);
  });

  it('holds Confirm while gas loads', async () => {
    const confirm = await renderConfirm({ funded: true, gasFeeLoading: true });

    expect(confirm.disabled).toBe(true);
  });

  it('holds Confirm while the fee-token costs load', async () => {
    const confirm = await renderConfirm({ funded: true, estimatingTokenCosts: true });

    expect(confirm.disabled).toBe(true);
  });

  it('holds Confirm without calling the shortfall final while the estimate is pending', async () => {
    const confirm = await renderConfirm({ gasFeeLoading: true });

    expect(confirm.textContent).toBe('Confirm');
    expect(confirm.disabled).toBe(true);
  });

  it('reads Insufficient Funds once the shortfall is settled', async () => {
    const confirm = await renderConfirm({});

    expect(confirm.textContent).toBe('Insufficient Funds');
    expect(confirm.disabled).toBe(true);
  });

  it('enables Confirm with a selected ERC-20 fee the account can pay', async () => {
    const confirm = await renderConfirm({ funded: true, feeToken: usdc(true) });

    expect(confirm.disabled).toBe(false);
  });

  it('holds Confirm on a selected ERC-20 fee that is no longer payable', async () => {
    const confirm = await renderConfirm({ funded: true, feeToken: usdc(false) });

    expect(confirm.disabled).toBe(true);
  });

  // Until the preview has simulated, the estimate counts no outflow, so it can offer a token
  // the batch itself spends.
  it('holds Confirm on a selected ERC-20 fee until the asset preview has run', async () => {
    const confirm = await renderConfirm({ funded: true, feeToken: usdc(true), previewLoading: true });

    expect(confirm.disabled).toBe(true);
  });

  it('says the ERC-20 fee is still estimating while the asset preview holds Confirm', async () => {
    const confirm = await renderConfirm({ funded: true, feeToken: usdc(true), previewLoading: true });

    expect(confirm.textContent).toBe('Estimating...');
    // The fee row, not only the button.
    expect([...container.querySelectorAll('p')].map((p) => p.textContent)).toContain('Estimating...');
    expect(container.textContent).not.toContain('0.02 USDC');
  });

  it('does not hold a coin fee on the asset preview', async () => {
    const confirm = await renderConfirm({ funded: true, previewLoading: true });

    expect(confirm.disabled).toBe(false);
  });

  it('does not hold an ERC-20 fee on the preview under a permission, where it reads the granter', async () => {
    const confirm = await renderConfirm({
      funded: true,
      feeToken: usdc(true),
      previewLoading: true,
      onBehalfOf: '0x2222222222222222222222222222222222222222',
    });

    expect(confirm.disabled).toBe(false);
  });
});
