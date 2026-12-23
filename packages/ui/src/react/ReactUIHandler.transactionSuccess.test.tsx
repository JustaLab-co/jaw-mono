// @vitest-environment jsdom
// After a transaction is sent, the dApp gets its answer at once and the dialog holds the success
// tick for a moment before it goes away, as the signing dialogs do. The dialog is stubbed and
// confirmed through its props, as in the fee refusal test.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';

const send = vi.hoisted(() => ({ sendCalls: vi.fn(), sendTransaction: vi.fn() }));
const markFeeRefused = vi.hoisted(() => vi.fn(() => false));
vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    Account: { get: async () => send, getAuthenticatedAddress: () => null },
    handleGetCapabilitiesRequest: async () => ({}),
  };
});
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

type DialogProps = { onConfirm: () => Promise<void>; isSuccess?: boolean; successLabel?: string };
let dialog: DialogProps | undefined;
vi.mock('../components/TransactionDialog', async (importActual) => ({
  ...(await importActual<typeof import('../components/TransactionDialog')>()),
  TransactionDialog: (props: DialogProps) => {
    dialog = props;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');
/** Every handler a test opens, so afterEach can unmount a dialog still holding its success tick. */
const handlers: InstanceType<typeof ReactUIHandler>[] = [];

const FROM = '0x1111111111111111111111111111111111111111';
const TO = '0x2222222222222222222222222222222222222222';
const HASH = `0x${'cd'.repeat(32)}`;
const BATCH = `0x${'ef'.repeat(32)}`;

const cases = [
  [
    'wallet_sendCalls',
    { id: 'c', type: 'wallet_sendCalls', data: { from: FROM, chainId: 84532, calls: [{ to: TO }] } },
    { id: BATCH, chainId: 84532 },
    'Transaction submitted',
  ],
  [
    'eth_sendTransaction',
    { id: 't', type: 'eth_sendTransaction', data: { from: FROM, chainId: 84532, to: TO } },
    HASH,
    'Transaction confirmed',
  ],
] as const;

const container = () => document.querySelector('[data-jaw-modal-container]');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  send.sendCalls.mockResolvedValue({ id: BATCH, chainId: 84532 });
  send.sendTransaction.mockResolvedValue(HASH);
  markFeeRefused.mockReset();
  markFeeRefused.mockReturnValue(false);
  dialog = undefined;
});
afterEach(async () => {
  await act(async () => {
    for (const handler of handlers.splice(0)) await handler.cleanup();
  });
  await act(async () => undefined);
  vi.useRealTimers();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ReactUIHandler transaction success', () => {
  it.each(cases)('for %s, answers the dApp first, then holds the success tick', async (_name, request, data, label) => {
    const handler = new ReactUIHandler();
    handlers.push(handler);
    (handler as unknown as { config: Record<string, unknown> }).config = {
      apiKey: 'test-key',
      defaultChainId: 84532,
      paymasters: {},
    };
    let answer: unknown;
    await act(async () => {
      void handler.request(request as Parameters<ReactUIHandler['request']>[0]).then((r) => (answer = r));
    });
    await vi.waitFor(() => expect(dialog?.onConfirm).toBeDefined());
    expect(dialog?.isSuccess).toBeFalsy();

    vi.useFakeTimers();
    await act(() => dialog!.onConfirm());

    expect(answer).toMatchObject({ approved: true, data });
    expect(dialog?.isSuccess).toBe(true);
    expect(dialog?.successLabel).toBe(label);
    expect(container()).not.toBeNull();

    await act(async () => vi.advanceTimersByTime(849));
    expect(container()).not.toBeNull();
    await act(async () => vi.advanceTimersByTime(1));
    expect(container()).toBeNull();
  });

  it.each(cases)('for %s, shows no success tick when the send fails', async (_name, request) => {
    send.sendCalls.mockRejectedValue(new Error('execution reverted'));
    send.sendTransaction.mockRejectedValue(new Error('execution reverted'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const handler = new ReactUIHandler();
    handlers.push(handler);
    (handler as unknown as { config: Record<string, unknown> }).config = {
      apiKey: 'test-key',
      defaultChainId: 84532,
      paymasters: {},
    };
    let answer: unknown;
    await act(async () => {
      void handler.request(request as Parameters<ReactUIHandler['request']>[0]).then((r) => (answer = r));
    });
    await vi.waitFor(() => expect(dialog?.onConfirm).toBeDefined());
    await act(() => dialog!.onConfirm());

    expect(answer).toMatchObject({ approved: false });
    expect(dialog?.isSuccess).toBeFalsy();
    expect(container()).toBeNull();
  });

  it.each(cases)('for %s, shows no success tick when the paymaster refuses the fee token', async (_name, request) => {
    send.sendCalls.mockRejectedValue(new Error('insufficient fee balance'));
    send.sendTransaction.mockRejectedValue(new Error('insufficient fee balance'));
    markFeeRefused.mockReturnValue(true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const handler = new ReactUIHandler();
    handlers.push(handler);
    (handler as unknown as { config: Record<string, unknown> }).config = {
      apiKey: 'test-key',
      defaultChainId: 84532,
      paymasters: {},
    };
    let answer: unknown;
    await act(async () => {
      void handler.request(request as Parameters<ReactUIHandler['request']>[0]).then((r) => (answer = r));
    });
    await vi.waitFor(() => expect(dialog?.onConfirm).toBeDefined());
    await act(() => dialog!.onConfirm());

    // The request stays open on another token to pay with, so nothing is answered and nothing ticks.
    expect(answer).toBeUndefined();
    expect(dialog?.isSuccess).toBeFalsy();
    expect(container()).not.toBeNull();
  });
});
