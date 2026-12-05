// @vitest-environment jsdom
// Executes the fee-selection paths of useGasEstimation with realistic calldata (a USDC
// transfer from a USDC-only account) and scripted bundler outcomes, covering the
// auto-switch rules: prefund errors and unrecognized ETH-estimation failures fall back to
// an ERC-20 whose paymaster estimate succeeded (proven by its priced ceiling), while call
// reverts and balance shortfalls are reported instead of re-routed, and a user's own token
// choice survives a re-estimation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { HttpRequestError, RpcRequestError, TimeoutError, type Address } from 'viem';
import { getUserOperationError } from 'viem/account-abstraction';
import fc from 'fast-check';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@jaw.id/core', async (importOriginal) => ({
  Erc20EstimationError: (await importOriginal<typeof import('@jaw.id/core')>()).Erc20EstimationError,
  fetchTokenQuotes: (await importOriginal<typeof import('@jaw.id/core')>()).fetchTokenQuotes,
  estimateErc20PaymasterCosts: vi.fn(),
  jawPaymasterUrl: (chainId: number, apiKey?: string) =>
    `https://paymaster.test?chainId=${chainId}${apiKey ? `&api-key=${apiKey}` : ''}`,
}));

import {
  Erc20EstimationError,
  estimateErc20PaymasterCosts,
  fetchTokenQuotes,
  type UserOpGasLimits,
} from '@jaw.id/core';
import type { Account } from '@jaw.id/core';
import { useGasEstimation, type UseGasEstimationResult, type TransactionCall } from './useGasEstimation';
import type { FeeTokenOption } from '../components/FeeTokenSelector';
import type { AssetDelta } from '../utils/assetPreview';
import { INSUFFICIENT_FUNDS_ERROR, resolveFeeBlock } from '../utils/transactionFailure';

const erc20Mock = vi.mocked(estimateErc20PaymasterCosts);

// Base Sepolia USDC, and a plain ERC-20 transfer of 1 USDC — the calldata a
// USDC-only account would actually submit.
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const USDT = '0xdAC17F958D2ee523a2206206994597C13D831ec7' as Address;
const RECIPIENT = '0x1111111111111111111111111111111111111111';
const TRANSFER_CALLDATA = ('0xa9059cbb' +
  RECIPIENT.slice(2).padStart(64, '0') +
  (1_000_000).toString(16).padStart(64, '0')) as `0x${string}`;
const CALLS: TransactionCall[] = [{ to: USDC, value: 0n, data: TRANSFER_CALLDATA }];

/** A bundler JSON-RPC error as viem's `prepareUserOperation` throws it. */
const bundlerError = (code: number, message: string) =>
  getUserOperationError(new RpcRequestError({ body: {}, error: { code, message }, url: 'https://bundler.test' }), {
    callData: '0x',
    sender: RECIPIENT,
  } as Parameters<typeof getUserOperationError>[1]);

/** What core throws when the quote endpoint answers `response`, from the real quote request. */
const quoteFailure = async (response: Response) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response)
  );
  const cause = await fetchTokenQuotes('https://paymaster.test?chainId=84532', 84532, [USDC]).catch((e: unknown) => e);
  vi.unstubAllGlobals();
  return new Erc20EstimationError('quote', cause);
};
/** A JSON-RPC error envelope with `code`. */
const rpcEnvelope = (code: number, message: string) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code, message } }));
/** A JSON-RPC error from the paymaster in the userOp phase, as viem throws it. */
const paymasterRpcError = (code: number, message: string) =>
  new Erc20EstimationError(
    'userOp',
    new RpcRequestError({ body: {}, error: { code, message }, url: 'https://paymaster.test' })
  );

const makeAccount = (calculateGasCost: () => Promise<string>): Account =>
  ({
    calculateGasCost,
    getSmartAccountFor: async () => ({}),
    getChain: () => ({ id: 84532 }),
  }) as unknown as Account;

const token = (over: Partial<FeeTokenOption>): FeeTokenOption => ({
  uid: over.symbol ?? 'tok',
  symbol: 'USDC',
  address: USDC,
  decimals: 6,
  balance: 10_000_000n,
  balanceFormatted: '10',
  isNative: false,
  // The producer's pre-estimation heuristic (balance >= 0.5) — NOT proof it can pay.
  isSelectable: true,
  ...over,
});

const nativeEth = (balance: bigint) =>
  token({
    symbol: 'ETH',
    address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
    decimals: 18,
    balance,
    balanceFormatted: balance > 0n ? '1' : '0',
    isNative: true,
    isSelectable: balance > 0n,
  });

// "Up to" is the approved amount, a quarter over the ceiling.
const usdcEstimate = {
  tokenAddress: USDC,
  tokenCostFormatted: '0.02',
  tokenCostMax: 40_000n,
  tokenCostMaxFormatted: '0.04',
  tokenCostApproved: 50_000n,
  tokenCostApprovedFormatted: '0.05',
  hasSufficientBalance: true,
};
const usdtEstimate = { ...usdcEstimate, tokenAddress: USDT };

let hook: UseGasEstimationResult;
let tokensNow: FeeTokenOption[];
/** Each render's selection next to the list it rendered with. */
let renders: Array<{ selected: FeeTokenOption | null; tokens: FeeTokenOption[] }> = [];

// What the dialog's fee row would report for the hook's current output.
const blockNow = () =>
  resolveFeeBlock({
    feeTokens: tokensNow,
    gasEstimationError: hook.gasEstimationError,
    sponsored: false,
    isPayingWithErc20: hook.isPayingWithErc20,
    pending: hook.gasFeeLoading || hook.estimatingTokenCosts,
  }).blockReason;

let setTokensExternally: (tokens: FeeTokenOption[]) => void;
let setCallsExternally: (calls: TransactionCall[]) => void;
let setApiKeyExternally: (apiKey: string) => void;
let setAssetsOutExternally: (assetsOut: AssetDelta[] | undefined) => void;
/** Hook options a test sets before mounting; reset before each test. */
let probeOptions: { previewFailed?: boolean; permissionId?: `0x${string}`; gas?: UserOpGasLimits } = {};

function Probe({
  account,
  initialTokens,
  initialCalls = CALLS,
  isSponsored = false,
  permissionId,
  initialAssetsOut,
}: {
  account: Account;
  initialTokens: FeeTokenOption[];
  initialCalls?: TransactionCall[];
  isSponsored?: boolean;
  permissionId?: `0x${string}`;
  initialAssetsOut?: AssetDelta[];
}) {
  const [assetsOut, setAssetsOut] = useState(initialAssetsOut);
  setAssetsOutExternally = setAssetsOut;
  const [tokens, setTokens] = useState(initialTokens);
  const [calls, setCalls] = useState(initialCalls);
  const [apiKey, setApiKey] = useState('test-key');
  tokensNow = tokens;
  setTokensExternally = setTokens;
  setCallsExternally = setCalls;
  setApiKeyExternally = setApiKey;
  hook = useGasEstimation({
    account,
    transactionCalls: calls,
    chainId: 84532,
    apiKey,
    feeTokens: tokens,
    isSponsored,
    permissionId,
    assetsOut,
    onFeeTokensUpdate: setTokens,
    ...probeOptions,
  });
  renders.push({ selected: hook.selectedFeeToken, tokens });
  return null;
}

let root: Root | null = null;

async function mount(
  account: Account,
  initialTokens: FeeTokenOption[],
  initialCalls?: TransactionCall[],
  initialAssetsOut?: AssetDelta[]
) {
  root = createRoot(document.createElement('div'));
  await act(async () => {
    root!.render(createElement(Probe, { account, initialTokens, initialCalls, initialAssetsOut }));
  });
  await settle();
}

/** What the asset preview says the batch moves out of the account in `address`. */
const spends = (address: string, amount: bigint): AssetDelta => ({
  address,
  decimals: 6,
  diff: -amount,
  direction: 'out',
  amountFormatted: '',
  isNative: false,
});

async function flush() {
  for (let i = 0; i < 20; i++) await act(() => Promise.resolve());
}

async function settle() {
  for (let i = 0; i < 20 && hook.gasFeeLoading; i++) {
    await act(() => Promise.resolve());
  }
  expect(hook.gasFeeLoading).toBe(false);
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  probeOptions = {};
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  vi.restoreAllMocks();
});

