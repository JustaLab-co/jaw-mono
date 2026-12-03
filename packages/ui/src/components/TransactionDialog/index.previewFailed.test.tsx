// @vitest-environment jsdom
// The asset preview, the fee estimate and the dialog wired the way ReactUIHandler wires them, for
// a batch that sends the whole USDC balance of the account that would pay the fee in USDC.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Address } from 'viem';
import type { Account } from '@jaw.id/core';

vi.mock('@jaw.id/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@jaw.id/core')>()),
  estimateErc20PaymasterCosts: vi.fn(),
}));
const simulate = vi.fn();
vi.mock('../../utils/assetPreview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/assetPreview')>()),
  simulateAssetChanges: (...args: unknown[]) => simulate(...args),
}));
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
vi.mock('../../hooks/useDecodedCalldata', () => ({ useDecodedCalldata: () => ({}) }));

import { estimateErc20PaymasterCosts } from '@jaw.id/core';
import { TransactionDialog } from './index';
import { useAssetPreview } from '../../hooks/useAssetPreview';
import { useGasEstimation, type UseGasEstimationResult, type TransactionCall } from '../../hooks/useGasEstimation';
import { SimulationRefusedError } from '../../utils/assetPreview';
import type { FeeTokenOption } from '../FeeTokenSelector';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHAIN = 84532;
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const ACCOUNT = '0x71f2F1c2dc94cDaBFE29Cb355119f8683AE0969b' as Address;
const RECIPIENT = '0x1111111111111111111111111111111111111111';
const TRANSFER_ALL = ('0xa9059cbb' +
  RECIPIENT.slice(2).padStart(64, '0') +
  (10_000_000).toString(16).padStart(64, '0')) as `0x${string}`;
const CALLS: TransactionCall[] = [{ to: USDC, value: 0n, data: TRANSFER_ALL }];

const account = {
  calculateGasCost: async () => '0.0002',
  getSmartAccountFor: async () => ({}),
  getChain: () => ({ id: CHAIN }),
} as unknown as Account;

const eth: FeeTokenOption = {
  uid: 'eth',
  symbol: 'ETH',
  address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
  decimals: 18,
  balance: 10n ** 18n,
  balanceFormatted: '1',
  isNative: true,
  isSelectable: true,
};
const usdc: FeeTokenOption = {
  uid: 'usdc',
  symbol: 'USDC',
  address: USDC,
  decimals: 6,
  balance: 10_000_000n,
  balanceFormatted: '10',
  isNative: false,
  isSelectable: true,
};

let hook: UseGasEstimationResult;
let offered: FeeTokenOption[];

function Wallet() {
  const [tokens, setTokens] = useState([eth, usdc]);
  offered = tokens;
  const preview = useAssetPreview({ account: ACCOUNT, calls: CALLS, chainId: CHAIN });
  hook = useGasEstimation({
    account,
    transactionCalls: CALLS,
    chainId: CHAIN,
    apiKey: 'test-key',
    feeTokens: tokens,
    onFeeTokensUpdate: setTokens,
    assetsOut: preview.simulated ? preview.assetsOut : undefined,
    previewFailed: preview.error,
  });
  return (
    <TransactionDialog
      open
      onOpenChange={() => undefined}
      transactions={[{ to: USDC, data: TRANSFER_ALL, chainId: CHAIN }]}
      walletAddress={ACCOUNT}
      gasFee={hook.gasFee}
      gasFeeLoading={hook.gasFeeLoading}
      gasEstimationError={hook.gasEstimationError}
      sponsored={false}
      feeTokens={tokens}
      selectedFeeToken={hook.selectedFeeToken}
      isPayingWithErc20={hook.isPayingWithErc20}
      estimatingTokenCosts={hook.estimatingTokenCosts}
      assetPreviewError={preview.error}
      assetPreviewLoading={preview.loading}
      assetPreviewSimulated={preview.simulated}
      onConfirm={async () => undefined}
      onCancel={() => undefined}
      isProcessing={false}
      networkName="Base Sepolia"
      mainnetRpcUrl="https://mainnet.example"
    />
  );
}

let root: Root | null = null;
let container: HTMLDivElement;
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
// The primary action is the last button: Cancel comes first.
const confirm = () => [...container.querySelectorAll('button')].at(-1)!;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  simulate.mockReset();
  vi.mocked(estimateErc20PaymasterCosts).mockResolvedValue([
    {
      tokenAddress: USDC,
      tokenCost: 20_000n,
      tokenCostFormatted: '0.02',
      tokenCostMax: 40_000n,
      tokenCostMaxFormatted: '0.04',
      tokenCostApproved: 50_000n,
      tokenCostApprovedFormatted: '0.05',
      hasSufficientBalance: true,
    },
  ] as never);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a blind asset preview of a batch that calls the fee token', () => {
  // A pick made after the preview failed meets no later estimate and stays, Confirm disabled.
  // One made while the preview still retries is handed back when its failure re-runs the estimate.
  it.each([
    ['the node refuses the batch', () => simulate.mockRejectedValue(new SimulationRefusedError()), 0, 'USDC'],
    // Three attempts, 3s and 10s apart, all timing out.
    ['the last retry times out', () => simulate.mockRejectedValue(new Error('timeout')), 13_000, 'ETH'],
    [
      'the amounts it moves cannot be read',
      () => simulate.mockResolvedValue({ deltas: [], willRevert: false, unreadable: true }),
      0,
      'USDC',
    ],
  ])('%s: USDC is not offered and Confirm never pays with it', async (_, fail, retryWindow, selected) => {
    fail();
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => root!.render(<Wallet />));
    await advance(0);
    // Picked while the estimate still reads USDC as payable.
    act(() => hook.setSelectedFeeToken(offered.find((t) => t.symbol === 'USDC')!));

    await advance(retryWindow);
    await advance(0);

    expect(hook.selectedFeeToken?.symbol).toBe(selected);
    expect(confirm().disabled).toBe(selected === 'USDC');
    expect(offered.find((t) => t.symbol === 'USDC')?.isSelectable).toBe(false);
  });
});
