// @vitest-environment jsdom
// The fee estimate is what says a batch fails. These run the real fee hook into the real dialog
// with the bundler scripted, and the asset preview in each state it can be in, so the fee row's
// own error is the one the owner reads, whatever the preview says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { RpcRequestError, encodeErrorResult, parseAbi, type Address } from 'viem';
import { getUserOperationError } from 'viem/account-abstraction';

vi.mock('@jaw.id/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    estimateErc20PaymasterCosts: vi.fn(),
    jawPaymasterUrl: () => 'https://paymaster.test',
  };
});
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
// Tooltips render inline, so the detail behind a fee warning is read too.
vi.mock('../ui/tooltip', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return { Tooltip: Pass, TooltipContent: Pass, TooltipProvider: Pass, TooltipTrigger: Pass };
});

import { Erc20EstimationError, estimateErc20PaymasterCosts, type Account } from '@jaw.id/core';
import { TransactionDialog } from './index';
import { useGasEstimation, type TransactionCall } from '../../hooks/useGasEstimation';
import type { FeeTokenOption } from '../FeeTokenSelector';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const erc20Mock = vi.mocked(estimateErc20PaymasterCosts);

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const WALLET = '0x71f2F1c2dc94cDaBFE29Cb355119f8683AE0969b' as Address;
const TRANSFER = ('0xa9059cbb' +
  '1111111111111111111111111111111111111111'.padStart(64, '0') +
  (1_000_000).toString(16).padStart(64, '0')) as `0x${string}`;
const CALLS: TransactionCall[] = [{ to: USDC, value: 0n, data: TRANSFER }];

const eth = (balance: bigint): FeeTokenOption => ({
  uid: 'eth',
  symbol: 'ETH',
  address: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE',
  decimals: 18,
  balance,
  balanceFormatted: balance > 0n ? '1' : '0',
  isNative: true,
  isSelectable: balance > 0n,
});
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
const usdcEstimate = {
  tokenAddress: USDC,
  tokenCost: 20_000n,
  tokenCostFormatted: '0.02',
  tokenCostMax: 40_000n,
  tokenCostMaxFormatted: '0.04',
  tokenCostApproved: 50_000n,
  tokenCostApprovedFormatted: '0.05',
  hasSufficientBalance: true,
};

/** A bundler error, a -32521 call revert unless `code` says otherwise, as viem's `prepareUserOperation` throws it. */
const bundlerRevert = (message: string, code = -32521) =>
  getUserOperationError(new RpcRequestError({ body: {}, error: { code, message }, url: 'https://bundler.test' }), {
    callData: '0x',
    sender: WALLET,
  } as Parameters<typeof getUserOperationError>[1]);

const PREFUND = "UserOperation reverted during simulation: AA21 didn't pay prefund";

const account = (ethLeg: () => Promise<string>): Account =>
  ({
    calculateGasCost: ethLeg,
    getSmartAccountFor: async () => ({}),
    getChain: () => ({ id: 84532 }),
  }) as unknown as Account;

type Preview = { assetsOut: never[]; error: boolean; simulated: boolean; willRevert: boolean };
const PREVIEWS: Record<string, Preview> = {
  reverting: { assetsOut: [], error: false, simulated: true, willRevert: true },
  clean: { assetsOut: [], error: false, simulated: true, willRevert: false },
  failed: { assetsOut: [], error: true, simulated: false, willRevert: false },
};

/** The fee hook of the open screen, so a test can act as the owner. */
let feeNow: ReturnType<typeof useGasEstimation>;

