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

function Wallet({
  calls = CALLS,
  feeTokens = [eth, usdc],
}: {
  calls?: TransactionCall[];
  feeTokens?: FeeTokenOption[];
}) {
  const [tokens, setTokens] = useState(feeTokens);
  offered = tokens;
  const preview = useAssetPreview({ account: ACCOUNT, calls, chainId: CHAIN });
  hook = useGasEstimation({
    account,
    transactionCalls: calls,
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
      transactions={calls.map((c) => ({ to: c.to, data: c.data, chainId: CHAIN }))}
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
  it.each([
    ['the node refuses the batch', () => simulate.mockRejectedValue(new SimulationRefusedError()), 0],
    // Three attempts, 3s and 10s apart, all timing out.
    ['the last retry times out', () => simulate.mockRejectedValue(new Error('timeout')), 13_000],
    [
      'the amounts it moves cannot be read',
      () => simulate.mockResolvedValue({ deltas: [], willRevert: false, unreadable: true }),
      0,
    ],
  ])('%s: USDC is not offered and Confirm stays disabled on it', async (_, fail, retryWindow) => {
    fail();
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => root!.render(<Wallet />));
    await advance(0);
    // Picked while the preview runs, when the estimate still reads USDC as payable.
    act(() => hook.setSelectedFeeToken(offered.find((t) => t.symbol === 'USDC')!));

    await advance(retryWindow);
    await advance(0);

    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
    expect(confirm().disabled).toBe(true);
    expect(offered.find((t) => t.symbol === 'USDC')?.isSelectable).toBe(false);
  });
});

describe('a blind asset preview of a batch that only approves or permits USDC', () => {
  const word = (hex: string) => hex.replace(/^0x/, '').padStart(64, '0');
  const APPROVE = ('0x095ea7b3' + word(RECIPIENT) + word('ff')) as `0x${string}`;
  const PERMIT = ('0xd505accf' +
    [ACCOUNT, RECIPIENT, 'ff', 'ff', '1b', '01', '02'].map(word).join('')) as `0x${string}`;

  // The fee row's reason is a Radix tooltip, whose popper measures its content.
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      }
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['approve', APPROVE],
    ['permit', PERMIT],
  ])('%s: USDC stays unpayable without saying the batch spends it', async (_, data) => {
    simulate.mockRejectedValue(new SimulationRefusedError());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(<Wallet calls={[{ to: USDC, value: 0n, data }]} />));
    await advance(0);
    act(() => hook.setSelectedFeeToken(offered.find((t) => t.symbol === 'USDC')!));
    await advance(0);

    expect(confirm().disabled).toBe(true);
    expect(offered.find((t) => t.symbol === 'USDC')?.isSelectable).toBe(false);
    expect(container.textContent).not.toContain('Used by this transaction');
    expect(container.textContent).toContain('Spend not checked');

    const label = [...container.querySelectorAll('p')].find((p) => p.textContent === 'Spend not checked')!;
    const info = label.nextElementSibling!;
    await act(async () => info.dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
    expect(document.body.textContent).toContain(
      "Couldn't check what this transaction spends from USDC. Pick another token to pay with."
    );
    expect(document.body.textContent).not.toContain('spends the USDC');
    container.remove();
  });
});

describe('a blind asset preview with no ETH, where only the USDC the batch calls could pay', () => {
  const word = (hex: string) => hex.replace(/^0x/, '').padStart(64, '0');
  const APPROVE = ('0x095ea7b3' + word(RECIPIENT) + word('ff')) as `0x${string}`;
  const noEth: FeeTokenOption = { ...eth, balance: 0n, balanceFormatted: '0', isSelectable: false };

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      }
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['transfer', TRANSFER_ALL],
    ['approve', APPROVE],
  ])('%s: the fee row says the spend was not checked, not that funds are short', async (_, data) => {
    simulate.mockRejectedValue(new SimulationRefusedError());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(<Wallet calls={[{ to: USDC, value: 0n, data }]} feeTokens={[noEth, usdc]} />));
    await advance(0);
    await advance(0);

    expect(offered.find((t) => t.symbol === 'USDC')?.outflowUnknown).toBe(true);
    expect(confirm().disabled).toBe(true);
    expect(confirm().textContent).not.toBe('Insufficient Funds');
    expect(container.textContent).not.toContain('Insufficient funds');

    const label = [...container.querySelectorAll('p')].find((p) => p.textContent === 'Spend not checked')!;
    expect(label).toBeDefined();
    const info = label.nextElementSibling!;
    await act(async () => info.dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
    expect(document.body.textContent).toContain(
      "Couldn't check what this transaction spends from USDC, and no other token can pay the network fee."
    );
    container.remove();
  });
});

