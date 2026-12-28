// @vitest-environment jsdom
// After a transaction is sent, the dApp gets its answer at once and the dialog holds the success
// tick for a moment before it goes away, as the signing dialogs do. The dialog is stubbed and
// confirmed through its props, as in the fee refusal test.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { JAW, Mode, type UIRequest } from '@jaw.id/core';

const send = vi.hoisted(() => ({ sendCalls: vi.fn(), sendTransaction: vi.fn() }));
const markFeeRefused = vi.hoisted(() => vi.fn(() => false));
vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    Account: {
      get: async () => send,
      getAuthenticatedAddress: () => null,
      getStoredAccounts: () => [],
      getCurrentAccount: () => null,
    },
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

type DialogProps = { onConfirm: () => Promise<void>; isSuccess?: boolean };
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
  ],
  ['eth_sendTransaction', { id: 't', type: 'eth_sendTransaction', data: { from: FROM, chainId: 84532, to: TO } }, HASH],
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
    // A test can end with its dialog open or holding its success tick. Unmount it now: left mounted,
    // a token read that is still retrying updates it once jsdom is gone, which fails the run.
    for (const handler of handlers.splice(0)) {
      handler.dismiss();
      (handler as unknown as { pendingTeardown: (() => void) | null }).pendingTeardown?.();
    }
  });
  await act(async () => undefined);
  vi.useRealTimers();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ReactUIHandler transaction success', () => {
  it.each(cases)('for %s, answers the dApp first, then holds the success tick', async (_name, request, data) => {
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

  // The dialog's modal layer sets pointer-events: none on the body. A host that opens its own Radix
  // modal the moment the dApp hears would save that as the body's own value and put it back when
  // its modal closes, leaving the page unclickable. The held dialog takes no clicks, so it hands
  // them back before it answers.
  it.each(cases)('for %s, gives the page its clicks back before the dApp hears', async (_name, request) => {
    const handler = new ReactUIHandler();
    handlers.push(handler);
    (handler as unknown as { config: Record<string, unknown> }).config = {
      apiKey: 'test-key',
      defaultChainId: 84532,
      paymasters: {},
    };
    let bodyWhenAnswered: string | undefined;
    await act(async () => {
      void handler
        .request(request as Parameters<ReactUIHandler['request']>[0])
        .then(() => (bodyWhenAnswered = document.body.style.pointerEvents));
    });
    await vi.waitFor(() => expect(dialog?.onConfirm).toBeDefined());
    document.body.style.pointerEvents = 'none';

    await act(() => dialog!.onConfirm());

    expect(bodyWhenAnswered).toBe('');
    expect(dialog?.isSuccess).toBe(true);
  });

  // The handler itself goes to JAW.create, as an app passes it: the SDK store persists the
  // preference, handler included, with JSON.stringify, right after the dialog answers, so whatever
  // the handler holds during the tick must serialize. wallet_sendCalls is sent without connecting
  // first, through a temporary signer the provider cleans up as soon as the request resolves; that
  // cleanup must not cut the tick short. eth_sendTransaction needs a connection.
  it.each([
    [
      'wallet_sendCalls',
      'without connecting first',
      [{ version: '2.0.0', chainId: '0x14a34', from: FROM, calls: [{ to: TO, value: '0x0' }] }],
      { id: BATCH },
    ],
    ['eth_sendTransaction', 'after connecting', [{ from: FROM, to: TO, value: '0x0' }], HASH],
  ] as const)('answers a %s sent %s, then holds the tick', async (method, when, params, sent) => {
    const handler = new ReactUIHandler();
    handlers.push(handler);
    // The temporary signer signs in first; that screen is not what this test is about.
    const answerDialogs = handler.request.bind(handler);
    vi.spyOn(handler, 'request').mockImplementation((async (request: UIRequest) =>
      request.type === 'wallet_connect'
        ? { id: request.id, approved: true, data: { accounts: [{ address: FROM }] } }
        : answerDialogs(request)) as typeof handler.request);
    const { provider } = JAW.create({
      apiKey: 'test-key',
      defaultChainId: 84532,
      preference: { mode: Mode.AppSpecific, showTestnets: true, uiHandler: handler },
    });
    if (when === 'after connecting') await act(() => provider.request({ method: 'eth_requestAccounts' }));
    let answer: unknown;
    let failure: unknown;
    await act(async () => {
      void provider.request({ method, params: params as unknown as unknown[] }).then(
        (r) => (answer = r),
        (e) => (failure = e)
      );
    });
    await vi.waitFor(() => expect(dialog?.onConfirm).toBeDefined(), { timeout: 5000 });

    await act(() => dialog!.onConfirm());
    await vi.waitFor(() => expect(answer ?? failure).toBeDefined());

    expect(failure).toBeUndefined();
    expect(answer).toMatchObject(sent);
    expect(dialog?.isSuccess).toBe(true);
    expect(container()).not.toBeNull();
    await vi.waitFor(() => expect(container()).toBeNull(), { timeout: 2000 });
  });
});
