// @vitest-environment jsdom
// The paymaster can refuse a fee token at send time because the calls would leave it short. Both
// transaction wrappers hand that refusal to the fee estimate and keep the dialog open, so the
// owner can pay with another token; any other send error still settles the request.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { RpcRequestError } from 'viem';
import { Erc20EstimationError } from '@jaw.id/core';

const send = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    Account: { get: async () => ({ sendCalls: send, sendTransaction: send }), getAuthenticatedAddress: () => null },
    handleGetCapabilitiesRequest: async () => ({}),
  };
});

const markFeeRefused = vi.fn();
vi.mock('../hooks/useGasEstimation', () => ({
  useGasEstimation: () => ({
    gasFee: '0.0002',
    gasFeeLoading: false,
    gasEstimationError: '',
    tokenEstimates: [],
    estimatingTokenCosts: false,
    selectedFeeToken: null,
    setSelectedFeeToken: () => undefined,
    isPayingWithErc20: false,
    refetch: () => undefined,
    markFeeRefused,
  }),
}));
vi.mock('../hooks/useAssetPreview', () => ({
  useAssetPreview: () => ({ assetsOut: [], assetsIn: [], error: false, simulated: true }),
}));
vi.mock('../hooks/usePermissionExecution', () => ({
  usePermissionExecution: () => ({ onBehalfOf: undefined, loading: false, problem: undefined }),
}));
let confirm: () => Promise<void> = async () => undefined;
vi.mock('../components/TransactionDialog', () => ({
  TransactionDialog: ({ onConfirm }: { onConfirm: () => Promise<void> }) => {
    confirm = onConfirm;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');
/** Every handler a test opens, so afterEach can unmount a dialog still holding its success tick. */
const handlers: InstanceType<typeof ReactUIHandler>[] = [];

const FROM = '0x1111111111111111111111111111111111111111';
const TO = '0x2222222222222222222222222222222222222222';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const requests = [
  [
    'wallet_sendCalls',
    { id: 'c', type: 'wallet_sendCalls', data: { from: FROM, chainId: 84532, calls: [{ to: TO }] } },
  ],
  ['eth_sendTransaction', { id: 't', type: 'eth_sendTransaction', data: { from: FROM, chainId: 84532, to: TO } }],
] as const;

const refusal = () =>
  new Erc20EstimationError(
    'userOp',
    new RpcRequestError({
      body: {},
      error: { code: -32602, message: 'insufficient fee balance: 0 < 50000' },
      url: 'https://paymaster.test',
    }),
    USDC
  );

/** Opens the request, presses Confirm, and says whether the request settled. */
async function confirmWith(request: unknown) {
  const handler = new ReactUIHandler();
  handlers.push(handler);
  (handler as unknown as { config: Record<string, unknown> }).config = {
    apiKey: 'test-key',
    defaultChainId: 84532,
    paymasters: {},
  };
  let settled = false;
  await act(async () => {
    void handler
      .request(request as Parameters<ReactUIHandler['request']>[0])
      .finally(() => (settled = true))
      // eslint-disable-next-line ci-checks/no-swallowed-errors -- the test reads the outcome through settled
      .catch(() => undefined);
  });
  await act(() => confirm());
  await act(() => Promise.resolve());
  return settled;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  send.mockReset();
  markFeeRefused.mockReset();
});
afterEach(async () => {
  await act(async () => {
    // A test can end with its dialog open or holding its success tick. Unmount it now: left mounted,
    // a token read that is still retrying updates it once jsdom is gone, which fails the run.
    for (const handler of handlers.splice(0)) {
      handler.dismiss();
      (handler as unknown as { pendingTeardown: (() => void) | null }).pendingTeardown?.();
    }
  });
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('ReactUIHandler on a fee token refused at send time', () => {
  it.each(requests)('for %s, marks the token and keeps the dialog open', async (_name, request) => {
    const error = refusal();
    send.mockRejectedValue(error);
    markFeeRefused.mockReturnValue(true);

    const settled = await confirmWith(request);

    expect(markFeeRefused).toHaveBeenCalledWith(error);
    expect(settled).toBe(false);
  });

  it.each(requests)('for %s, settles the request on any other send error', async (_name, request) => {
    send.mockRejectedValue(new Error('execution reverted'));
    markFeeRefused.mockReturnValue(false);

    expect(await confirmWith(request)).toBe(true);
  });
});
