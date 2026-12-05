// @vitest-environment jsdom
// The paymaster can refuse a fee token at send time because the calls would leave it short. The
// modal hands that refusal to the real fee estimate and keeps the request open, so the owner sees
// another token and its fee before confirming again. Any other send error still settles it.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { RpcRequestError } from 'viem';
import {
  Erc20EstimationError,
  jawPaymasterUrl,
  standardErrorCodes,
  type Chain,
  type TokenEstimate,
} from '@jaw.id/core';
import type { FeeTokenOption } from '@jaw.id/ui';

type DialogProps = {
  gasFeeLoading: boolean;
  gasEstimationError?: string;
  estimatingTokenCosts: boolean;
  isPayingWithErc20: boolean;
  isProcessing: boolean;
  selectedFeeToken: FeeTokenOption | null;
  feeTokens: FeeTokenOption[];
  onFeeTokenSelect: (token: FeeTokenOption) => void;
  onConfirm: () => Promise<void>;
};
let dialog: DialogProps;

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const DAI = '0x7683022d84F726a96c4A6611cD31DBf5409c0Ac9';
const ETH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

const token = (over: Partial<FeeTokenOption>): FeeTokenOption => ({
  uid: 'usdc',
  symbol: 'USDC',
  address: USDC,
  decimals: 6,
  balance: 10_000_000n,
  balanceFormatted: '10',
  isNative: false,
  isSelectable: true,
  ...over,
});
const coin = (balance: bigint) =>
  token({ uid: 'eth', symbol: 'ETH', address: ETH, decimals: 18, balance, balanceFormatted: '0', isNative: true });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
// The token list lands after the first estimate, as it does on a real network.
let tokenList = deferred<FeeTokenOption[]>();

vi.mock('@jaw.id/ui', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/ui')>()),
  TransactionDialog: (props: DialogProps) => {
    dialog = props;
    return null;
  },
  loadFeeTokenOptions: async () => tokenList.promise,
  useAssetPreview: () => ({ assetsOut: [], assetsIn: [], error: false, loading: false, simulated: true }),
  usePermissionExecution: () => ({ onBehalfOf: undefined, loading: false, problem: undefined }),
}));

const estimateErc20 = vi.fn<() => Promise<TokenEstimate[]>>();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  // TODO(core): drop once @jaw.id/core exports gasLimitsFromCapability.
  gasLimitsFromCapability: (await import('../../testing/gas-limits-standin')).gasLimitsFromCapability,
  handleGetCapabilitiesRequest: async () => ({ '0x14a34': { feeToken: { supported: true } } }),
  estimateErc20PaymasterCosts: () => estimateErc20(),
}));

const account = vi.hoisted(() => ({
  calculateGasCost: async () => '0.0002',
  getSmartAccountFor: async () => ({}),
  getChain: () => ({ id: 84532 }),
  sendCalls: vi.fn(),
  sendTransaction: vi.fn(),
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

const refusal = (tokenAddress: `0x${string}`) =>
  new Erc20EstimationError(
    'userOp',
    new RpcRequestError({
      body: {},
      error: { code: -32602, message: 'insufficient fee balance: 0 < 50000' },
      url: 'https://paymaster.test',
    }),
    tokenAddress
  );

const methods = [
  ['wallet_sendCalls', 'sendCalls'],
  ['eth_sendTransaction', 'sendTransaction'],
] as const;

async function flush() {
  for (let i = 0; i < 10; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
}

let root: Root;
const onError = vi.fn();
const onSuccess = vi.fn();

async function open(method: (typeof methods)[number][0], tokens: FeeTokenOption[]) {
  tokenList = deferred();
  await act(async () => {
    root.render(
      <TransactionModal
        transactionRequest={{
          method,
          transactions: [{ to: USDC, data: '0xa9059cbb', value: '0x0', chainId: 84532 }],
          chainId: 84532,
        }}
        chain={{ id: 84532, rpcUrl: 'https://rpc.example' } as Chain}
        apiKey="test-key"
        onError={onError}
        onSuccess={onSuccess}
      />
    );
  });
  await flush();
  tokenList.resolve(tokens);
  await flush();
}

async function confirm() {
  await act(() => dialog.onConfirm());
  await flush();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement('div'));
  estimateErc20.mockReset();
  estimateErc20.mockResolvedValue([usdcEstimate]);
  account.sendCalls.mockReset();
  account.sendTransaction.mockReset();
  onError.mockReset();
  onSuccess.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

describe('TransactionModal on a fee token the paymaster refuses at send time', () => {
  it.each(methods)(
    'for %s, keeps the request open and moves the owner pick to a token that pays, which the next confirm sends with',
    async (method, send) => {
      // Enough coin to pay, so USDC is only selected because the owner picked it.
      await open(method, [coin(10n ** 16n), token({})]);
      const usdc = dialog.feeTokens.find((t) => t.symbol === 'USDC');
      expect(usdc?.gasCostMaxFormatted).toBeDefined();
      await act(async () => usdc && dialog.onFeeTokenSelect(usdc));
      await flush();
      expect(dialog.selectedFeeToken?.symbol).toBe('USDC');

      account[send].mockRejectedValueOnce(refusal(USDC));
      await confirm();

      // The first send paid with the USDC the owner picked, through the JAW paymaster.
      const first = account[send].mock.calls[0];
      const [url, context] = method === 'wallet_sendCalls' ? [first[2], first[3]] : [first[1], first[2]];
      expect(url).toBe(jawPaymasterUrl(84532, 'test-key'));
      expect((context as { token?: string }).token).toBe(USDC);
      expect(onError).not.toHaveBeenCalled();
      expect(onSuccess).not.toHaveBeenCalled();
      expect(dialog.isProcessing).toBe(false);
      expect(dialog.selectedFeeToken?.symbol).toBe('ETH');
      expect(dialog.gasEstimationError).toBe('');

      account[send].mockResolvedValueOnce(method === 'wallet_sendCalls' ? { id: '0xabc', chainId: 84532 } : '0xabc');
      await confirm();

      expect(account[send]).toHaveBeenCalledTimes(2);
      // The coin pays, so the second send goes through no paymaster.
      const paymasterUrl = account[send].mock.calls[1][method === 'wallet_sendCalls' ? 2 : 1];
      expect(paymasterUrl).toBeUndefined();
      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    }
  );

  it.each(methods)(
    'for %s, keeps the request open on the can-not-pay state when no other token can pay',
    async (method, send) => {
      await open(method, [coin(1n), token({})]);
      expect(dialog.selectedFeeToken?.symbol).toBe('USDC');

      account[send].mockRejectedValueOnce(refusal(USDC));
      await confirm();

      expect(onError).not.toHaveBeenCalled();
      expect(dialog.isProcessing).toBe(false);
      expect(dialog.selectedFeeToken?.isSelectable).not.toBe(true);
      expect(dialog.gasEstimationError).toBe('Insufficient funds');
    }
  );

  it.each(methods)(
    'for %s, settles the request on a refusal naming a token it does not offer',
    async (method, send) => {
      await open(method, [coin(1n), token({})]);

      account[send].mockRejectedValueOnce(refusal(DAI));
      await confirm();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][1]).toBe(standardErrorCodes.rpc.transactionRejected);
    }
  );

  it.each(methods)('for %s, settles the request on any other send error', async (method, send) => {
    await open(method, [coin(1n), token({})]);

    account[send].mockRejectedValueOnce(new Error('execution reverted'));
    await confirm();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][1]).toBe(standardErrorCodes.rpc.internal);
  });
});