describe('useGasEstimation fee-token selection', () => {
  it('funded account, clean estimation: auto-selects native', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(
      makeAccount(async () => '0.0002'),
      [nativeEth(10n ** 18n), token({})]
    );

    expect(hook.gasFee).toBe('0.0002');
    expect(hook.gasEstimationError).toBe('');
    expect(hook.selectedFeeToken?.isNative).toBe(true);
    expect(hook.isPayingWithErc20).toBe(false);
  });

  it('USDC-only account, AA21 prefund error: auto-switches to USDC', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(
      makeAccount(async () => {
        throw new Error("UserOperation reverted during simulation: AA21 didn't pay prefund");
      }),
      [nativeEth(0n), token({})]
    );

    expect(hook.gasEstimationError).toBe('');
    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
    expect(hook.isPayingWithErc20).toBe(true);
    expect(hook.selectedFeeToken?.gasCostMaxFormatted).toBe('0.05');
    expect(hook.selectedFeeToken?.gasCostMax).toBe(50_000n);
  });

  it('USDC-only account, unrecognized bundler wording: still auto-switches to the proven USDC', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(
      makeAccount(async () => {
        throw new Error('bundler rejected the operation: gas prefund could not be covered by sender');
      }),
      [nativeEth(0n), token({})]
    );

    expect(hook.gasEstimationError).toBe('');
    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
    expect(hook.isPayingWithErc20).toBe(true);
  });

  it('call revert fails both paths: reports failure, never re-routes the fee', async () => {
    const revert = new Error('execution reverted: INSUFFICIENT_OUTPUT_AMOUNT');
    erc20Mock.mockRejectedValue(revert);
    await mount(
      makeAccount(async () => {
        throw revert;
      }),
      [nativeEth(0n), token({})]
    );

    expect(hook.gasEstimationError).toBe('Failed to estimate gas');
    expect(hook.selectedFeeToken).toBeNull();
    // The rejected ERC-20 estimation must strip the heuristic selectability.
    expect(tokensNow.find((t) => !t.isNative)?.isSelectable).toBe(false);
  });

  it('ETH empty and the USDC estimation reverts: the USDC option carries the reason', async () => {
    erc20Mock.mockRejectedValue(new Error('execution reverted: Across quote expired\nVersion: viem'));
    await mount(
      makeAccount(async () => {
        throw new Error("UserOperation reverted during simulation: AA21 didn't pay prefund");
      }),
      [nativeEth(0n), token({})]
    );

    expect(console.error).toHaveBeenCalledWith(
      '[useGasEstimation] ERC-20 estimation failed:',
      expect.objectContaining({ message: expect.stringContaining('Across quote expired') })
    );
    expect(tokensNow.find((t) => !t.isNative)?.estimationFailure).toBe('execution reverted: Across quote expired');
  });

  it('a prefund error on the USDC leg is a shortfall and carries no estimation failure', async () => {
    erc20Mock.mockRejectedValue(new Error("AA21 didn't pay prefund"));
    await mount(
      makeAccount(async () => {
        throw new Error("AA21 didn't pay prefund");
      }),
      [nativeEth(0n), token({})]
    );

    expect(tokensNow.find((t) => !t.isNative)?.estimationFailure).toBeUndefined();
    expect(hook.gasEstimationError).toBe('Insufficient funds');
  });

  it('a retry that succeeds clears the failure', async () => {
    erc20Mock.mockRejectedValueOnce(new Error('execution reverted'));
    await mount(
      makeAccount(async () => {
        throw new Error("AA21 didn't pay prefund");
      }),
      [nativeEth(0n), token({})]
    );
    expect(tokensNow.find((t) => !t.isNative)?.estimationFailure).toBeDefined();

    erc20Mock.mockResolvedValue([usdcEstimate]);
    await act(async () => hook.refetch());
    await flush();
    expect(tokensNow.find((t) => !t.isNative)?.estimationFailure).toBeUndefined();
  });

  it('balance-classified revert: reports Insufficient funds even with a proven USDC available', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(
      makeAccount(async () => {
        throw new Error('execution reverted: ERC20: transfer amount exceeds balance');
      }),
      [nativeEth(0n), token({})]
    );

    expect(hook.gasEstimationError).toBe('Insufficient funds');
    expect(hook.selectedFeeToken).toBeNull();
  });

  it('unknown error with only heuristic selectability (no ceiling): no auto-switch', async () => {
    // Estimation "succeeds" but returns nothing for the token — its isSelectable stays the
    // pre-estimation balance heuristic, which must not count as proof it can pay.
    erc20Mock.mockResolvedValue([]);
    await mount(
      makeAccount(async () => {
        throw new Error('Internal JSON-RPC error');
      }),
      [nativeEth(0n), token({})]
    );

    expect(hook.gasEstimationError).toBe('Failed to estimate gas');
    expect(hook.selectedFeeToken).toBeNull();
  });

  it('a token picked while estimation is in flight survives its completion', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    let resolveEth!: (v: string) => void;
    const account = makeAccount(() => new Promise<string>((r) => (resolveEth = r)));
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(createElement(Probe, { account, initialTokens: [nativeEth(10n ** 18n), token({})] }));
    });

    // ETH estimation still pending — the user picks USDC now.
    const usdc = tokensNow.find((t) => !t.isNative)!;
    act(() => hook.setSelectedFeeToken(usdc));
    expect(hook.selectedFeeToken?.symbol).toBe('USDC');

    await act(async () => resolveEth('0.0002'));
    await settle();

    // Completion must not resurrect the stale "nothing selected" auto-pick of native.
    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
    expect(hook.isPayingWithErc20).toBe(true);
  });

  // PR 653 review: a token picked on its balance alone, which then gets no quote,
  // must not stay marked payable with no cost.
  it('a token picked before the estimate that then gets no quote hands the choice back', async () => {
    let resolveErc20!: (v: never[]) => void;
    erc20Mock.mockReturnValue(new Promise((r) => (resolveErc20 = r)));
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(
        createElement(Probe, {
          account: makeAccount(async () => '0.0002'),
          initialTokens: [nativeEth(10n ** 18n), token({})],
        })
      );
    });

    // The ERC-20 estimate is still pending — the user picks USDC on its balance.
    const usdc = tokensNow.find((t) => !t.isNative)!;
    expect(usdc.isSelectable).toBe(true);
    expect(usdc.gasCostFormatted).toBeUndefined();
    act(() => hook.setSelectedFeeToken(usdc));

    await act(async () => resolveErc20([]));
    await flush();

    expect(tokensNow.find((t) => !t.isNative)?.isSelectable).toBe(false);
    expect(hook.selectedFeeToken?.isNative).toBe(true);
  });

  it('keeps the last error while a retry runs, and resolves refetch when the run ends', async () => {
    erc20Mock.mockRejectedValue(new Error('jaw_getTokenQuotes error'));
    let ethCalls = 0;
    let finishEth!: () => void;
    const account = makeAccount(() => {
      ethCalls++;
      if (ethCalls === 1) return Promise.reject(new Error("AA21 didn't pay prefund"));
      return new Promise<string>((_, reject) => (finishEth = () => reject(new Error("AA21 didn't pay prefund"))));
    });
    await mount(account, [nativeEth(5n), token({})]);
    expect(hook.gasEstimationError).toBe('Insufficient funds');

    let settled = false;
    await act(async () => {
      void hook.refetch().then(() => (settled = true));
    });
    expect(hook.gasEstimationError).toBe('Insufficient funds');
    expect(settled).toBe(false);

    await act(async () => finishEth());
    await flush();
    expect(settled).toBe(true);
    expect(hook.gasEstimationError).toBe('Insufficient funds');
  });

  it("re-estimation failure keeps the user's own ERC-20 choice", async () => {
    erc20Mock.mockResolvedValue([usdcEstimate, usdtEstimate]);
    await mount(
      makeAccount(async () => {
        throw new Error('bundler timeout while estimating');
      }),
      [nativeEth(0n), token({}), token({ symbol: 'USDT', address: USDT })]
    );

    expect(hook.selectedFeeToken?.symbol).toBe('USDC'); // first proven token wins initially

    const usdt = tokensNow.find((t) => t.symbol === 'USDT');
    expect(usdt?.gasCostMaxFormatted).toBe('0.05');
    act(() => hook.setSelectedFeeToken(usdt!));

    await act(async () => {
      hook.refetch();
    });
    await settle();

    expect(hook.gasEstimationError).toBe('');
    expect(hook.selectedFeeToken?.symbol).toBe('USDT');
  });

  // The ETH estimate depends on the calls, never on the fee-token list. These pin that a later
  // token list reuses it, and that every path which invalidates the fee re-measures instead.
  describe('ETH estimate reuse', () => {
    it('does not re-measure when only the fee-token list changed', async () => {
      erc20Mock.mockResolvedValue([usdcEstimate]);
      const calc = vi.fn(async () => '0.0001');
      await mount(makeAccount(calc), [nativeEth(1n)]);

      expect(calc).toHaveBeenCalledTimes(1);
      expect(hook.gasFee).toBe('0.0001');

      // Balances land, introducing an ERC-20 — this is what re-triggers estimation.
      await act(async () => setTokensExternally([nativeEth(1n), token({})]));
      await flush();

      expect(calc).toHaveBeenCalledTimes(1);
      expect(hook.gasFee).toBe('0.0001');
    });

    it('re-measures on refetch', async () => {
      erc20Mock.mockResolvedValue([usdcEstimate]);
      const calc = vi.fn(async () => '0.0001');
      await mount(makeAccount(calc), [nativeEth(1n)]);
      expect(calc).toHaveBeenCalledTimes(1);

      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(calc).toHaveBeenCalledTimes(2);
    });

    it('re-measures when the apiKey arrives after the first estimate', async () => {
      erc20Mock.mockResolvedValue([usdcEstimate]);
      const calc = vi.fn(async () => '0.0001');
      await mount(makeAccount(calc), [nativeEth(1n)]);
      expect(calc).toHaveBeenCalledTimes(1);

      // A key change points estimation at a different endpoint — the old fee is not reusable.
      await act(async () => setApiKeyExternally('real-key'));
      await flush();

      expect(calc).toHaveBeenCalledTimes(2);
    });
  });

  // The permission dialogs estimate against a ZERO_ADDRESS dummy call until the real grant or
  // revoke call is built. These pin that the swap to the real call re-enters the loading state
  // (the dummy-derived fee must not read as final), while a token list arriving with unchanged
  // inputs still doesn't flash "Estimating..." over a fee that was measured for these exact calls.
  describe('loading state across re-estimation', () => {
    it('shows loading again when the dummy call is replaced by the real call', async () => {
      erc20Mock.mockResolvedValue([]);
      const resolvers: Array<(v: string) => void> = [];
      const calc = vi.fn(() => new Promise<string>((r) => resolvers.push(r)));
      root = createRoot(document.createElement('div'));
      await act(async () => {
        // Empty calls — the hook substitutes its internal dummy call, like the dialogs pre-data.
        root!.render(
          createElement(Probe, { account: makeAccount(calc), initialTokens: [nativeEth(1n)], initialCalls: [] })
        );
      });
      await act(async () => resolvers[0]('0.0001'));
      await settle();
      expect(hook.gasFee).toBe('0.0001');

      // The real call lands. The dummy-derived fee is stale: the row must read as loading.
      await act(async () => setCallsExternally(CALLS));
      expect(hook.gasFeeLoading).toBe(true);

      await act(async () => resolvers[1]('0.0003'));
      await settle();
      expect(hook.gasFee).toBe('0.0003');
    });

    it('does not flash loading when only the fee-token list changed', async () => {
      let resolveErc20: ((v: (typeof usdcEstimate)[]) => void) | undefined;
      // Mount holds no ERC-20 token, so the paymaster estimator is not called at all here —
      // the pending implementation below is consumed by the re-run the new token triggers.
      const calc = vi.fn(async () => '0.0001');
      await mount(makeAccount(calc), [nativeEth(1n)]);
      expect(hook.gasFee).toBe('0.0001');

      // Balances land, introducing an ERC-20. While its estimate is in flight, the measured
      // ETH fee stays on screen — no fallback to "Estimating...".
      erc20Mock.mockImplementationOnce(() => new Promise((r) => (resolveErc20 = r)));
      await act(async () => setTokensExternally([nativeEth(1n), token({})]));
      for (let i = 0; i < 10 && !resolveErc20; i++) await act(() => Promise.resolve());
      expect(resolveErc20).toBeDefined();
      expect(hook.gasFeeLoading).toBe(false);
      expect(hook.gasFee).toBe('0.0001');

      await act(async () => resolveErc20!([usdcEstimate]));
      await flush();
      expect(hook.gasFee).toBe('0.0001');
      expect(calc).toHaveBeenCalledTimes(1);
    });
  });
});