describe('a blind asset preview with no ETH, of a batch that approves both USDC and DAI', () => {
  const DAI = '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb' as Address;
  const word = (hex: string) => hex.replace(/^0x/, '').padStart(64, '0');
  const APPROVE = ('0x095ea7b3' + word(RECIPIENT) + word('ff')) as `0x${string}`;
  const noEth: FeeTokenOption = { ...eth, balance: 0n, balanceFormatted: '0', isSelectable: false };
  const dai: FeeTokenOption = { ...usdc, uid: 'dai', symbol: 'DAI', address: DAI, decimals: 18, balance: 10n ** 19n };

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      }
    );
    vi.mocked(estimateErc20PaymasterCosts).mockImplementation(
      async () =>
        [USDC, DAI].map((tokenAddress) => ({
          tokenAddress,
          tokenCost: 20_000n,
          tokenCostFormatted: '0.02',
          tokenCostMax: 40_000n,
          tokenCostMaxFormatted: '0.04',
          tokenCostApproved: 50_000n,
          tokenCostApprovedFormatted: '0.05',
          hasSufficientBalance: true,
        })) as never
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('names both tokens the preview could not check', async () => {
    simulate.mockRejectedValue(new SimulationRefusedError());
    const calls = [USDC, DAI].map((to) => ({ to, value: 0n, data: APPROVE }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(<Wallet calls={calls} feeTokens={[noEth, usdc, dai]} />));
    await advance(0);
    await advance(0);

    expect(offered.find((t) => t.symbol === 'USDC')?.outflowUnknown).toBe(true);
    expect(offered.find((t) => t.symbol === 'DAI')?.outflowUnknown).toBe(true);
    expect(confirm().disabled).toBe(true);

    const label = [...container.querySelectorAll('p')].find((p) => p.textContent === 'Spend not checked')!;
    expect(label).toBeDefined();
    const info = label.nextElementSibling!;
    await act(async () => info.dispatchEvent(new FocusEvent('focusin', { bubbles: true })));
    expect(document.body.textContent).toContain(
      "Couldn't check what this transaction spends from USDC and DAI, and no other token can pay the network fee."
    );
    container.remove();
  });
});

describe('a blind asset preview of a USDC call, with dust ETH picked and DAI able to pay', () => {
  const DAI = '0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb' as Address;
  const dustEth: FeeTokenOption = { ...eth, balance: 1n, balanceFormatted: '0' };
  const dai: FeeTokenOption = { ...usdc, uid: 'dai', symbol: 'DAI', address: DAI, decimals: 18, balance: 10n ** 19n };

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      }
    );
    vi.mocked(estimateErc20PaymasterCosts).mockImplementation(
      async () =>
        [USDC, DAI].map((tokenAddress) => ({
          tokenAddress,
          tokenCost: 20_000n,
          tokenCostFormatted: '0.02',
          tokenCostMax: 40_000n,
          tokenCostMaxFormatted: '0.04',
          tokenCostApproved: 50_000n,
          tokenCostApprovedFormatted: '0.05',
          hasSufficientBalance: true,
        })) as never
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('blames the ETH balance, not the unchecked USDC', async () => {
    simulate.mockRejectedValue(new SimulationRefusedError());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(<Wallet feeTokens={[dustEth, usdc, dai]} />));
    await advance(0);
    act(() => hook.setSelectedFeeToken(offered.find((t) => t.symbol === 'ETH')!));
    await advance(0);
    await advance(0);

    expect(hook.selectedFeeToken?.symbol).toBe('ETH');
    expect(offered.find((t) => t.symbol === 'USDC')?.outflowUnknown).toBe(true);
    expect(offered.find((t) => t.symbol === 'DAI')?.isSelectable).toBe(true);
    expect(container.textContent).not.toContain('Spend not checked');
    expect(container.textContent).toContain('Insufficient funds');
    expect(confirm().textContent).toBe('Insufficient Funds');
    container.remove();
  });
});
