// @vitest-environment jsdom
// After a transaction is sent the dialog shows the success tick, then goes, and then the dApp gets its
// answer. Whatever ends the tick early, the answer is the transaction that was sent. The dialog is
// stubbed and confirmed through its props, as in the fee refusal test.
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

type DialogProps = { onConfirm: () => Promise<void>; onCancel: () => void; isSuccess?: boolean };
let dialog: DialogProps | undefined;
let crashOnTick = false;
vi.mock('../components/TransactionDialog', async (importActual) => ({
  ...(await importActual<typeof import('../components/TransactionDialog')>()),
  TransactionDialog: (props: DialogProps) => {
    dialog = props;
    if (props.isSuccess && crashOnTick) throw new Error('render failed');
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');
/** Every handler a test opens, so afterEach can unmount its dialog. */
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
  crashOnTick = false;
});
afterEach(async () => {
  // Left mounted, a token read that is still retrying updates a dialog once jsdom is gone, which fails the run.
  await act(async () => handlers.splice(0).forEach((handler) => handler.dismiss()));
  await act(async () => undefined);
  vi.useRealTimers();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Opens the request's dialog. `onAnswer` runs the moment the dApp hears. */
async function open(
  request: (typeof cases)[number][1],
  onAnswer: () => void = () => undefined,
  options?: ConstructorParameters<typeof ReactUIHandler>[0]
) {
  const handler = new ReactUIHandler(options);
  handlers.push(handler);
  (handler as unknown as { config: Record<string, unknown> }).config = {
    apiKey: 'test-key',
    defaultChainId: 84532,
    paymasters: {},
  };
  const answer: { value?: unknown } = {};
  await act(async () => {
    void handler.request(request as Parameters<ReactUIHandler['request']>[0]).then((r) => {
      answer.value = r;
      onAnswer();
    });
  });
  await vi.waitFor(() => expect(dialog?.onConfirm).toBeDefined());
  return { handler, answer };
}

/** A provider that shows its dialogs through `handler`. A temporary signer signs in first, with no screen here. */
function createProvider(handler: InstanceType<typeof ReactUIHandler>) {
  handlers.push(handler);
  const answerDialogs = handler.request.bind(handler);
  vi.spyOn(handler, 'request').mockImplementation((async (request: UIRequest) =>
    request.type === 'wallet_connect'
      ? { id: request.id, approved: true, data: { accounts: [{ address: FROM }] } }
      : answerDialogs(request)) as typeof handler.request);
  return JAW.create({
    apiKey: 'test-key',
    defaultChainId: 84532,
    preference: { mode: Mode.AppSpecific, showTestnets: true, uiHandler: handler },
  }).provider;
}

const SEND_CALLS = {
  method: 'wallet_sendCalls',
  params: [{ version: '2.0.0', chainId: '0x14a34', from: FROM, calls: [{ to: TO, value: '0x0' }] }],
};

describe('ReactUIHandler transaction success', () => {
  it.each(cases)('for %s, shows the success tick, then answers the dApp', async (_name, request, data) => {
    let onAnswer: { container: Element | null; bodyPointerEvents: string } | undefined;
    const { answer } = await open(request, () => {
      onAnswer = { container: container(), bodyPointerEvents: document.body.style.pointerEvents };
    });
    expect(dialog?.isSuccess).toBeFalsy();
    // As the dialog's modal layer leaves it.
    document.body.style.pointerEvents = 'none';

    vi.useFakeTimers();
    await act(() => dialog!.onConfirm());
    expect(dialog?.isSuccess).toBe(true);
    await act(async () => vi.advanceTimersByTime(849));
    expect(container()).not.toBeNull();
    expect(answer.value).toBeUndefined();

    await act(async () => vi.advanceTimersByTime(1));
    expect(answer.value).toMatchObject({ approved: true, data });
    // Nothing of ours is on the page when the dApp hears, or touches it afterwards.
    expect(onAnswer).toEqual({ container: null, bodyPointerEvents: '' });
    document.body.style.pointerEvents = 'none';
    await act(async () => vi.advanceTimersByTime(2000));
    expect(document.body.style.pointerEvents).toBe('none');
  });

  // What was sent stays sent, so nothing that ends the tick may reject it or lose the answer.
  describe.each(cases)('for %s, answers with what was sent when', (_name, request, data) => {
    type Handler = InstanceType<typeof ReactUIHandler>;
    const hide = () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    };
    it.each<[string, (handler: Handler) => unknown]>([
      ['the handler is cleaned up', (handler) => handler.cleanup()],
      ['the dialogs are dismissed', (handler) => handler.dismiss()],
      ['the page is hidden', hide],
      [
        'another request opens',
        (handler) => void handler.request({ ...request, id: 'next' } as Parameters<Handler['request']>[0]),
      ],
      [
        'removing the dialog fails, and the handler is cleaned up',
        (handler) => {
          const shown = container() as HTMLElement;
          shown.removeEventListener = () => {
            throw new Error('teardown failed');
          };
          return handler.cleanup();
        },
      ],
    ])('%s during the tick', async (_how, end) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const { handler, answer } = await open(request);
      vi.useFakeTimers();
      await act(() => dialog!.onConfirm());
      expect(answer.value).toBeUndefined();

      await act(async () => void end(handler));

      expect(answer.value).toMatchObject({ id: request.id, approved: true, data });
    });

    it('the tick is over, though the dialog was cancelled during it', async () => {
      const { answer } = await open(request);
      vi.useFakeTimers();
      await act(() => dialog!.onConfirm());

      await act(async () => dialog!.onCancel());
      expect(answer.value).toBeUndefined();

      await act(async () => vi.advanceTimersByTime(850));
      expect(answer.value).toMatchObject({ approved: true, data });
    });

    it('the tick fails to render', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      crashOnTick = true;
      const { answer } = await open(request);

      await act(() => dialog!.onConfirm());

      expect(answer.value).toMatchObject({ approved: true, data });
      expect(container()).toBeNull();
    });

    it('the dialog went while it was being sent', async () => {
      let sent: (value: unknown) => void = () => undefined;
      const sending = new Promise((resolve) => (sent = resolve));
      send.sendCalls.mockReturnValue(sending);
      send.sendTransaction.mockReturnValue(sending);
      const { answer } = await open(request);
      let confirming: Promise<void> | undefined;
      await act(async () => void (confirming = dialog!.onConfirm()));
      // The page took it out, as by emptying its body.
      await act(async () => container()?.remove());
      expect(answer.value).toBeUndefined();

      await act(async () => {
        sent(data);
        await confirming;
      });

      expect(answer.value).toMatchObject({ approved: true, data });
    });
  });

  it.each(cases)('for %s, shows no success tick when the send fails', async (_name, request) => {
    send.sendCalls.mockRejectedValue(new Error('execution reverted'));
    send.sendTransaction.mockRejectedValue(new Error('execution reverted'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { answer } = await open(request);
    await act(() => dialog!.onConfirm());

    expect(answer.value).toMatchObject({ approved: false });
    expect(dialog?.isSuccess).toBeFalsy();
    expect(container()).toBeNull();
  });

  it.each(cases)('for %s, shows no success tick when the paymaster refuses the fee token', async (_name, request) => {
    send.sendCalls.mockRejectedValue(new Error('insufficient fee balance'));
    send.sendTransaction.mockRejectedValue(new Error('insufficient fee balance'));
    markFeeRefused.mockReturnValue(true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { answer } = await open(request);
    await act(() => dialog!.onConfirm());

    // The request stays open on another token to pay with, so nothing is answered and nothing ticks.
    expect(answer.value).toBeUndefined();
    expect(dialog?.isSuccess).toBeFalsy();
    expect(container()).not.toBeNull();
  });

  // The handler itself goes to JAW.create, as an app passes it: the SDK store persists the
  // preference, handler included, with JSON.stringify, right after the dialog answers, so what the
  // handler holds must serialize. wallet_sendCalls is sent without connecting first, through a
  // temporary signer the provider cleans up once the request resolves. eth_sendTransaction needs a
  // connection, and a disconnect during its tick still answers with the hash.
  it.each([
    ['wallet_sendCalls', 'without connecting first', SEND_CALLS.params, { id: BATCH }],
    ['eth_sendTransaction', 'after connecting', [{ from: FROM, to: TO, value: '0x0' }], HASH],
  ] as const)('shows the tick of a %s sent %s, then answers', async (method, when, params, sent) => {
    const provider = createProvider(new ReactUIHandler());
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
    expect(dialog?.isSuccess).toBe(true);
    expect(container()).not.toBeNull();
    expect(answer ?? failure).toBeUndefined();
    if (when === 'after connecting') await act(() => provider.disconnect());
    await vi.waitFor(() => expect(answer ?? failure).toBeDefined(), { timeout: 2000 });

    expect(failure).toBeUndefined();
    expect(answer).toMatchObject(sent);
    expect(container()).toBeNull();
  });

  // Each goes through a temporary signer of its own, and the first one's is cleaned up once its
  // request is answered, which is when the second one's dialog opens.
  it('answers a request made without connecting during the tick of another', async () => {
    const provider = createProvider(new ReactUIHandler());
    const answers: unknown[] = [];
    const ask = () => act(async () => void provider.request(SEND_CALLS).then((answer) => answers.push(answer)));
    await ask();
    await vi.waitFor(() => expect(dialog?.onConfirm).toBeDefined(), { timeout: 5000 });
    await act(() => dialog!.onConfirm());
    expect(dialog?.isSuccess).toBe(true);

    await ask();
    await vi.waitFor(() => expect(dialog?.isSuccess).toBe(false));
    expect(answers).toHaveLength(1);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container()).not.toBeNull();

    await act(() => dialog!.onConfirm());
    expect(dialog?.isSuccess).toBe(true);
    await vi.waitFor(() => expect(answers).toHaveLength(2), { timeout: 2000 });
    expect(container()).toBeNull();
  });

  // A session that has ended signs nothing more, so its open request is refused and its dialog goes.
  it('refuses a request still unanswered when the dApp disconnects', async () => {
    const provider = createProvider(new ReactUIHandler());
    await act(() => provider.request({ method: 'eth_requestAccounts' }));
    const answered = vi.fn();
    const refused = vi.fn();
    await act(async () => {
      const params = [{ from: FROM, to: TO, value: '0x0' }];
      void provider.request({ method: 'eth_sendTransaction', params }).then(answered, refused);
    });
    await vi.waitFor(() => expect(dialog?.onConfirm).toBeDefined(), { timeout: 5000 });

    await act(() => provider.disconnect());

    await vi.waitFor(() => expect(refused).toHaveBeenCalledOnce());
    expect(refused.mock.calls[0][0]).toMatchObject({ code: 4001 });
    expect(container()).toBeNull();
    expect(answered).not.toHaveBeenCalled();
  });

  it('answers with the hash when the dApp disconnects while the transaction is being sent', async () => {
    let sent: (hash: string) => void = () => undefined;
    send.sendTransaction.mockReturnValue(new Promise((resolve) => (sent = resolve)));
    const provider = createProvider(new ReactUIHandler());
    await act(() => provider.request({ method: 'eth_requestAccounts' }));
    const answered = vi.fn();
    const refused = vi.fn();
    await act(async () => {
      const params = [{ from: FROM, to: TO, value: '0x0' }];
      void provider.request({ method: 'eth_sendTransaction', params }).then(answered, refused);
    });
    await vi.waitFor(() => expect(dialog?.onConfirm).toBeDefined(), { timeout: 5000 });
    let confirming: Promise<void> | undefined;
    await act(async () => void (confirming = dialog!.onConfirm()));

    await act(() => provider.disconnect());
    expect(refused).not.toHaveBeenCalled();
    await act(async () => {
      sent(HASH);
      await confirming;
    });

    await vi.waitFor(() => expect(answered).toHaveBeenCalledWith(HASH), { timeout: 2000 });
    expect(refused).not.toHaveBeenCalled();
    expect(container()).toBeNull();
  });

  // The dialog's modal is up before its screen is built, and the page under it is inert.
  it.each([
    ['without connecting first', false],
    ['after connecting', true],
  ])('leaves no dialog behind when the screen of a request sent %s cannot be built', async (_when, connect) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const provider = createProvider(new ReactUIHandler());
    if (connect) await act(() => provider.request({ method: 'eth_requestAccounts' }));

    let failure: unknown;
    await act(async () => {
      const params = [{ address: FROM, request: { type: '0x45' } }];
      await provider.request({ method: 'wallet_sign', params }).catch((e) => (failure = e));
    });

    expect(failure).toBeDefined();
    expect(container()).toBeNull();
  });

  // A host with nothing behind the card, whose page the user may close as soon as they read it.
  describe('with answerBeforeTick', () => {
    it('answers at approval, and the temporary signer it cleans up leaves the tick', async () => {
      const provider = createProvider(new ReactUIHandler({ answerBeforeTick: true }));
      let answer: unknown;
      await act(async () => void provider.request(SEND_CALLS).then((r) => (answer = r)));
      await vi.waitFor(() => expect(dialog?.onConfirm).toBeDefined(), { timeout: 5000 });

      await act(() => dialog!.onConfirm());
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

      expect(answer).toMatchObject({ id: BATCH });
      expect(dialog?.isSuccess).toBe(true);
      expect(container()).not.toBeNull();
      await vi.waitFor(() => expect(container()).toBeNull(), { timeout: 2000 });
    });

    it('keeps the tick when dismissed, and ends it when another request opens', async () => {
      const { handler, answer } = await open(cases[0][1], undefined, { answerBeforeTick: true });
      await act(() => dialog!.onConfirm());
      expect(answer.value).toMatchObject({ approved: true, data: cases[0][2] });
      const first = container();

      await act(async () => handler.dismiss());
      expect(container()).toBe(first);

      await act(async () => void handler.request({ ...cases[0][1], id: 'next' } as never));
      expect(first?.isConnected).toBe(false);
      expect(document.querySelectorAll('[data-jaw-modal-container]')).toHaveLength(1);
    });
  });
});
