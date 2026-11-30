// @vitest-environment jsdom
// The real asset preview and gas estimate, with only the simulation and the paymaster mocked.
// When the preview lands with a batch that spends the whole USDC balance, the estimate has to
// run again before USDC can pay. No commit in between may leave Confirm open for USDC.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, useLayoutEffect } from 'react';
import type { Chain, TokenEstimate } from '@jaw.id/core';
import type { FeeTokenOption } from '@jaw.id/ui';

type DialogProps = {
  gasFeeLoading: boolean;
  estimatingTokenCosts: boolean;
  isPayingWithErc20: boolean;
  selectedFeeToken: FeeTokenOption | null;
  feeTokens?: FeeTokenOption[];
  assetPreviewError?: boolean;
};
/** What the dialog received on each commit. */
let commits: DialogProps[] = [];

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

let simulation = deferred<unknown>();
// The token list lands after the first estimate, as it does on a real network.
let tokenList = deferred<FeeTokenOption[]>();
const simulate = vi.fn(() => simulation.promise);
const estimateErc20 = vi.fn<() => Promise<TokenEstimate[]>>();

vi.mock('../../../../../packages/ui/src/utils/assetPreview', async (importActual) => ({
  ...(await importActual<object>()),
  simulateAssetChanges: () => simulate(),
}));

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const BALANCE = 10_000_000n;

const feeToken = (over: Partial<FeeTokenOption>): FeeTokenOption => ({
  uid: 'usdc',
  symbol: 'USDC',
  address: USDC,
  decimals: 6,
  balance: BALANCE,
  balanceFormatted: '10',
  isNative: false,
  isSelectable: true,
  ...over,
});
// One wei of the coin, so the fee goes to USDC.
const TOKENS = [
  feeToken({
    uid: 'eth',
    symbol: 'ETH',
    address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
    decimals: 18,
    balance: 1n,
    balanceFormatted: '0',
    isNative: true,
  }),
  feeToken({}),
];

vi.mock('@jaw.id/ui', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/ui')>()),
  TransactionDialog: (props: DialogProps) => {
    useLayoutEffect(() => {
      commits.push(props);
    });
    return null;
  },
  loadFeeTokenOptions: () => tokenList.promise,
  usePermissionExecution: () => ({ onBehalfOf: undefined, loading: false, problem: undefined }),
}));

vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  handleGetCapabilitiesRequest: async () => ({ '0x2105': { feeToken: { supported: true } } }),
  estimateErc20PaymasterCosts: () => estimateErc20(),
}));

// One account object across renders, as the real session hook keeps it.
const account = vi.hoisted(() => ({
  calculateGasCost: async () => '0.0002',
  getSmartAccountFor: async () => ({}),
  getChain: () => ({ id: 8453 }),
}));

vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({
    account,
    isLoading: false,
    walletAddress: '0x1111111111111111111111111111111111111111',
  }),
}));

const { TransactionModal } = await import('./index');
const { SimulationRefusedError } = await import('@jaw.id/ui');

const usdcEstimate: TokenEstimate = {
  tokenAddress: USDC,
  symbol: 'USDC',
  decimals: 6,
  paymasterAddress: '0x5555555555555555555555555555555555555555',
  exchangeRate: 1n,
  tokenCost: 20_000n,
  tokenCostFormatted: '0.02',
  tokenCostMax: 40_000n,
  tokenCostMaxFormatted: '0.04',
  tokenCostApproved: 50_000n,
  tokenCostApprovedFormatted: '0.05',
  hasSufficientBalance: true,
};

/** The fee part of the dialog's Confirm rule, for a fee paid in an ERC-20. */
const usdcConfirmable = (p: DialogProps) =>
  !p.gasFeeLoading &&
  !p.estimatingTokenCosts &&
  p.isPayingWithErc20 &&
  !!p.selectedFeeToken?.gasCostMaxFormatted &&
  !!p.selectedFeeToken?.isSelectable;

const renderModal = () =>
  act(async () => {
    root.render(
      <TransactionModal
        transactionRequest={{
          method: 'wallet_sendCalls',
          transactions: [{ to: USDC, data: '0xa9059cbb', value: '0x0', chainId: 8453 }],
          chainId: 8453,
        }}
        chain={{ id: 8453, rpcUrl: 'https://rpc.example' } as Chain}
        apiKey="test-key"
      />
    );
  });

async function flush() {
  for (let i = 0; i < 10; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
}

let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement('div'));
  commits = [];
  simulation = deferred();
  tokenList = deferred();
  simulate.mockClear();
  estimateErc20.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

describe('TransactionModal with the real preview and estimate', () => {
  it('never offers Confirm for a USDC fee the batch drains, before the estimate counts it', async () => {
    estimateErc20.mockResolvedValue([usdcEstimate]);
    await act(async () => {
      root.render(
        <TransactionModal
          transactionRequest={{
            method: 'wallet_sendCalls',
            transactions: [{ to: USDC, data: '0xa9059cbb', value: '0x0', chainId: 8453 }],
            chainId: 8453,
          }}
          chain={{ id: 8453, rpcUrl: 'https://rpc.example' } as Chain}
          apiKey="test-key"
        />
      );
    });
    await flush();
    tokenList.resolve(TOKENS);
    await flush();

    expect(simulate).toHaveBeenCalled();
    const priced = commits.at(-1);
    expect(priced?.selectedFeeToken?.symbol).toBe('USDC');
    expect(priced?.selectedFeeToken?.isSelectable).toBe(true);

    const asked = estimateErc20.mock.calls.length;
    const reestimate = deferred<TokenEstimate[]>();
    estimateErc20.mockReturnValue(reestimate.promise);
    commits = [];
    simulation.resolve({
      deltas: [
        { address: USDC, decimals: 6, diff: -BALANCE, direction: 'out', amountFormatted: '10', isNative: false },
      ],
      willRevert: false,
    });
    await flush();

    expect(estimateErc20).toHaveBeenCalledTimes(asked + 1);
    expect(commits.filter(usdcConfirmable)).toEqual([]);

    reestimate.resolve([usdcEstimate]);
    await flush();

    expect(commits.filter(usdcConfirmable)).toEqual([]);
    expect(commits.at(-1)?.isPayingWithErc20).toBe(false);
  });
});

describe('TransactionModal when the preview fails', () => {
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['the node refuses the batch', () => new SimulationRefusedError(), 0],
    // Three attempts, 3s and 10s apart, all timing out.
    ['the last retry times out', () => new Error('timeout'), 13_000],
  ])('%s: USDC is not offered and Confirm stays closed on it', async (_, failure, retryWindow) => {
    estimateErc20.mockResolvedValue([usdcEstimate]);
    simulate.mockImplementation(() => Promise.reject(failure()));
    await renderModal();
    await advance(0);
    tokenList.resolve(TOKENS);
    await advance(retryWindow);
    await advance(0);

    expect(simulate).toHaveBeenCalledTimes(retryWindow ? 3 : 1);
    const failed = commits.filter((p) => p.assetPreviewError);
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.filter(usdcConfirmable)).toEqual([]);
    expect(commits.at(-1)?.feeTokens?.find((t) => t.symbol === 'USDC')?.isSelectable).toBe(false);
  });
});