// What each fee token says after a round, for every way the ERC-20 leg can end. The dialog
// derives its block reason from these fields, so a stale or misplaced one changes the banner.
// The send carries the gas limits the dapp set, so the fee shown and the approve sized from the
// estimate have to be priced over them too.
describe('useGasEstimation with gas limits the send will carry', () => {
  const GAS = { callGasLimit: 5_500_000n, verificationGasLimit: 300_000n };
  beforeEach(() => {
    erc20Mock.mockReset();
    erc20Mock.mockResolvedValue([usdcEstimate]);
  });

  it('prices both the coin and the token fee over them', async () => {
    const calculateGasCost = vi.fn(async () => '0.0001');
    probeOptions = { gas: GAS };
    await mount(makeAccount(calculateGasCost), [nativeEth(10n ** 18n), token({})]);

    expect(calculateGasCost).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ gas: GAS }));
    expect(erc20Mock.mock.calls.at(-1)?.[5]).toMatchObject({ gas: GAS });
  });

  it('estimates once when the same limits come in a new object on every render', async () => {
    const calculateGasCost = vi.fn(async () => '0.0001');
    Object.defineProperty(probeOptions, 'gas', { get: () => ({ ...GAS }), enumerable: true });
    await mount(makeAccount(calculateGasCost), [nativeEth(10n ** 18n), token({})]);
    await flush();

    expect(calculateGasCost).toHaveBeenCalledTimes(1);
  });

  it('asks for neither leg with gas when none is set', async () => {
    const calculateGasCost = vi.fn(async () => '0.0001');
    await mount(makeAccount(calculateGasCost), [nativeEth(10n ** 18n), token({})]);

    expect(calculateGasCost.mock.calls[0][1]?.gas).toBeUndefined();
    expect(erc20Mock.mock.calls.at(-1)?.[5]?.gas).toBeUndefined();
  });
});

