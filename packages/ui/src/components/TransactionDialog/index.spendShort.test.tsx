// @vitest-environment jsdom
// An owner sending more of a token than they hold is told so by the fee estimate. These run the
// real fee hook into the real dialog with the bundler scripted, and read the fee row's tooltip.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { RpcRequestError, type Address } from 'viem';
import { getUserOperationError } from 'viem/account-abstraction';

vi.mock('@jaw.id/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    estimateErc20PaymasterCosts: vi.fn(),
    jawPaymasterUrl: () => 'https://paymaster.test',
  };
});
vi.mock('../ui/tooltip', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return { TooltipProvider: Pass, Tooltip: Pass, TooltipTrigger: Pass, TooltipContent: Pass };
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

/** A bundler's -32521 call revert, as viem's `prepareUserOperation` throws it. */
const bundlerRevert = (message: string, data?: string) =>
  getUserOperationError(
    new RpcRequestError({ body: {}, error: { code: -32521, message, data }, url: 'https://bundler.test' }),
    { callData: '0x', sender: WALLET } as Parameters<typeof getUserOperationError>[1]
  );

// The revert data Base Sepolia's node returns for a USDC transfer above the balance.
const EXCEEDS_DATA =
  '0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002645524332303a207472616e7366657220616d6f756e7420657863656564732062616c616e63650000000000000000000000000000000000000000000000000000';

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
  const confirm = [...container.querySelectorAll('button')].at(-1)!;
  return { text: container.textContent ?? '', confirm };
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

const SPEND_SHORT = "This account doesn't hold enough of the asset this transaction spends.";
const FEE_SHORT = "This account can't cover the network fee";

const SHORTFALLS = [
  ['decoded', 'execution reverted: ERC20: transfer amount exceeds balance', undefined],
  ['left as raw Error(string) data', 'execution reverted', EXCEEDS_DATA],
] as const;

const WALLETS = [
  ['ETH only', [eth(10n ** 18n)], false],
  ['ETH and USDC', [eth(10n ** 18n), usdc], false],
  ['USDC only', [eth(0n), usdc], true],
] as const;

describe('a fee estimate that fails because the calls spend more than the account holds', () => {
  describe.each(SHORTFALLS)('with the reason %s', (_form, message, data) => {
    it.each(WALLETS)('says the spent asset is short, paying from %s', async (_wallet, tokens, ethEmpty) => {
      erc20Mock.mockRejectedValue(new Erc20EstimationError('userOp', bundlerRevert(message, data), USDC));
      const acct = account(async () => {
        throw ethEmpty ? new Error(PREFUND) : bundlerRevert(message, data);
      });

      const { text, confirm } = await open(acct, [...tokens], PREVIEWS.clean);

      expect(text).toContain('Insufficient funds');
      expect(text).toContain(SPEND_SHORT);
      expect(text).not.toContain(FEE_SHORT);
      expect(text).not.toContain('Transaction will fail');
      expect(confirm.disabled).toBe(true);
    });
  });
});

describe('a fee no token can pay', () => {
  it('still says the network fee is not covered', async () => {
    erc20Mock.mockRejectedValue(new Error(PREFUND));
    const { text, confirm } = await open(
      account(async () => {
        throw new Error(PREFUND);
      }),
      [eth(0n), usdc],
      PREVIEWS.clean
    );

    expect(text).toContain('Insufficient funds');
    expect(text).toContain(FEE_SHORT);
    expect(text).not.toContain(SPEND_SHORT);
    expect(confirm.disabled).toBe(true);
  });
});

// What a bundler answers when the fee side fails, each worded so it also matches a balance pattern.
const FEE_SIDE = [
  'execution reverted: insufficient funds for gas * price + value',
  'execution reverted: AA33 reverted: ERC20: transfer amount exceeds balance',
  'execution reverted: AA33 reverted 0xe450d38c',
  "execution reverted: AA21 didn't pay prefund: insufficient balance",
];

describe('a fee-side error worded like a balance revert', () => {
  it.each(FEE_SIDE.flatMap((m) => [[m, 'the same'] as const, [m, 'a prefund error'] as const]))(
    'keeps the network-fee wording: %s, with %s on the ETH leg',
    async (message, ethLeg) => {
      erc20Mock.mockRejectedValue(new Erc20EstimationError('userOp', bundlerRevert(message), USDC));
      const { text, confirm } = await open(
        account(async () => {
          throw ethLeg === 'the same' ? bundlerRevert(message) : new Error(PREFUND);
        }),
        [eth(0n), usdc],
        PREVIEWS.clean
      );

      expect(text).toContain('Insufficient funds');
      expect(text).not.toContain(SPEND_SHORT);
      expect(confirm.disabled).toBe(true);
    }
  );
});
