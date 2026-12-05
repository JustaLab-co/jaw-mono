// @vitest-environment jsdom
// An owner executing a Safe transaction from keys: the real TransactionModal and the real
// @jaw.id/ui dialog show the Safe's action, read from the Safe on the chain, and confirming sends
// exactly the call that was shown. The fee and the wallet's own balance preview are mocked, and
// the network is the signing corpus's one-Safe node: nothing it answers comes from the request.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import type { Chain } from '@jaw.id/core';
import type { TransactionRequestData } from './index';
import { safeNode } from '../../signing-corpus/harness';

const sendCalls = vi.fn();
const sendTransaction = vi.fn();

vi.mock('@jaw.id/ui', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/ui')>();
  return {
    ...actual,
    loadFeeTokenOptions: async () => [],
    usePermissionExecution: () => ({ onBehalfOf: undefined, loading: false, problem: undefined }),
    // The wallet's own balance changes: nothing leaves the wallet that executes.
    useAssetPreview: () => ({
      assetsOut: [],
      assetsIn: [],
      error: false,
      loading: false,
      simulated: true,
      willRevert: false,
      revertCause: undefined,
    }),
    useGasEstimation: () => ({
      gasFee: '0.00001',
      gasFeeLoading: false,
      gasEstimationError: '',
      tokenEstimates: [],
      estimatingTokenCosts: false,
      selectedFeeToken: null,
      setSelectedFeeToken: () => undefined,
      isPayingWithErc20: false,
      refetch: () => undefined,
    }),
  };
});

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  // TODO(core): drop once @jaw.id/core exports gasLimitsFromCapability.
  const { gasLimitsFromCapability } = await import('../../testing/gas-limits-standin');
  return { ...actual, gasLimitsFromCapability, handleGetCapabilitiesRequest: async () => ({}) };
});

const OWNER: Address = '0x1111111111111111111111111111111111111111';
vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({
    account: { sendCalls, sendTransaction },
    isLoading: false,
    walletAddress: '0x1111111111111111111111111111111111111111',
  }),
}));

const { TransactionModal } = await import('./index');

const SAFE: Address = '0x5afe5afE5afE5afE5afE5aFe5aFe5Afe5Afe5AfE';
const USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const RECIPIENT: Address = '0x65Dca2A2E86e9a02A4169dCb0D6dE0a8a2D921e0';
const ZERO: Address = '0x0000000000000000000000000000000000000000';
const CHAIN = { id: 8453, rpcUrl: 'https://rpc.example' } as Chain;

const TRANSFER: Hex = encodeFunctionData({
  abi: parseAbi(['function transfer(address to, uint256 amount)']),
  args: [RECIPIENT, 1_000_000n],
});
const EXEC: Hex = encodeFunctionData({
  abi: parseAbi([
    'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)',
  ]),
  args: [USDC, 0n, TRANSFER, 0, 0n, 0n, 0n, ZERO, ZERO, '0x'],
});

const request = (data: Hex): TransactionRequestData => ({
  method: 'wallet_sendCalls',
  transactions: [{ to: SAFE, data, value: '0x0', chainId: 8453 }],
  chainId: 8453,
  from: OWNER,
});

let root: Root;
const onSuccess = vi.fn();
const onError = vi.fn();
const text = () => document.body.textContent ?? '';

async function open(transactionRequest: TransactionRequestData) {
  await act(async () => {
    root.render(
      <TransactionModal
        transactionRequest={transactionRequest}
        chain={CHAIN}
        apiKey="test-key"
        onSuccess={onSuccess}
        onError={onError}
      />
    );
  });
  // The Safe is read from the chain before the screen is what an owner confirms from.
  await vi.waitFor(() => expect(text()).not.toContain('Reading the Safe'));
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.body.appendChild(document.createElement('div')));
  vi.stubGlobal(
    'fetch',
    safeNode({
      address: SAFE,
      version: '1.5.0',
      owners: [OWNER, RECIPIENT],
      threshold: '2',
      nonce: '0',
      implementation: '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e',
    })
  );
  sendCalls.mockReset().mockResolvedValue({ id: '0xcalls', chainId: 8453 });
  sendTransaction.mockReset();
  onSuccess.mockReset();
  onError.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('TransactionModal executing a Safe transaction', () => {
  it("shows the Safe's action, read from the Safe, and sends exactly the call it showed", async () => {
    await open(request(EXEC));

    // The To row names the Safe the chain confirms, and the action is the Safe's, not the wallet's.
    expect(text()).toContain('Safe · 0x5afe...5AfE');
    expect(text()).toContain('Safe Action');
    expect(text()).not.toContain('Safe Action Proposal');
    expect(text()).toContain('0x8335...2913');
    expect(text()).not.toContain("isn't a Safe");

    const confirm = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Confirm');
    expect(confirm?.disabled).toBe(false);
    await act(async () => confirm?.click());

    await vi.waitFor(() => expect(sendCalls).toHaveBeenCalledTimes(1));
    const [calls] = sendCalls.mock.calls[0] as [Array<{ to: string; data?: string; value?: unknown }>];
    expect(calls).toHaveLength(1);
    expect(calls[0].to.toLowerCase()).toBe(SAFE.toLowerCase());
    expect(calls[0].data).toBe(EXEC);
  });

  it('does not call a contract that only takes execTransaction calldata a Safe', async () => {
    vi.stubGlobal(
      'fetch',
      safeNode({
        address: SAFE,
        version: '1.5.0',
        owners: [OWNER, RECIPIENT],
        threshold: '2',
        nonce: '0',
        implementation: '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e',
        code: '0x6080604052',
      })
    );
    await open(request(EXEC));
    expect(text()).not.toContain('Safe · 0x5afe');
    expect(text()).toContain("answers like a Safe, but its code isn't a Safe 1.5.0's");
  });
});