describe('useGasEstimation fee-token outcome per ERC-20 result', () => {
  const ZERO_TOKEN = '0x2222222222222222222222222222222222222222' as Address;
  const usdcNow = () => tokensNow.find((t) => t.symbol === 'USDC')!;
  const zeroNow = () => tokensNow.find((t) => t.symbol === 'ZERO')!;
  const empty = (over: Partial<FeeTokenOption> = {}) =>
    token({ symbol: 'ZERO', address: ZERO_TOKEN, balance: 0n, balanceFormatted: '0', isSelectable: false, ...over });
  const ethOk = () => makeAccount(async () => '0.0001');

  beforeEach(() => erc20Mock.mockReset());

  it('success: each token gets its own quote and the estimates are exposed', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate, { ...usdtEstimate, tokenCostFormatted: '0.03' }]);
    await mount(ethOk(), [nativeEth(10n ** 18n), token({}), token({ symbol: 'USDT', address: USDT })]);

    expect(usdcNow().gasCostFormatted).toBe('0.02');
    expect(tokensNow.find((t) => t.symbol === 'USDT')?.gasCostFormatted).toBe('0.03');
    expect(hook.tokenEstimates.map((e) => e.tokenAddress)).toEqual([USDC, USDT]);
  });

  it.each([
    ['the estimate fails', () => erc20Mock.mockRejectedValue(new Error('execution reverted'))],
    ['the balance cannot cover it', () => erc20Mock.mockRejectedValue(new Error("AA21 didn't pay prefund"))],
    ['the paymaster leaves the token out', () => erc20Mock.mockResolvedValue([])],
  ])('a token priced before drops its quote rates when %s', async (_, nextRound) => {
    const rates = { exchangeRate: 3_300_000_000n, exchangeRateNativeToUsd: 3_300_000_000n };
    erc20Mock.mockResolvedValue([{ ...usdcEstimate, ...rates }]);
    await mount(ethOk(), [nativeEth(10n ** 18n), token({})]);
    expect(usdcNow()).toMatchObject(rates);

    nextRound();
    await act(async () => hook.refetch());
    await flush();

    // Same state as a token never quoted: its balance shows in the token, not at an old price.
    expect(usdcNow().exchangeRate).toBeUndefined();
    expect(usdcNow().exchangeRateNativeToUsd).toBeUndefined();
  });

  it('success: a funded token the paymaster did not quote keeps the round healthy', async () => {
    erc20Mock.mockResolvedValue([]);
    await mount(ethOk(), [nativeEth(10n ** 18n), token({})]);

    expect(hook.gasEstimationError).toBe('');
    expect(hook.gasFee).toBe('0.0001');
  });

  it('success: a token whose balance is gone is never offered, whatever it said before', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(ethOk(), [
      nativeEth(10n ** 18n),
      token({}),
      empty({ isSelectable: true, gasCostFormatted: '0.02', estimationFailure: 'old' }),
    ]);

    expect(zeroNow()).toMatchObject({ isSelectable: false, gasCostFormatted: undefined, estimationFailure: undefined });
  });

  it('works without an onFeeTokensUpdate listener', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    let result!: UseGasEstimationResult;
    const account = ethOk();
    account.getSmartAccountFor = vi.fn(account.getSmartAccountFor);
    const feeTokens = [nativeEth(10n ** 18n), token({})];
    function Bare() {
      result = useGasEstimation({ account, transactionCalls: CALLS, chainId: 84532, apiKey: 'k', feeTokens });
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => root!.render(createElement(Bare)));
    await flush();
    expect(result.gasEstimationError).toBe('');
    expect(result.gasFee).toBe('0.0001');

    erc20Mock.mockRejectedValue(new Error('execution reverted'));
    await act(async () => result.refetch());
    await flush();
    expect(result.gasEstimationError).toBe('');

    vi.mocked(account.getSmartAccountFor).mockRejectedValueOnce(new Error('lookup timed out'));
    await act(async () => result.refetch());
    await flush();
    expect(result.gasEstimationError).toBe('Failed to estimate gas');
  });

  it('prefund error: funded tokens read Insufficient, empty ones carry nothing, native is untouched', async () => {
    erc20Mock.mockRejectedValue(new Error("AA21 didn't pay prefund"));
    await mount(ethOk(), [nativeEth(10n ** 18n), token({}), empty()]);

    expect(usdcNow()).toMatchObject({ gasCostFormatted: 'Insufficient', isSelectable: false });
    expect(zeroNow()).toMatchObject({ gasCostFormatted: undefined, isSelectable: false });
    expect(tokensNow.find((t) => t.isNative)?.isSelectable).toBe(true);
    expect(hook.gasEstimationError).toBe('');
  });

  it('prefund error naming the amount: the token shows the required amount', async () => {
    erc20Mock.mockRejectedValue(new Error("AA21 didn't pay prefund: 0.52 USDC required but sender has 0.10 USDC"));
    await mount(ethOk(), [nativeEth(10n ** 18n), token({})]);

    expect(usdcNow().gasCostFormatted).toBe('0.52');
  });

  it('other error: funded tokens read Estimation failed with the reason, empty ones carry nothing', async () => {
    erc20Mock.mockRejectedValue(new Error('execution reverted: Across quote expired\nVersion: viem@2'));
    await mount(ethOk(), [nativeEth(10n ** 18n), token({}), empty({ isSelectable: true })]);

    expect(usdcNow()).toMatchObject({
      gasCostFormatted: 'Estimation failed',
      isSelectable: false,
      estimationFailure: 'execution reverted: Across quote expired',
    });
    expect(zeroNow()).toMatchObject({ gasCostFormatted: undefined, isSelectable: false, estimationFailure: undefined });
    expect(tokensNow.find((t) => t.isNative)?.isSelectable).toBe(true);
  });

  it('balance revert on the ERC-20 leg is a shortfall, not an estimation failure', async () => {
    erc20Mock.mockRejectedValue(new Error('execution reverted: ERC20: transfer amount exceeds balance'));
    await mount(
      makeAccount(async () => {
        throw new Error("AA21 didn't pay prefund");
      }),
      [nativeEth(0n), token({})]
    );

    expect(usdcNow()).toMatchObject({ isSelectable: false, estimationFailure: undefined });
    expect(hook.gasEstimationError).toBe('Insufficient funds');
  });

  describe.each([
    ['an Error', (m: string) => new Error(m)],
    ['a string', (m: string) => m],
    ['an RPC error object', (m: string) => ({ code: -32000, message: m })],
  ])('a shortfall rejected as %s', (_form, wrap) => {
    it.each(['ERC20: transfer amount exceeds balance', "AA21 didn't pay prefund"])(
      'reads as insufficient funds: %s',
      async (message) => {
        erc20Mock.mockRejectedValue(wrap(message));
        await mount(
          makeAccount(async () => {
            throw wrap(message);
          }),
          [nativeEth(0n), token({})]
        );

        expect(usdcNow().estimationFailure).toBeUndefined();
        expect(blockNow()).toBe('funds');
      }
    );
  });

  it('a revert that quotes a prefund-style amount is still an estimation failure', async () => {
    erc20Mock.mockRejectedValue(new Error('execution reverted: 0.5 USDC required but sender has 9 USDC'));
    await mount(ethOk(), [nativeEth(0n), token({})]);

    expect(usdcNow()).toMatchObject({
      gasCostFormatted: 'Estimation failed',
      estimationFailure: 'execution reverted: 0.5 USDC required but sender has 9 USDC',
    });
  });

  it.each([
    ['an empty message', new Error(''), 'Unknown error'],
    ['a string', 'paymaster unreachable', 'paymaster unreachable'],
    ['undefined', undefined, 'Unknown error'],
    ['an RPC error object', { code: -32000, message: 'execution reverted: paused' }, 'execution reverted: paused'],
    ['an object without a message', { code: -32000 }, 'Unknown error'],
    ['a blank first line', new Error('\n  \nexecution reverted: paused\nVersion: viem'), 'execution reverted: paused'],
    ['only whitespace', new Error(' \t '), 'Unknown error'],
    ['tabs between words', new Error('execution\treverted'), 'execution reverted'],
    [
      'invisible format characters',
      new Error('reverted:\u00ad \u2060paused\u061c\u180e now\u{e0041}'),
      'reverted: paused now',
    ],
    [
      'control and bidi characters',
      new Error('reverted:\u0007 \u202Edesrever\u202C ok\u0000'),
      'reverted: desrever ok',
    ],
  ])('a rejection with %s still records a readable failure', async (_label, reason, expected) => {
    erc20Mock.mockRejectedValue(reason);
    await mount(ethOk(), [nativeEth(0n), token({})]);

    expect(usdcNow().estimationFailure).toBe(expected);
  });

  it('cuts a very long reason to fit the tooltip', async () => {
    erc20Mock.mockRejectedValue(new Error(`execution reverted: 0x${'ab'.repeat(5000)}`));
    await mount(ethOk(), [nativeEth(0n), token({})]);

    const failure = usdcNow().estimationFailure!;
    expect([...failure]).toHaveLength(160);
    expect(failure.startsWith('execution reverted: 0xabab')).toBe(true);
    expect(failure.endsWith('…')).toBe(true);
  });

  it('keeps a reason that exactly fits the tooltip whole', async () => {
    const fits = `execution reverted: ${'x'.repeat(140)}`;
    erc20Mock.mockRejectedValue(new Error(fits));
    await mount(ethOk(), [nativeEth(0n), token({})]);

    expect(usdcNow().estimationFailure).toBe(fits);
  });

  it('records a short, single-line, printable reason for any rejection', async () => {
    // Any control, format, line or paragraph separator would hide or reorder the text around it.
    const unprintable = /[\p{C}\p{Zl}\p{Zp}]/u;
    const hidden = ['\u00ad', '\u061c', '\u180e', '\u2060', '\u2064', '\u202e', '\ufeff', '\u{e0041}', '\u0007'];
    const text = fc
      .array(fc.oneof(fc.string({ unit: 'binary', maxLength: 40 }), fc.constantFrom(...hidden)), { maxLength: 12 })
      .map((parts) => parts.join(''));
    const reasons = fc.oneof(
      fc.anything(),
      text,
      text.map((m) => new Error(m))
    );
    await fc.assert(
      fc.asyncProperty(reasons, async (reason) => {
        erc20Mock.mockReset();
        erc20Mock.mockRejectedValue(reason);
        await mount(ethOk(), [nativeEth(0n), token({})]);
        const failure = usdcNow().estimationFailure;
        act(() => root!.unmount());
        root = null;
        // A balance revert is a shortfall and records no failure at all.
        if (failure === undefined) return true;
        return failure.trim() !== '' && [...failure].length <= 160 && !unprintable.test(failure);
      }),
      { numRuns: 40 }
    );
  }, 30_000);

  // A later round rewrites every field the earlier round set, so the banner follows the latest round.
  describe('a later round replaces the earlier failure', () => {
    const failFirst = async () => {
      erc20Mock.mockRejectedValueOnce(new Error('execution reverted'));
      // USDT stays funded so the ERC-20 leg still runs once USDC is emptied.
      await mount(ethOk(), [nativeEth(0n), token({}), token({ symbol: 'USDT', address: USDT }), empty()]);
      expect(usdcNow().estimationFailure).toBe('execution reverted');
    };
    const retry = async () => {
      await act(async () => hook.refetch());
      await flush();
    };

    it('by a prefund shortfall', async () => {
      await failFirst();
      erc20Mock.mockRejectedValueOnce(new Error("AA21 didn't pay prefund"));
      await retry();
      expect(usdcNow()).toMatchObject({ gasCostFormatted: 'Insufficient', estimationFailure: undefined });
    });

    it('by a balance revert', async () => {
      await failFirst();
      erc20Mock.mockRejectedValueOnce(new Error('ERC20: transfer amount exceeds balance'));
      await retry();
      expect(usdcNow().estimationFailure).toBeUndefined();
    });

    it('by a quote', async () => {
      await failFirst();
      erc20Mock.mockResolvedValueOnce([usdcEstimate]);
      await retry();
      expect(usdcNow()).toMatchObject({ gasCostFormatted: '0.02', isSelectable: true, estimationFailure: undefined });
    });

    it('by a quote that leaves a token unquoted', async () => {
      await failFirst();
      // The paymaster quotes USDC, which cannot cover the fee, and no longer quotes USDT.
      erc20Mock.mockResolvedValueOnce([{ ...usdcEstimate, hasSufficientBalance: false }]);
      await retry();
      // A leftover USDT failure would turn this shortfall into "Fee estimation failed".
      expect(tokensNow.filter((t) => t.estimationFailure)).toEqual([]);
    });

    it.each([
      ['a quote', () => erc20Mock.mockResolvedValueOnce([])],
      ['a prefund shortfall', () => erc20Mock.mockRejectedValueOnce(new Error("AA21 didn't pay prefund"))],
      ['another failure', () => erc20Mock.mockRejectedValueOnce(new Error('timeout'))],
    ])('by %s after the balance ran out', async (_label, next) => {
      await failFirst();
      await act(async () =>
        setTokensExternally(tokensNow.map((t) => (t.symbol === 'USDC' ? { ...t, balance: 0n } : t)))
      );
      next();
      await retry();
      expect(usdcNow()).toMatchObject({ isSelectable: false, estimationFailure: undefined });
    });
  });

  it('dust ETH short of the prefund does not hide a funded token that failed to estimate', async () => {
    erc20Mock.mockRejectedValue(new Error('HTTP request failed. Status: 503'));
    await mount(
      makeAccount(async () => {
        throw new Error("AA21 didn't pay prefund");
      }),
      [nativeEth(5n), token({})]
    );

    expect(tokensNow.find((t) => t.isNative)?.isSelectable).toBe(true);
    expect(blockNow()).toBe('estimation-failed');
  });

  // Retrying the same calls can't undo a revert, so it reads as will-fail with or without ETH.
  it.each([0n, 5n])('a fee estimation that reverts reads as will-fail with %s wei of ETH', async (wei) => {
    erc20Mock.mockRejectedValue(bundlerError(-32521, 'execution reverted: Across quote expired'));
    await mount(
      makeAccount(async () => {
        throw new Error("AA21 didn't pay prefund");
      }),
      [nativeEth(wei), token({})]
    );

    expect(usdcNow()).toMatchObject({ gasCostFormatted: 'Estimation failed', estimationReverted: true });
    expect(blockNow()).toBe('will-fail');
  });

  it('never records the reason a reverting contract gave', async () => {
    erc20Mock.mockRejectedValue(bundlerError(-32521, 'execution reverted: top up at example.xyz'));
    await mount(
      makeAccount(async () => {
        throw new Error("AA21 didn't pay prefund");
      }),
      [nativeEth(0n), token({})]
    );

    expect(usdcNow().estimationFailure).toBeDefined();
    expect(usdcNow().estimationFailure).not.toContain('example.xyz');
  });

  // The row only shows when the asset simulation passed, so the text must not blame the calls.
  it('records a call revert as a failed bundler estimate', async () => {
    erc20Mock.mockRejectedValue(bundlerError(-32521, 'execution reverted: Across quote expired'));
    await mount(
      makeAccount(async () => {
        throw new Error("AA21 didn't pay prefund");
      }),
      [nativeEth(0n), token({})]
    );

    expect(usdcNow().estimationFailure).toBe("The bundler's estimate of this transaction reverted.");
  });

  // A USDC-only account whose fee path fails: the calls may be fine, so a retry can help.
  it.each([
    ['the paymaster validation reverts (AA33)', () => bundlerError(-32500, 'AA33 reverted 0x')],
    ['the account validation reverts (AA23)', () => bundlerError(-32500, 'AA23 reverted (or OOG)')],
    ['the token quote reverts', () => new Error('jaw_getTokenQuotes error: execution reverted')],
  ])('stays retryable when %s', async (_label, error) => {
    erc20Mock.mockRejectedValue(error());
    await mount(
      makeAccount(async () => {
        throw new Error("AA21 didn't pay prefund");
      }),
      [nativeEth(0n), token({})]
    );

    expect(usdcNow().estimationReverted).toBe(false);
    expect(blockNow()).toBe('estimation-failed');
  });

  it('a fee estimation that fails without a revert stays retryable', async () => {
    erc20Mock.mockRejectedValue(new Error('HTTP request failed. Status: 503'));
    await mount(
      makeAccount(async () => {
        throw new Error("AA21 didn't pay prefund");
      }),
      [nativeEth(0n), token({})]
    );

    expect(usdcNow().estimationReverted).toBe(false);
    expect(blockNow()).toBe('estimation-failed');
  });

  describe('an Erc20EstimationError from core', () => {
    const rejectWith = async (error: Erc20EstimationError) => {
      erc20Mock.mockRejectedValue(error);
      await mount(
        makeAccount(async () => {
          throw new Error("AA21 didn't pay prefund");
        }),
        [nativeEth(0n), token({})]
      );
    };

    it('reads a call revert as reverted, even with AA33 in its reason', async () => {
      await rejectWith(new Erc20EstimationError('userOp', bundlerError(-32521, 'execution reverted: AA33 reverted')));

      expect(usdcNow().estimationReverted).toBe(true);
      expect(blockNow()).toBe('will-fail');
    });

    // Our bundler sends a validation failure as -32521 with a FailedOp message.
    it.each(['FailedOp(0,"AA33 reverted")', 'FailedOp(0,"AA23 reverted")'])(
      'keeps a -32521 %s from the bundler retryable',
      async (message) => {
        await rejectWith(new Erc20EstimationError('userOp', bundlerError(-32521, message)));

        expect(usdcNow().estimationReverted).toBeFalsy();
        expect(blockNow()).toBe('estimation-failed');
      }
    );

    it('keeps a paymaster validation failure retryable, whatever its text', async () => {
      await rejectWith(new Erc20EstimationError('userOp', bundlerError(-32501, 'execution reverted: AA33 reverted')));

      expect(usdcNow().estimationReverted).toBeFalsy();
      expect(blockNow()).toBe('estimation-failed');
    });

    it('keeps a quote failure retryable', async () => {
      await rejectWith(new Erc20EstimationError('quote', new Error('jaw_getTokenQuotes error: execution reverted')));

      expect(usdcNow().estimationReverted).toBeFalsy();
      expect(blockNow()).toBe('estimation-failed');
    });

    it('reads a call revert on a balance shortfall as insufficient funds', async () => {
      await rejectWith(
        new Erc20EstimationError(
          'userOp',
          bundlerError(-32521, 'execution reverted: ERC20: transfer amount exceeds balance')
        )
      );

      expect(usdcNow().estimationFailure).toBeUndefined();
      expect(blockNow()).toBe('funds');
    });
  });

  // A round that throws before its legs run still replaces what the previous round recorded.
  describe('a round that throws before estimating', () => {
    let accountError: unknown;
    const account = {
      calculateGasCost: async () => {
        throw new Error("AA21 didn't pay prefund");
      },
      getSmartAccountFor: async () => {
        if (accountError) throw accountError;
        return {};
      },
      getChain: () => ({ id: 84532 }),
    } as unknown as Account;
    const failThenThrow = async (error: unknown) => {
      accountError = undefined;
      erc20Mock.mockRejectedValueOnce(new Error('execution reverted: Across quote expired'));
      await mount(account, [nativeEth(0n), token({})]);
      expect(usdcNow().estimationFailure).toBe('execution reverted: Across quote expired');

      accountError = error;
      await act(async () => hook.refetch());
      await flush();
    };

    it('reports its own error, not the earlier one', async () => {
      await failThenThrow(new Error('smart account lookup timed out'));

      expect(usdcNow()).toMatchObject({ isSelectable: false, estimationFailure: 'smart account lookup timed out' });
      expect(hook.gasEstimationError).toBe('Failed to estimate gas');
      expect(blockNow()).toBe('estimation-failed');
    });

    it('reads as a shortfall when it is a balance revert', async () => {
      await failThenThrow(new Error('ERC20: transfer amount exceeds balance'));

      expect(usdcNow().estimationFailure).toBeUndefined();
      expect(hook.gasEstimationError).toBe('Insufficient funds');
      expect(blockNow()).toBe('funds');
    });

    it('leaves the newer round alone when it throws late', async () => {
      let throwLate!: () => void;
      accountError = undefined;
      erc20Mock.mockResolvedValue([usdcEstimate]);
      const late = {
        ...account,
        getSmartAccountFor: () =>
          new Promise((_resolve, reject) => (throwLate = () => reject(new Error('lookup timed out')))),
      } as unknown as Account;
      root = createRoot(document.createElement('div'));
      await act(async () =>
        root!.render(createElement(Probe, { account: late, initialTokens: [nativeEth(0n), token({})] }))
      );
      const first = throwLate;
      await act(async () => root!.render(createElement(Probe, { account, initialTokens: [] })));
      await flush();
      expect(usdcNow()).toMatchObject({ isSelectable: true, estimationFailure: undefined });

      await act(async () => first());
      await flush();

      expect(usdcNow()).toMatchObject({ isSelectable: true, estimationFailure: undefined });
      expect(hook.gasEstimationError).toBe('');
    });
  });

  it('a switch to a sponsored fee drops the earlier failure', async () => {
    erc20Mock.mockRejectedValueOnce(new Error('execution reverted'));
    const account = makeAccount(async () => {
      throw new Error("AA21 didn't pay prefund");
    });
    const initialTokens = [nativeEth(0n), token({})];
    await mount(account, initialTokens);
    expect(usdcNow().estimationFailure).toBe('execution reverted');

    await act(async () => root!.render(createElement(Probe, { account, initialTokens, isSponsored: true })));
    await flush();

    expect(tokensNow.filter((t) => t.estimationFailure)).toEqual([]);
  });

  // A token the paymaster leaves out of a quote is unproven, whatever an earlier round said of it.
  describe('a funded token missing from the quote', () => {
    const ethShort = () =>
      makeAccount(async () => {
        throw new Error("AA21 didn't pay prefund");
      });
    const usdtNow = () => tokensNow.find((t) => t.symbol === 'USDT')!;
    const quoteOnlyShortUsdc = async () => {
      erc20Mock.mockResolvedValueOnce([{ ...usdcEstimate, hasSufficientBalance: false }]);
      await act(async () => hook.refetch());
      await flush();
    };

    it('drops the failure text an earlier round left on it', async () => {
      erc20Mock.mockRejectedValueOnce(new Error('HTTP request failed. Status: 503'));
      await mount(ethShort(), [nativeEth(0n), token({}), token({ symbol: 'USDT', address: USDT })]);
      expect(blockNow()).toBe('estimation-failed');

      await quoteOnlyShortUsdc();

      expect(blockNow()).toBe('funds');
      expect(usdtNow()).toMatchObject({
        isSelectable: false,
        gasCostFormatted: undefined,
        estimationFailure: undefined,
      });
    });

    it('is no longer offered after an earlier round quoted it', async () => {
      erc20Mock.mockResolvedValueOnce([usdcEstimate, usdtEstimate]);
      await mount(ethShort(), [nativeEth(0n), token({}), token({ symbol: 'USDT', address: USDT })]);
      expect(usdtNow().isSelectable).toBe(true);

      await quoteOnlyShortUsdc();

      expect(usdtNow()).toMatchObject({ isSelectable: false, gasCostFormatted: undefined });
      expect(blockNow()).toBe('funds');
    });
  });

  describe('ordering', () => {
    type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
    const deferred = <T>(): Deferred<T> => {
      let resolve!: (v: T) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
      return { promise, resolve, reject };
    };

    it.each(['erc20 first', 'native first'])('legs settling %s give the same result', async (order) => {
      const eth = deferred<string>();
      const erc20 = deferred<(typeof usdcEstimate)[]>();
      erc20Mock.mockImplementationOnce(() => erc20.promise);
      root = createRoot(document.createElement('div'));
      await act(async () => {
        root!.render(
          createElement(Probe, { account: makeAccount(() => eth.promise), initialTokens: [nativeEth(0n), token({})] })
        );
      });
      const failErc20 = () => erc20.reject(new Error('execution reverted'));
      const failEth = () => eth.reject(new Error("AA21 didn't pay prefund"));
      for (const settle of order === 'erc20 first' ? [failErc20, failEth] : [failEth, failErc20]) {
        await act(async () => settle());
        await flush();
      }

      expect(usdcNow().estimationFailure).toBe('execution reverted');
      expect(hook.gasEstimationError).toBe('Insufficient funds');
      expect(hook.gasFeeLoading).toBe(false);
    });

    it.each([
      ['a stale failure after a newer success', 'reject', 'resolve'],
      ['a stale success after a newer failure', 'resolve', 'reject'],
    ])('ignores %s', async (_label, first, second) => {
      const legs = [deferred<(typeof usdcEstimate)[]>(), deferred<(typeof usdcEstimate)[]>()];
      erc20Mock.mockImplementationOnce(() => legs[0].promise).mockImplementationOnce(() => legs[1].promise);
      const settle = (d: Deferred<(typeof usdcEstimate)[]>, how: string) =>
        how === 'resolve' ? d.resolve([usdcEstimate]) : d.reject(new Error('execution reverted'));
      root = createRoot(document.createElement('div'));
      await act(async () => {
        root!.render(createElement(Probe, { account: ethOk(), initialTokens: [nativeEth(0n), token({})] }));
      });
      await flush();
      await act(async () => {
        void hook.refetch();
      });
      await flush();

      // The retry settles first, then the round it replaced.
      await act(async () => settle(legs[1], second));
      await flush();
      await act(async () => settle(legs[0], first));
      await flush();

      const failed = second === 'reject';
      expect(usdcNow().estimationFailure).toBe(failed ? 'execution reverted' : undefined);
      expect(usdcNow().isSelectable).toBe(!failed);
    });
  });
});