function Screen({ acct, tokens, preview }: { acct: Account; tokens: FeeTokenOption[]; preview: Preview }) {
  const [feeTokens, setFeeTokens] = useState(tokens);
  const fee = useGasEstimation({
    account: acct,
    transactionCalls: CALLS,
    chainId: 84532,
    apiKey: 'test-key',
    feeTokens,
    onFeeTokensUpdate: setFeeTokens,
  });
  feeNow = fee;
  return (
    <TransactionDialog
      open
      onOpenChange={() => undefined}
      transactions={[{ to: USDC, data: TRANSFER, chainId: 84532 }]}
      walletAddress={WALLET}
      gasFee={fee.gasFee}
      gasFeeLoading={fee.gasFeeLoading}
      gasEstimationError={fee.gasEstimationError}
      onRetryEstimation={fee.refetch}
      estimatingTokenCosts={fee.estimatingTokenCosts}
      sponsored={false}
      feeTokens={feeTokens}
      selectedFeeToken={fee.selectedFeeToken ?? undefined}
      onFeeTokenSelect={fee.setSelectedFeeToken}
      isPayingWithErc20={fee.isPayingWithErc20}
      assetsOut={preview.assetsOut}
      assetsIn={[]}
      assetPreviewError={preview.error}
      assetPreviewSimulated={preview.simulated}
      assetPreviewWillRevert={preview.willRevert}
      onConfirm={async () => undefined}
      onCancel={() => undefined}
      isProcessing={false}
      networkName="Base Sepolia"
      mainnetRpcUrl="https://mainnet.example"
    />
  );
}

let root: Root | null = null;

async function open(acct: Account, tokens: FeeTokenOption[], preview: Preview) {
  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () => root!.render(<Screen acct={acct} tokens={tokens} preview={preview} />));
  for (let i = 0; i < 30; i++) await act(() => Promise.resolve());
  const read = () => ({
    text: container.textContent ?? '',
    confirm: [...container.querySelectorAll('button')].at(-1)!,
  });
  return { ...read(), read };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  vi.restoreAllMocks();
  erc20Mock.mockReset();
});

const REVERTS = [
  ['a call revert', 'execution reverted: INSUFFICIENT_OUTPUT_AMOUNT', 'Transaction will fail'],
  ['a balance revert', 'execution reverted: ERC20: transfer amount exceeds balance', 'Insufficient funds'],
] as const;

const WALLETS = [
  ['ETH only', [eth(10n ** 18n)], false],
  ['ETH and USDC', [eth(10n ** 18n), usdc], false],
  ['USDC only', [eth(0n), usdc], true],
] as const;

describe('a fee estimate that fails because the calls revert', () => {
  describe.each(REVERTS)('on %s', (_name, message, rowText) => {
    describe.each(WALLETS)('paying from %s', (_wallet, tokens, ethEmpty) => {
      it.each(Object.keys(PREVIEWS))('shows its own error with the preview %s', async (state) => {
        erc20Mock.mockRejectedValue(new Erc20EstimationError('userOp', bundlerRevert(message), USDC));
        const acct = account(async () => {
          throw ethEmpty ? new Error(PREFUND) : bundlerRevert(message);
        });

        const { text, confirm } = await open(acct, [...tokens], PREVIEWS[state]);

        expect(text).toContain(rowText);
        expect(text).not.toContain('likely to fail');
        expect(confirm.disabled).toBe(true);
      });
    });
  });
});

describe('a batch the preview sees revert while the fee estimate passes', () => {
  it('shows no likely-to-fail warning and leaves Confirm enabled', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    const { text, confirm } = await open(
      account(async () => '0.0002'),
      [eth(10n ** 18n), usdc],
      PREVIEWS.reverting
    );

    expect(text).not.toContain('likely to fail');
    expect(text).not.toContain('Transaction will fail');
    expect(confirm.disabled).toBe(false);
  });
});

