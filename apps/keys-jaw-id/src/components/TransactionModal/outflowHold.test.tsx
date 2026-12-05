// @vitest-environment jsdom
// The real asset preview and gas estimate, with only the simulation and the paymaster mocked.
// Whether a fee token can pay is the fee estimate's call (`feeAfterCalls`). The modal treats the
// asset preview as display only: it never starts an estimate, adds a fee hold of its own or
// changes the selected token. The dialog's own hold while the preview loads is not tested here.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, useLayoutEffect } from 'react';
import type { Chain, TokenEstimate } from '@jaw.id/core';
import type { FeeTokenOption } from '@jaw.id/ui';

type DialogProps = {
  assetPreviewLoading: boolean;
  gasEstimationError: string;
  gasFeeLoading: boolean;
  estimatingTokenCosts: boolean;
  isPayingWithErc20: boolean;
  selectedFeeToken: FeeTokenOption | null;
};
/** What the dialog received on each commit. */
let commits: DialogProps[] = [];

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

let simulation = deferred<unknown>();
// The token list lands after the first estimate, as it does on a real network.
let tokenList = deferred<FeeTokenOption[]>();
const simulate = vi.fn(() => simulation.promise);
const estimateErc20 = vi.fn<() => Promise<TokenEstimate[]>>();

// The preview's own error class, so `instanceof` in the hook holds.
const refused = vi.hoisted(() => ({ error: undefined as unknown as Error }));
vi.mock('../../../../../packages/ui/src/utils/assetPreview', async (importActual) => {
  const actual = await importActual<typeof import('../../../../../packages/ui/src/utils/assetPreview')>();
  refused.error = new actual.SimulationRefusedError();
  return { ...actual, simulateAssetChanges: () => simulate() };
});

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
  // TODO(core): drop once @jaw.id/core exports gasLimitsFromCapability.
  gasLimitsFromCapability: (await import('../../testing/gas-limits-standin')).gasLimitsFromCapability,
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

const covered: TokenEstimate = { ...usdcEstimate, feeAfterCalls: { status: 'covered', balanceAfter: BALANCE } };
// What the estimate returns when the calls leave less USDC than the approved fee.
const short: TokenEstimate = {
  ...usdcEstimate,
  hasSufficientBalance: false,
  feeAfterCalls: { status: 'short', balanceAfter: 0n },
};

// The estimate could not replay the calls (no eth_simulateV1, a timeout, a 7702 sender).
const unchecked: TokenEstimate = { ...usdcEstimate, feeAfterCalls: { status: 'unchecked' } };

// A transfer of the whole USDC balance.
const DRAIN = {
  deltas: [{ address: USDC, decimals: 6, diff: -BALANCE, direction: 'out', amountFormatted: '10', isNative: false }],
  willRevert: false,
};

const PREVIEW = {
  'still loading': () => undefined,
  // A node refusal is final: the preview does not retry it.
  failed: async () => simulation.reject(refused.error),
};

async function flush() {
  for (let i = 0; i < 10; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
}

let root: Root;

async function open() {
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
}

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

describe('TransactionModal leaves fee payability to the estimate, not the asset preview', () => {
  it('a preview that lands with a USDC drain starts no new estimate and keeps USDC as the estimate priced it', async () => {
    estimateErc20.mockResolvedValue([covered]);
    await open();
    const asked = estimateErc20.mock.calls.length;
    expect(asked).toBeGreaterThan(0);

    simulation.resolve(DRAIN);
    await flush();

    expect(simulate).toHaveBeenCalled();
    expect(estimateErc20).toHaveBeenCalledTimes(asked);
    const last = commits.at(-1);
    expect(last?.selectedFeeToken).toMatchObject({ symbol: 'USDC', isSelectable: true, gasCostMaxFormatted: '0.05' });
    expect(last?.estimatingTokenCosts).toBe(false);
  });

  it.each(Object.entries(PREVIEW))(
    'with the preview %s, a USDC the estimate covers is selected and the modal adds no fee hold',
    async (state, preview) => {
      estimateErc20.mockResolvedValue([covered]);
      await open();
      await preview();
      await flush();

      const last = commits.at(-1);
      expect(last?.assetPreviewLoading).toBe(state === 'still loading');
      expect(last?.selectedFeeToken).toMatchObject({ symbol: 'USDC', isSelectable: true, gasCostMaxFormatted: '0.05' });
      expect(last?.isPayingWithErc20).toBe(true);
      expect(last?.estimatingTokenCosts).toBe(false);
      expect(last?.gasFeeLoading).toBe(false);
    }
  );

  // Dust ETH and a USDC the calls leave short: nothing can pay, whatever the preview does.
  it.each(Object.entries(PREVIEW))(
    'with the preview %s, a USDC the estimate finds short is not offered and the fee reads Insufficient funds',
    async (state, preview) => {
      estimateErc20.mockResolvedValue([short]);
      await open();
      await preview();
      await flush();

      const last = commits.at(-1);
      expect(last?.assetPreviewLoading).toBe(state === 'still loading');
      expect(last?.selectedFeeToken ?? null).toBeNull();
      expect(last?.isPayingWithErc20).toBe(false);
      expect(last?.gasEstimationError).toBe('Insufficient funds');
    }
  );

  // Fail open: with no verdict the balance before the calls decides, and the paymaster refuses
  // the token at signing, before the passkey prompt, if the calls leave it short.
  it('a USDC the estimate could not check stays offered, even when the preview shows a drain', async () => {
    estimateErc20.mockResolvedValue([unchecked]);
    await open();
    simulation.resolve(DRAIN);
    await flush();

    const last = commits.at(-1);
    expect(last?.assetPreviewLoading).toBe(false);
    expect(last?.selectedFeeToken).toMatchObject({ symbol: 'USDC', isSelectable: true });
    expect(last?.estimatingTokenCosts).toBe(false);
  });
});