// ENGR-1521: the coin estimate passing says nothing about whether the coin balance covers the
// fee, so the preselection compares balances to fees instead of trusting a balance above zero.
describe('useGasEstimation preselects a fee token the account can pay with', () => {
  const FEE = '0.0002';
  const FEE_WEI = 200_000_000_000_000n;
  const passingEth = () => makeAccount(async () => FEE);
  const unaffordable = { ...usdcEstimate, hasSufficientBalance: false };

  it('dust coin and enough USDC: opens on USDC', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(FEE_WEI - 1n), token({})]);

    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
    expect(hook.isPayingWithErc20).toBe(true);
    // The coin's shortfall stays recorded, so picking the coin by hand blocks on funds.
    expect(hook.gasEstimationError).toBe(INSUFFICIENT_FUNDS_ERROR);
    expect(hook.gasFee).toBe(FEE);
    expect(blockNow()).toBeNull();

    act(() => hook.setSelectedFeeToken(tokensNow.find((t) => t.isNative)!));
    expect(blockNow()).toBe('funds');
  });

  it('a coin balance exactly at the fee covers it', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(FEE_WEI), token({})]);

    expect(hook.selectedFeeToken?.isNative).toBe(true);
  });

  it('enough coin: opens on the coin even with USDC available', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);

    expect(hook.selectedFeeToken?.isNative).toBe(true);
    expect(hook.gasEstimationError).toBe('');
  });

  it('no coin in the list (an empty coin is dropped) and enough USDC: opens on USDC', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [token({})]);

    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
  });

  it('skips a token the paymaster could not prove for the next one that it did', async () => {
    erc20Mock.mockResolvedValue([unaffordable, usdtEstimate]);
    await mount(passingEth(), [nativeEth(1n), token({}), token({ symbol: 'USDT', address: USDT })]);

    expect(hook.selectedFeeToken?.symbol).toBe('USDT');
  });

  it('neither covers: insufficient funds and no preselection', async () => {
    erc20Mock.mockResolvedValue([unaffordable]);
    await mount(passingEth(), [nativeEth(1n), token({})]);

    expect(hook.selectedFeeToken).toBeNull();
    expect(hook.gasEstimationError).toBe(INSUFFICIENT_FUNDS_ERROR);
    expect(blockNow()).toBe('funds');
  });

  it('a coin that covers the fee but not the value sent with it does not pay', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    const send: TransactionCall[] = [{ to: RECIPIENT, value: 10n ** 18n }];
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})], send);

    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
  });

  it('an empty list (fee tokens unsupported) keeps paying in the coin, with no error', async () => {
    await mount(passingEth(), []);

    expect(hook.selectedFeeToken).toBeNull();
    expect(hook.gasEstimationError).toBe('');
    expect(hook.gasFee).toBe(FEE);
  });

  it('re-decides its own pick when the real call costs more than the coin holds', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    const fees = ['0.0001', '0.0003'];
    const calc = vi.fn(async () => fees.shift()!);
    await mount(makeAccount(calc), [nativeEth(FEE_WEI), token({})], []);
    expect(hook.selectedFeeToken?.isNative).toBe(true);

    await act(async () => setCallsExternally(CALLS));
    await settle();

    expect(hook.gasFee).toBe('0.0003');
    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
  });

  it("keeps the owner's pick across a re-estimate", async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
    expect(hook.selectedFeeToken?.isNative).toBe(true);

    act(() => hook.setSelectedFeeToken(tokensNow.find((t) => !t.isNative)!));
    await act(async () => {
      hook.refetch();
    });
    await settle();

    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
  });

  it('a reset to nothing hands the choice back to the preselection', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);

    act(() => hook.setSelectedFeeToken(tokensNow.find((t) => !t.isNative)!));
    act(() => hook.setSelectedFeeToken(null));
    await act(async () => {
      hook.refetch();
    });
    await settle();

    expect(hook.selectedFeeToken?.isNative).toBe(true);
  });
  it('a coin-only list that lands after the first estimate is still checked', async () => {
    erc20Mock.mockResolvedValue([]);
    const calc = vi.fn(async () => FEE);
    await mount(makeAccount(calc), []);
    expect(hook.gasEstimationError).toBe('');

    await act(async () => setTokensExternally([nativeEth(1n)]));
    await settle();

    expect(calc).toHaveBeenCalledTimes(1);
    expect(hook.selectedFeeToken).toBeNull();
    expect(hook.gasEstimationError).toBe(INSUFFICIENT_FUNDS_ERROR);
    expect(blockNow()).toBe('funds');
  });

  it("under a permission the value is the granter's, so the coin only covers the fee", async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    root = createRoot(document.createElement('div'));
    await act(async () => {
      root!.render(
        createElement(Probe, {
          account: passingEth(),
          initialTokens: [nativeEth(FEE_WEI), token({})],
          initialCalls: [{ to: RECIPIENT, value: 10n ** 18n }],
          permissionId: '0x01',
        })
      );
    });
    await settle();

    expect(hook.selectedFeeToken?.isNative).toBe(true);
  });

  it("a fallback that replaces the owner's pick hands the choice back", async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    const outcomes: Array<() => Promise<string>> = [
      async () => FEE,
      async () => {
        throw new Error("UserOperation reverted during simulation: AA21 didn't pay prefund");
      },
      async () => FEE,
    ];
    await mount(
      makeAccount(() => outcomes.shift()!()),
      [nativeEth(10n ** 18n), token({})]
    );
    act(() => hook.setSelectedFeeToken(tokensNow.find((t) => t.isNative)!));

    await act(async () => {
      hook.refetch();
    });
    await settle();
    expect(hook.selectedFeeToken?.symbol).toBe('USDC');

    await act(async () => {
      hook.refetch();
    });
    await settle();
    expect(hook.selectedFeeToken?.isNative).toBe(true);
  });

  it.each([
    ['an AA21', "UserOperation reverted during simulation: AA21 didn't pay prefund"],
    ['an estimation error', 'bundler unavailable'],
  ])("an owner's pick replaced by %s fallback is not held when a later round brings it back", async (_, message) => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    const outcomes: Array<() => Promise<string>> = [
      async () => FEE,
      async () => {
        throw new Error(message);
      },
      async () => FEE,
      async () => '2',
    ];
    await mount(
      makeAccount(() => outcomes.shift()!()),
      [nativeEth(10n ** 18n), token({})]
    );
    act(() => hook.setSelectedFeeToken(tokensNow.find((t) => t.isNative)!));

    for (let round = 0; round < 2; round++) {
      await act(async () => {
        hook.refetch();
      });
      await settle();
    }
    expect(hook.selectedFeeToken?.isNative).toBe(true);

    await act(async () => {
      hook.refetch();
    });
    await settle();
    expect(hook.gasFee).toBe('2');
    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
  });

  it.each([
    ['an AA21', "UserOperation reverted during simulation: AA21 didn't pay prefund"],
    ['an estimation error', 'bundler unavailable'],
  ])("an owner's pick made before %s fallback renders is held", async (_, message) => {
    erc20Mock.mockResolvedValue([usdcEstimate, usdtEstimate]);
    const outcomes: Array<() => Promise<string>> = [
      async () => FEE,
      async () => {
        throw new Error(message);
      },
      async () => FEE,
    ];
    await mount(
      makeAccount(() => outcomes.shift()!()),
      [nativeEth(10n ** 18n), token({}), token({ symbol: 'USDT', address: USDT })]
    );
    act(() => hook.setSelectedFeeToken(tokensNow.find((t) => t.isNative)!));
    const usdt = tokensNow.find((t) => t.symbol === 'USDT')!;

    // The fallback queues its update, and the click lands before React renders it.
    await act(async () => {
      hook.refetch();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      hook.setSelectedFeeToken(usdt);
    });
    await settle();
    expect(hook.selectedFeeToken?.symbol).toBe('USDT');

    await act(async () => {
      hook.refetch();
    });
    await settle();
    expect(hook.gasFee).toBe(FEE);
    expect(hook.selectedFeeToken?.symbol).toBe('USDT');
  });

  it.each([
    ['an AA21', "UserOperation reverted during simulation: AA21 didn't pay prefund"],
    ['an estimation error', 'bundler unavailable'],
  ])('the same token picked again before %s fallback renders is held', async (_, message) => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    const outcomes: Array<() => Promise<string>> = [
      async () => FEE,
      async () => {
        throw new Error(message);
      },
      async () => '2',
    ];
    await mount(
      makeAccount(() => outcomes.shift()!()),
      [nativeEth(10n ** 18n), token({})]
    );
    const eth = tokensNow.find((t) => t.isNative)!;
    act(() => hook.setSelectedFeeToken(eth));

    await act(async () => {
      hook.refetch();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      hook.setSelectedFeeToken(eth);
    });
    await settle();
    expect(hook.selectedFeeToken?.isNative).toBe(true);

    await act(async () => {
      hook.refetch();
    });
    await settle();
    expect(hook.gasFee).toBe('2');
    expect(hook.selectedFeeToken?.isNative).toBe(true);
  });
});