describe('a fee estimate that fails because the calls revert, after the owner picked a token', () => {
  it.each(REVERTS)('shows its own error on %s', async (_name, message, rowText) => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    const ethLeg = vi.fn(async () => '0.0002');
    const { read } = await open(account(ethLeg), [eth(10n ** 18n), usdc], PREVIEWS.clean);
    await act(async () => feeNow.setSelectedFeeToken({ ...usdc, ...usdcEstimate, isSelectable: true }));

    erc20Mock.mockRejectedValue(new Erc20EstimationError('userOp', bundlerRevert(message), USDC));
    ethLeg.mockRejectedValue(bundlerRevert(message));
    await act(async () => feeNow.refetch());
    for (let i = 0; i < 30; i++) await act(() => Promise.resolve());

    const { text, confirm } = read();
    expect(text).toContain(rowText);
    expect(text).not.toContain('Estimation failed');
    expect(confirm.disabled).toBe(true);
  });

  it('blames the calls, not the fee token, on a balance revert', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    const ethLeg = vi.fn(async () => '0.0002');
    const { read } = await open(account(ethLeg), [eth(10n ** 18n), usdc], PREVIEWS.clean);
    await act(async () => feeNow.setSelectedFeeToken({ ...usdc, ...usdcEstimate, isSelectable: true }));

    const balanceRevert = bundlerRevert(REVERTS[1][1]);
    erc20Mock.mockRejectedValue(new Erc20EstimationError('userOp', balanceRevert, USDC));
    ethLeg.mockRejectedValue(balanceRevert);
    await act(async () => feeNow.refetch());
    for (let i = 0; i < 30; i++) await act(() => Promise.resolve());

    const { text } = read();
    expect(text).toContain("doesn't hold enough of the asset this transaction spends");
    expect(text).not.toContain('to cover the network fee');
    expect(text).not.toContain('Pick another token');
    expect(text).not.toContain('Retry');
  });

  // The paymaster fails to take the fee token in its validation (AA33), so the calls never ran. The
  // coin estimate fails for another reason, so the pick stays on USDC.
  it('keeps the retry on a fee-token shortfall in paymaster validation', async () => {
    erc20Mock.mockResolvedValue([usdcEstimate]);
    const ethLeg = vi.fn(async () => '0.0002');
    const { read } = await open(account(ethLeg), [eth(10n ** 18n), usdc], PREVIEWS.clean);
    await act(async () => feeNow.setSelectedFeeToken({ ...usdc, ...usdcEstimate, isSelectable: true }));

    const shortfall = encodeErrorResult({
      abi: parseAbi(['error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)']),
      errorName: 'ERC20InsufficientBalance',
      args: [WALLET, 10_000n, 50_000n],
    });
    const aa33 = bundlerRevert(`FailedOpWithRevert(0,"AA33 reverted",${shortfall})`);
    erc20Mock.mockRejectedValue(new Erc20EstimationError('userOp', aa33, USDC));
    ethLeg.mockRejectedValue(new Error('HTTP request failed. Status: 503'));
    await act(async () => feeNow.refetch());
    for (let i = 0; i < 30; i++) await act(() => Promise.resolve());

    const { text } = read();
    expect(feeNow.selectedFeeToken?.symbol).toBe('USDC');
    expect(text).toContain('Estimation failed');
    expect(text).toContain("The fee in USDC couldn't be estimated");
    expect(text).toContain('Retry');
    expect(text).not.toContain("doesn't hold enough of the asset this transaction spends");
  });

  // Dust ETH stays selectable, so its prefund error keeps USDC selected with no block, and the
  // paymaster's own transfer of USDC is what fails, whatever code the bundler sends it with.
  it.each([-32521, -32500, -32501])(
    'keeps the retry with dust ETH on an AA33 fee-token shortfall sent as %i',
    async (code) => {
      erc20Mock.mockResolvedValue([usdcEstimate]);
      const ethLeg = vi.fn(async () => '0.0002');
      const { read } = await open(account(ethLeg), [eth(1000n), usdc], PREVIEWS.clean);
      await act(async () => feeNow.setSelectedFeeToken({ ...usdc, ...usdcEstimate, isSelectable: true }));

      const aa33 = bundlerRevert('execution reverted: AA33 reverted: ERC20: transfer amount exceeds balance', code);
      erc20Mock.mockRejectedValue(new Erc20EstimationError('userOp', aa33, USDC));
      ethLeg.mockRejectedValue(new Error(PREFUND));
      await act(async () => feeNow.refetch());
      for (let i = 0; i < 30; i++) await act(() => Promise.resolve());

      const { text } = read();
      expect(feeNow.selectedFeeToken?.symbol).toBe('USDC');
      expect(text).toContain('Estimation failed');
      expect(text).toContain("The fee in USDC couldn't be estimated");
      expect(text).toContain('Retry');
      expect(text).not.toContain("doesn't hold enough of the asset this transaction spends");
    }
  );
});