describe('useGasEstimation offers a fee token only if what the batch leaves of it covers the fee', () => {
  const FEE = '0.0002';
  const passingEth = () => makeAccount(async () => FEE);
  const usdc = () => tokensNow.find((t) => t.symbol === 'USDC')!;

  it('a batch that spends all the USDC: USDC is not offered and the dialog opens on the coin', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})], undefined, [spends(USDC, 10_000_000n)]);

    expect(usdc().isSelectable).toBe(false);
    expect(usdc().usedByTransaction).toBe(true);
    expect(hook.selectedFeeToken?.isNative).toBe(true);
  });

  it('a batch that spends all the USDC, read short after the calls by core: USDC is used by the transaction', async () => {
    // What core returns for a token the calls drain: short after the calls, so not sufficient.
    const estimate = {
      ...usdcEstimate,
      hasSufficientBalance: false,
      feeAfterCalls: { status: 'short' as const, balanceAfter: 0n },
    };
    erc20Mock.mockResolvedValue([estimate]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})], undefined, [spends(USDC, 10_000_000n)]);

    expect(usdc().isSelectable).toBe(false);
    expect(usdc().usedByTransaction).toBe(true);
    expect(hook.selectedFeeToken?.isNative).toBe(true);
  });

  it('a batch that spends all the USDC and a dust coin: nothing is preselected and funds block the send', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(1n), token({})], undefined, [spends(USDC, 10_000_000n)]);

    expect(usdc().isSelectable).toBe(false);
    expect(hook.selectedFeeToken).toBeNull();
    expect(blockNow()).toBe('funds');
  });

  it('a batch that leaves exactly the approved fee of USDC: USDC is offered', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(1n), token({})], undefined, [
      spends(USDC, 10_000_000n - usdcEstimate.tokenCostApproved),
    ]);

    expect(usdc().isSelectable).toBe(true);
    expect(usdc().usedByTransaction).toBe(false);
    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
  });

  it('a batch that leaves one unit less than the approved fee: USDC is not offered', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(1n), token({})], undefined, [
      spends(USDC, 10_000_000n - usdcEstimate.tokenCostApproved + 1n),
    ]);

    expect(usdc().isSelectable).toBe(false);
  });

  it('a USDC balance short of the fee before any outflow reads as short, not as used by the batch', async () => {
    erc20Mock.mockResolvedValue([{ ...usdcEstimate, hasSufficientBalance: false }]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})], undefined, [spends(USDC, 10_000_000n)]);

    expect(usdc().isSelectable).toBe(false);
    expect(usdc().usedByTransaction).toBe(false);
  });

  it('the address of the outflow in other letter case still counts', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(1n), token({})], undefined, [spends(USDC.toLowerCase(), 10_000_000n)]);

    expect(usdc().isSelectable).toBe(false);
  });

  it('the preview arriving after the estimate takes USDC out of the offer and off the preselection', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(1n), token({})]);
    expect(hook.selectedFeeToken?.symbol).toBe('USDC');

    await act(async () => setAssetsOutExternally([spends(USDC, 10_000_000n)]));
    await flush();

    expect(usdc().isSelectable).toBe(false);
    expect(hook.selectedFeeToken).toBeNull();
  });

  it('a USDC the owner picked hands the choice back once the preview spends it all', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
    act(() => hook.setSelectedFeeToken(usdc()));

    await act(async () => setAssetsOutExternally([spends(USDC, 10_000_000n)]));
    await flush();

    expect(usdc().isSelectable).toBe(false);
    expect(hook.selectedFeeToken?.isNative).toBe(true);
    expect(hook.isPayingWithErc20).toBe(false);
  });

  it('a preview of a batch that moves no fee token out does not ask the paymaster again', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
    const asked = erc20Mock.mock.calls.length;

    await act(async () => setAssetsOutExternally([spends('0x9999999999999999999999999999999999999999', 5n)]));
    await flush();

    expect(erc20Mock.mock.calls.length).toBe(asked);
  });

  it('an outflow of another token leaves USDC offered', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    await mount(passingEth(), [nativeEth(1n), token({})], undefined, [spends(USDT, 10_000_000n)]);

    expect(usdc().isSelectable).toBe(true);
  });
});

describe('useGasEstimation reads what the fee estimate found after the calls', () => {
  const FEE = '0.0002';
  const passingEth = () => makeAccount(async () => FEE);
  const usdc = () => tokensNow.find((t) => t.symbol === 'USDC')!;
  const usdt = () => tokensNow.find((t) => t.symbol === 'USDT')!;
  // As core reports them: a short verdict always comes with hasSufficientBalance false.
  const covered = { ...usdcEstimate, feeAfterCalls: { status: 'covered' as const, balanceAfter: 9_000_000n } };
  const short = {
    ...usdcEstimate,
    hasSufficientBalance: false,
    feeAfterCalls: { status: 'short' as const, balanceAfter: 0n },
  };
  // A batch that calls no fee token.
  const OTHER_CALLS: TransactionCall[] = [{ to: RECIPIENT as Address, value: 0n, data: '0x' }];
  const APPROVE_CALLS: TransactionCall[] = [
    { to: USDC, value: 0n, data: `0x095ea7b3${RECIPIENT.slice(2).padStart(64, '0')}${'f'.repeat(64)}` },
  ];

  /** The paymaster refusing to sign because `token` would be short once the calls ran, as core throws it. */
  const feeRefusal = (token: Address | undefined) =>
    new Erc20EstimationError(
      'userOp',
      new RpcRequestError({
        body: {},
        error: {
          code: -32602,
          message: 'insufficient fee balance: 0 < 50000',
          data: { reason: 'FEE_BALANCE_AFTER_CALLS', token },
        },
        url: 'https://paymaster.test',
      }),
      token
    );
  const tokensAsked = (call: number) => erc20Mock.mock.calls[call][4].map((t) => t.symbol);

  it('a token short after the calls is not offered and reads as used by the transaction', async () => {
    erc20Mock.mockResolvedValue([short]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);

    expect(usdc().isSelectable).toBe(false);
    expect(usdc().usedByTransaction).toBe(true);
    expect(hook.selectedFeeToken?.isNative).toBe(true);
    expect(blockNow()).toBeNull();
  });

  it('a token short before the calls as well reads as short, not as used by the transaction', async () => {
    erc20Mock.mockResolvedValue([short]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({ balance: usdcEstimate.tokenCostApproved - 1n })]);

    expect(usdc().isSelectable).toBe(false);
    expect(usdc().usedByTransaction).toBe(false);
  });

  it('a token short after the calls whose balance is exactly the approved fee reads as used by the transaction', async () => {
    erc20Mock.mockResolvedValue([short]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({ balance: usdcEstimate.tokenCostApproved })]);

    expect(usdc().usedByTransaction).toBe(true);
  });

  it('a token covered after the calls is offered', async () => {
    erc20Mock.mockResolvedValue([covered]);
    await mount(passingEth(), [nativeEth(1n), token({})]);

    expect(usdc().isSelectable).toBe(true);
    expect(usdc().usedByTransaction).toBe(false);
    expect(hook.selectedFeeToken?.symbol).toBe('USDC');
  });

  it('the asset preview still takes a token out of the offer when the estimate found it covered', async () => {
    erc20Mock.mockResolvedValue([covered]);
    await mount(passingEth(), [nativeEth(10n ** 18n), token({})], undefined, [spends(USDC, 10_000_000n)]);

    expect(usdc().isSelectable).toBe(false);
    expect(usdc().usedByTransaction).toBe(true);
  });

  describe('dust coin and USDC (#693)', () => {
    it('with the preview still loading, opens on USDC and nothing blocks', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(1n), token({})]);

      expect(hook.selectedFeeToken?.symbol).toBe('USDC');
      expect(blockNow()).toBeNull();
    });

    it('with the preview failed on a batch that calls no fee token, opens on USDC and nothing blocks', async () => {
      probeOptions = { previewFailed: true };
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(1n), token({})], OTHER_CALLS);

      expect(hook.selectedFeeToken?.symbol).toBe('USDC');
      expect(blockNow()).toBeNull();
    });

    // The failed preview still blocks a token the batch calls until the preview gates go.
    it.fails('with the preview failed on an approve of USDC, opens on USDC and nothing blocks', async () => {
      probeOptions = { previewFailed: true };
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(1n), token({})], APPROVE_CALLS);

      expect(hook.selectedFeeToken?.symbol).toBe('USDC');
      expect(blockNow()).toBeNull();
    });

    it('when the batch leaves USDC short, reads Insufficient funds', async () => {
      erc20Mock.mockResolvedValue([short]);
      await mount(passingEth(), [nativeEth(1n), token({})]);

      expect(hook.selectedFeeToken).toBeNull();
      expect(blockNow()).toBe('funds');
    });
  });

  describe('the paymaster refusing the fee token while estimating', () => {
    it('reads Insufficient funds, not a failed estimate', async () => {
      erc20Mock.mockRejectedValueOnce(feeRefusal(USDC)).mockResolvedValue([]);
      await mount(passingEth(), [nativeEth(1n), token({})]);

      // Nothing is left to estimate, so the paymaster is not asked again.
      expect(erc20Mock).toHaveBeenCalledTimes(1);
      expect(usdc().isSelectable).toBe(false);
      expect(usdc().estimationFailure).toBeUndefined();
      expect(usdc().gasCostFormatted).toBe('Insufficient');
      expect(hook.selectedFeeToken).toBeNull();
      expect(blockNow()).toBe('funds');
    });

    it('estimates the other tokens without it, and opens on one that can pay', async () => {
      erc20Mock.mockRejectedValueOnce(feeRefusal(USDC)).mockResolvedValue([{ ...usdtEstimate, symbol: 'USDT' }]);
      await mount(passingEth(), [nativeEth(1n), token({}), token({ symbol: 'USDT', address: USDT })]);

      expect(tokensAsked(0)).toEqual(['USDC', 'USDT']);
      expect(tokensAsked(1)).toEqual(['USDT']);
      expect(usdc().isSelectable).toBe(false);
      expect(usdt().isSelectable).toBe(true);
      expect(hook.selectedFeeToken?.symbol).toBe('USDT');
      expect(blockNow()).toBeNull();
    });

    it('asks again under the same permission', async () => {
      const permissionId = `0x${'1'.repeat(64)}` as const;
      probeOptions = { permissionId };
      erc20Mock.mockRejectedValueOnce(feeRefusal(USDC)).mockResolvedValue([{ ...usdtEstimate, symbol: 'USDT' }]);
      await mount(passingEth(), [nativeEth(1n), token({}), token({ symbol: 'USDT', address: USDT })]);

      expect(erc20Mock.mock.calls[1][5]).toEqual({ permissionId, apiKey: 'test-key' });
    });

    it.each([
      ['names no token', undefined],
      ['names a token not on offer', '0x9999999999999999999999999999999999999999' as Address],
    ])('stays a failed estimate when it %s', async (_name, refused) => {
      erc20Mock.mockRejectedValue(feeRefusal(refused));
      await mount(passingEth(), [nativeEth(1n), token({})]);

      expect(erc20Mock).toHaveBeenCalledTimes(1);
      expect(usdc().gasCostFormatted).toBe('Estimation failed');
    });
  });

  describe('the paymaster refusing the fee token at send time', () => {
    it('takes the token out of the offer, as used by the transaction, and estimates again', async () => {
      erc20Mock.mockResolvedValue([covered, { ...usdtEstimate, symbol: 'USDT' }]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({}), token({ symbol: 'USDT', address: USDT })]);
      act(() => hook.setSelectedFeeToken(usdc()));
      const asked = erc20Mock.mock.calls.length;

      let marked = false;
      await act(async () => {
        marked = hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();

      expect(marked).toBe(true);
      expect(tokensAsked(asked)).toEqual(['USDT']);
      // The estimate still finds it covered, but the paymaster's refusal stands.
      expect(usdc().isSelectable).toBe(false);
      expect(usdc().usedByTransaction).toBe(true);
    });

    it('moves a selection it made itself to a token that can pay', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(1n), token({})]);
      expect(hook.selectedFeeToken?.symbol).toBe('USDC');

      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();

      expect(hook.selectedFeeToken).toBeNull();
      expect(blockNow()).toBe('funds');
    });

    it('keeps the token out of the offer across a later estimate of the same calls', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();
      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(usdc().isSelectable).toBe(false);
    });

    it('compares the balance with the refused token’s own fee', async () => {
      // USDT is quoted first, with a fee the USDC balance would not cover.
      const pricey = { ...usdtEstimate, symbol: 'USDT', tokenCostApproved: 20_000_000n };
      erc20Mock.mockResolvedValue([pricey, covered]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({ symbol: 'USDT', address: USDT }), token({})]);
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();

      expect(usdc().usedByTransaction).toBe(true);
    });

    it.each([
      ['exactly the approved fee', usdcEstimate.tokenCostApproved, true],
      ['one unit under the approved fee', usdcEstimate.tokenCostApproved - 1n, false],
    ])('a balance of %s reads as used by the transaction (%s)', async (_name, balance, used) => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({ balance })]);
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();

      expect(!!usdc().usedByTransaction).toBe(used);
      expect(usdc().gasCostFormatted).toBe(used ? undefined : 'Insufficient');
    });

    it('reads Insufficient when no estimate had priced the token yet', async () => {
      erc20Mock.mockResolvedValue([]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();

      expect(usdc().usedByTransaction).toBeFalsy();
      expect(usdc().gasCostFormatted).toBe('Insufficient');
    });

    it('estimates the calls on screen when they changed before the refusal', async () => {
      erc20Mock.mockResolvedValue([covered, { ...usdtEstimate, symbol: 'USDT' }]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({}), token({ symbol: 'USDT', address: USDT })]);
      await act(async () => setCallsExternally(OTHER_CALLS));
      await flush();
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();

      expect(erc20Mock.mock.calls.at(-1)![1]).toEqual([{ to: RECIPIENT, value: 0n, data: '0x' }]);
      expect(usdc().isSelectable).toBe(false);
    });

    it('ignores any other error', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(1n), token({})]);
      const asked = erc20Mock.mock.calls.length;

      const marked = [
        new Erc20EstimationError('userOp', bundlerError(-32602, 'invalid params')),
        new Error('insufficient fee balance: 0 < 50000'),
        feeRefusal('0x9999999999999999999999999999999999999999'),
      ].map((error) => hook.markFeeRefused(error));
      await flush();

      expect(marked).toEqual([false, false, false]);
      expect(erc20Mock.mock.calls.length).toBe(asked);
      expect(usdc().isSelectable).toBe(true);
    });

    it('moves an owner-picked token refused at send to one that can pay, before another Confirm', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
      act(() => hook.setSelectedFeeToken(usdc()));
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();

      expect(usdc().isSelectable).toBe(false);
      expect(hook.selectedFeeToken?.isNative).toBe(true);
      expect(blockNow()).toBeNull();
    });

    it('offers the token again once the calls change', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(1n), token({})]);
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();
      expect(usdc().isSelectable).toBe(false);

      await act(async () => setCallsExternally(OTHER_CALLS));
      await flush();

      expect(usdc().isSelectable).toBe(true);
      expect(hook.selectedFeeToken?.symbol).toBe('USDC');
    });
  });

  describe('a refused fee token the owner then funds', () => {
    /** The list as it reads once the account holds `balance` of USDC. */
    const fundUsdc = async (balance: bigint) => {
      await act(async () => setTokensExternally(tokensNow.map((t) => (t.address === USDC ? { ...t, balance } : t))));
      await act(async () => {
        hook.refetch();
      });
      await flush();
    };

    it('offers the token again on the next estimate after a send-time refusal', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(1n), token({})]);
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();
      expect(usdc().isSelectable).toBe(false);
      const asked = erc20Mock.mock.calls.length;

      await fundUsdc(20_000_000n);

      expect(tokensAsked(asked)).toEqual(['USDC']);
      expect(usdc().isSelectable).toBe(true);
      expect(usdc().usedByTransaction).toBe(false);
      expect(hook.selectedFeeToken?.symbol).toBe('USDC');
      expect(blockNow()).toBeNull();
    });

    it('offers the token again on the next estimate after a refusal while estimating', async () => {
      erc20Mock.mockRejectedValueOnce(feeRefusal(USDC)).mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(1n), token({})]);
      expect(usdc().gasCostFormatted).toBe('Insufficient');

      await fundUsdc(20_000_000n);

      expect(usdc().isSelectable).toBe(true);
      expect(hook.selectedFeeToken?.symbol).toBe('USDC');
    });

    it('does not ask again after a refusal while estimating when the balance stays the same', async () => {
      erc20Mock.mockRejectedValueOnce(feeRefusal(USDC)).mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(1n), token({})]);
      const asked = erc20Mock.mock.calls.length;

      await fundUsdc(10_000_000n);

      expect(erc20Mock.mock.calls.length).toBe(asked);
      expect(usdc().gasCostFormatted).toBe('Insufficient');
    });

    it.each([
      ['stays the same', 10_000_000n],
      ['drops', 5_000_000n],
    ])('keeps the refusal when the balance %s', async (_name, balance) => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(1n), token({})]);
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();
      const asked = erc20Mock.mock.calls.length;

      await fundUsdc(balance);

      expect(erc20Mock.mock.calls.length).toBe(asked);
      expect(usdc().isSelectable).toBe(false);
      expect(hook.selectedFeeToken).toBeNull();
    });
  });

  describe('a USDC the owner picked that the estimate then finds short (#693)', () => {
    const pickThenShort = async (ethBalance: bigint) => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(ethBalance), token({})]);
      act(() => hook.setSelectedFeeToken(usdc()));
      erc20Mock.mockResolvedValue([short]);
      await act(async () => {
        hook.refetch();
      });
      await flush();
    };

    it('switches to a token that can pay, with its fee, before Confirm', async () => {
      await pickThenShort(10n ** 18n);

      expect(hook.selectedFeeToken?.isNative).toBe(true);
      expect(hook.gasFee).not.toBe('');
      expect(hook.isPayingWithErc20).toBe(false);
      expect(blockNow()).toBeNull();
    });

    it('reads Insufficient funds when no other token can pay', async () => {
      await pickThenShort(1n);

      expect(hook.selectedFeeToken).toBeNull();
      expect(hook.gasEstimationError).toBe('Insufficient funds');
      expect(blockNow()).toBe('funds');
      expect(usdc().usedByTransaction).toBe(true);
    });

    it('stays selected while it can still pay', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
      act(() => hook.setSelectedFeeToken(usdc()));
      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(hook.selectedFeeToken?.symbol).toBe('USDC');
    });

    it('goes back to the preselection once it leaves the list', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
      act(() => hook.setSelectedFeeToken(usdc()));
      await act(async () => setTokensExternally([nativeEth(10n ** 18n)]));
      await flush();

      expect(hook.selectedFeeToken?.isNative).toBe(true);
    });
  });

  // An estimate that fails for a reason a retry can fix says nothing about whether the token pays.
  describe('a USDC the owner picked whose estimate then fails for a transient reason', () => {
    const transient: Array<[string, () => unknown]> = [
      [
        'a request that times out',
        () => new Erc20EstimationError('userOp', new TimeoutError({ body: {}, url: 'https://paymaster.test' })),
      ],
      ['a 503 from the quote endpoint', () => quoteFailure(new Response('upstream unavailable', { status: 503 }))],
      [
        'a quote check that could not run',
        () => quoteFailure(rpcEnvelope(-32000, 'the fee balance check could not run: try again')),
      ],
      [
        'a 429 from the paymaster',
        () => new Erc20EstimationError('userOp', new HttpRequestError({ status: 429, url: 'https://paymaster.test' })),
      ],
      [
        'a 408 from the paymaster',
        () => new Erc20EstimationError('userOp', new HttpRequestError({ status: 408, url: 'https://paymaster.test' })),
      ],
      ['a -32005 limit exceeded', () => paymasterRpcError(-32005, 'limit exceeded')],
      ['a -32603 internal error', () => paymasterRpcError(-32603, 'internal error')],
      ['a network error in Safari', () => new Erc20EstimationError('quote', new TypeError('Load failed'))],
      [
        'a network error in Firefox',
        () => new Erc20EstimationError('quote', new TypeError('NetworkError when attempting to fetch resource.')),
      ],
      [
        'a 503 from the paymaster',
        () => new Erc20EstimationError('userOp', new HttpRequestError({ status: 503, url: 'https://paymaster.test' })),
      ],
      [
        'a fee check that could not run',
        () =>
          new Erc20EstimationError(
            'userOp',
            new RpcRequestError({
              body: {},
              error: { code: -32000, message: 'the fee balance check could not run: try again' },
              url: 'https://paymaster.test',
            })
          ),
      ],
      [
        'a request that got no response',
        () => new Erc20EstimationError('quote', new HttpRequestError({ url: 'https://paymaster.test' })),
      ],
      ['a bare network error', () => new Error('fetch failed')],
    ];

    it.each(transient)('stays selected and unpriced through %s, and pays once it estimates again', async (_, error) => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
      act(() => hook.setSelectedFeeToken(usdc()));

      erc20Mock.mockRejectedValueOnce(await error());
      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(hook.selectedFeeToken?.symbol).toBe('USDC');
      expect(usdc()).toMatchObject({ isSelectable: false, gasCostFormatted: 'Estimation failed' });
      expect(usdc().usedByTransaction).toBeUndefined();
      expect(hook.selectedFeeToken?.isSelectable).toBe(false);

      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(hook.selectedFeeToken).toMatchObject({ symbol: 'USDC', isSelectable: true, gasCostFormatted: '0.02' });
      expect(hook.isPayingWithErc20).toBe(true);
    });

    // A failure that answers the same way on every retry is a verdict on the token for now.
    it.each([
      [
        'a -32602 from the paymaster that is not the fee refusal',
        () =>
          new Erc20EstimationError(
            'userOp',
            new RpcRequestError({
              body: {},
              error: { code: -32602, message: 'callData calls executeUserOp, the paymaster does not sign it' },
              url: 'https://paymaster.test',
            })
          ),
      ],
      ['a 400 from the quote endpoint', () => quoteFailure(new Response('bad request', { status: 400 }))],
      ['a JSON-RPC error from the quote', () => quoteFailure(rpcEnvelope(-32602, 'unsupported token'))],
      [
        'a paymaster validation error',
        () => new Erc20EstimationError('userOp', bundlerError(-32501, 'paymaster validation failed')),
      ],
    ])('hands the pick back to the preselection on %s', async (_, error) => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
      act(() => hook.setSelectedFeeToken(usdc()));

      const failure = await error();
      expect((failure as Erc20EstimationError).token).toBeUndefined();
      erc20Mock.mockRejectedValueOnce(failure);
      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(usdc().gasCostFormatted).toBe('Estimation failed');
      expect(hook.selectedFeeToken?.isNative).toBe(true);
      expect(blockNow()).toBeNull();
    });

    it('keeps the pick through a transient failure when the ETH leg is short of the prefund', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(
        makeAccount(async () => {
          throw new Error("AA21 didn't pay prefund");
        }),
        [nativeEth(5n), token({})]
      );
      act(() => hook.setSelectedFeeToken(usdc()));
      expect(hook.selectedFeeToken).toMatchObject({ symbol: 'USDC', isSelectable: true });

      erc20Mock.mockRejectedValueOnce(
        new Erc20EstimationError('quote', new TimeoutError({ body: {}, url: 'https://paymaster.test' }))
      );
      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(hook.selectedFeeToken).toMatchObject({
        symbol: 'USDC',
        isSelectable: false,
        gasCostFormatted: 'Estimation failed',
      });

      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(hook.selectedFeeToken).toMatchObject({ symbol: 'USDC', isSelectable: true, gasCostFormatted: '0.02' });
      expect(blockNow()).toBeNull();
    });

    it('keeps a token refused at send used by the transaction through a prefund failure', async () => {
      erc20Mock.mockResolvedValue([covered, usdtEstimate]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({}), token({ symbol: 'USDT', address: USDT })]);
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();
      expect(usdc().usedByTransaction).toBe(true);

      erc20Mock.mockRejectedValueOnce(new Error("AA21 didn't pay prefund: 0.3 USDT required but sender has 0.1"));
      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(usdc()).toMatchObject({ isSelectable: false, usedByTransaction: true, gasCostFormatted: undefined });
      expect(usdt().gasCostFormatted).toBe('0.3');
    });

    it('never renders the old priced quote once the list reads the failure', async () => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
      act(() => hook.setSelectedFeeToken(usdc()));

      erc20Mock.mockRejectedValueOnce(new Error('fetch failed'));
      renders = [];
      await act(async () => {
        hook.refetch();
      });
      await flush();

      const failedRenders = renders.filter((r) => r.tokens.some((t) => t.gasCostFormatted === 'Estimation failed'));
      expect(failedRenders.length).toBeGreaterThan(0);
      for (const r of failedRenders) expect(r.selected?.isSelectable).toBe(false);
    });

    it('hands back a token the paymaster refused when the retry without it fails', async () => {
      erc20Mock.mockResolvedValue([covered, usdtEstimate]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({}), token({ symbol: 'USDT', address: USDT })]);
      act(() => hook.setSelectedFeeToken(usdc()));

      erc20Mock.mockRejectedValueOnce(feeRefusal(USDC)).mockRejectedValueOnce(new Error('fetch failed'));
      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(usdc()).toMatchObject({ isSelectable: false, estimationFailure: undefined });
      expect(usdt().gasCostFormatted).toBe('Estimation failed');
      expect(hook.selectedFeeToken?.isNative).toBe(true);
    });

    it('keeps a refused token used by the transaction when the next estimate fails outright', async () => {
      erc20Mock.mockResolvedValue([covered]);
      const account = passingEth();
      account.getSmartAccountFor = vi.fn(account.getSmartAccountFor);
      await mount(account, [nativeEth(10n ** 18n), token({})]);
      await act(async () => {
        hook.markFeeRefused(feeRefusal(USDC));
      });
      await flush();

      vi.mocked(account.getSmartAccountFor).mockRejectedValueOnce(new Error('lookup timed out'));
      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(usdc()).toMatchObject({ isSelectable: false, usedByTransaction: true, estimationFailure: undefined });
    });

    it.each([
      [
        'a balance revert, which is a shortfall',
        () => new Error('execution reverted: ERC20: transfer amount exceeds balance'),
      ],
      [
        'a call revert, which a retry cannot fix',
        () => bundlerError(-32521, 'execution reverted: Across quote expired'),
      ],
    ])('still moves to the preselection on %s', async (_, error) => {
      erc20Mock.mockResolvedValue([covered]);
      await mount(passingEth(), [nativeEth(10n ** 18n), token({})]);
      act(() => hook.setSelectedFeeToken(usdc()));

      erc20Mock.mockRejectedValueOnce(error());
      await act(async () => {
        hook.refetch();
      });
      await flush();

      expect(hook.selectedFeeToken?.isNative).toBe(true);
    });
  });
});
