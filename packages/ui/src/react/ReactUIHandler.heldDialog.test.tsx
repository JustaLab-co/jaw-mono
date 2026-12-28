// @vitest-environment jsdom
// While the success tick is held the dApp already has its answer, so the page must be its own again:
// focus it sets stays, and a modal it opens keeps its lock on the body. The transaction dialog is
// stubbed down to a button in the real modal (native <dialog> and Radix), which is what is tested.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';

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

type DialogProps = { open: boolean; onConfirm: () => Promise<void>; isSuccess?: boolean };
let crashOnHold = false;
vi.mock('../components/TransactionDialog', async (importActual) => {
  const { DefaultDialog } = await import('../components/DefaultDialog');
  const { DialogHeldContext } = await import('../lib/utils');
  const { useContext } = await import('react');
  return {
    ...(await importActual<typeof import('../components/TransactionDialog')>()),
    TransactionDialog: ({ open, onConfirm, isSuccess }: DialogProps) => {
      if (useContext(DialogHeldContext) && crashOnHold) throw new Error('render failed');
      return (
        <DefaultDialog open={open}>
          {isSuccess ? <h2>Transaction submitted</h2> : <button onClick={() => void onConfirm()}>Confirm</button>}
        </DefaultDialog>
      );
    },
  };
});

const { ReactUIHandler } = await import('./ReactUIHandler');

const FROM = '0x1111111111111111111111111111111111111111';
const TO = '0x2222222222222222222222222222222222222222';
const cases = [
  [
    'wallet_sendCalls',
    { id: 'c', type: 'wallet_sendCalls', data: { from: FROM, chainId: 84532, calls: [{ to: TO }] } },
  ],
  ['eth_sendTransaction', { id: 't', type: 'eth_sendTransaction', data: { from: FROM, chainId: 84532, to: TO } }],
] as const;

const container = () => document.querySelector('[data-jaw-modal-container]');

/**
 * What jsdom lacks of the native modal dialog and popovers: while a modal is open the page outside
 * it cannot take focus, closing it returns focus to the element that had it before, and showing a
 * dialog as a popover moves focus into it.
 */
function installNativeModal() {
  const proto = HTMLDialogElement.prototype;
  const original = {
    showModal: proto.showModal,
    close: proto.close,
    focus: HTMLElement.prototype.focus,
    remove: proto.remove,
    closest: Element.prototype.closest,
    querySelectorAll: document.querySelectorAll,
  };
  const before = new WeakMap<HTMLElement, HTMLElement>();
  const modals = new Set<HTMLDialogElement>();
  proto.showModal = function () {
    // Browsers remember the element itself, not the shadow host the document reports.
    const active = document.activeElement;
    before.set(this, (active?.shadowRoot?.activeElement ?? active) as HTMLElement);
    this.open = true;
    modals.add(this);
  };
  // A removed dialog stops being modal.
  proto.remove = function () {
    modals.delete(this);
    original.remove.call(this);
  };
  proto.close = function () {
    const wasModal = modals.delete(this);
    this.open = false;
    const previous = before.get(this);
    before.delete(this);
    if (previous && (wasModal || this.contains(document.activeElement))) previous.focus();
  };
  proto.showPopover = function () {
    if (modals.has(this) || !this.hasAttribute('popover')) throw new DOMException('', 'InvalidStateError');
    poppedOver.add(this);
    this.tabIndex = -1;
    this.focus();
  };
  // jsdom has no `:modal` and no hit test. Here any point hits the topmost modal.
  Element.prototype.closest = function (this: Element, selector: string) {
    if (selector !== 'dialog:modal') return original.closest.call(this, selector);
    return [...modals].reverse().find((modal) => modal.contains(this)) ?? null;
  } as typeof original.closest;
  document.querySelectorAll = ((selector: string) =>
    selector === 'dialog:modal'
      ? [...modals].filter((modal) => document.contains(modal))
      : original.querySelectorAll.call(document, selector)) as typeof document.querySelectorAll;
  const hit = () => [...modals].pop() ?? document.body;
  document.elementFromPoint = () => {
    const root = hit().getRootNode();
    return root instanceof ShadowRoot ? root.host : hit();
  };
  ShadowRoot.prototype.elementFromPoint = hit;
  document.elementsFromPoint = () => (modals.size ? [hit()] : [container() as Element]);
  HTMLElement.prototype.focus = function (options) {
    const top = [...modals].pop();
    if (top && !top.contains(this)) return;
    original.focus.call(this, options);
  };
  return () => {
    proto.showModal = original.showModal;
    proto.close = original.close;
    HTMLElement.prototype.focus = original.focus;
    delete (proto as { showPopover?: unknown }).showPopover;
    Element.prototype.closest = original.closest;
    for (const own of ['querySelectorAll', 'elementFromPoint', 'elementsFromPoint'])
      delete (document as unknown as Record<string, unknown>)[own];
    delete (ShadowRoot.prototype as { elementFromPoint?: unknown }).elementFromPoint;
    delete (proto as { remove?: unknown }).remove;
  };
}

/** The dialogs shown as popovers, so in the top layer without being modal. */
let poppedOver: Set<Element>;
let handler: InstanceType<typeof ReactUIHandler>;
let restoreNative: () => void;
let opener: HTMLButtonElement;
let input: HTMLInputElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  send.sendCalls.mockResolvedValue({ id: '0xef', chainId: 84532 });
  send.sendTransaction.mockResolvedValue('0xcd');
  crashOnHold = false;
  poppedOver = new Set();
  restoreNative = installNativeModal();
  opener = document.body.appendChild(document.createElement('button'));
  input = document.body.appendChild(document.createElement('input'));
  opener.focus();
});
afterEach(async () => {
  // Unmount a dialog still holding its tick, so its Radix layers don't reach the next test.
  await act(async () => (handler as unknown as { pendingTeardown: (() => void) | null }).pendingTeardown?.());
  await act(async () => vi.advanceTimersByTime(0));
  vi.useRealTimers();
  restoreNative();
  document.body.innerHTML = '';
  document.body.removeAttribute('style');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Sends the request, confirms it, and runs `onAnswer` the moment the dApp hears. */
async function confirm(request: (typeof cases)[number][1], onAnswer: () => void) {
  handler = new ReactUIHandler();
  (handler as unknown as { config: Record<string, unknown> }).config = {
    apiKey: 'test-key',
    defaultChainId: 84532,
    paymasters: {},
  };
  let answer: unknown;
  await act(async () => {
    void handler.request(request as Parameters<ReactUIHandler['request']>[0]).then((r) => {
      answer = r;
      onAnswer();
    });
  });
  const button = await vi.waitFor(() => {
    const found = container()?.querySelector('button');
    expect(found).toBeTruthy();
    return found as HTMLButtonElement;
  });
  // The modal is really up: the page can't take focus and the body takes no clicks.
  input.focus();
  expect(document.activeElement).not.toBe(input);
  expect(document.body.style.pointerEvents).toBe('none');

  vi.useFakeTimers();
  await act(async () => button.click());
  await act(async () => vi.advanceTimersByTime(0));
  return answer;
}

describe('ReactUIHandler while the success tick is held', () => {
  it.each(cases)('for %s, focus the dApp sets on the answer stays, through the teardown', async (_name, request) => {
    await confirm(request, () => input.focus());

    expect(container()?.textContent).toContain('Transaction submitted');
    expect(document.activeElement).toBe(input);

    await act(async () => vi.advanceTimersByTime(850));
    expect(container()).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it.each(cases)('for %s, focus is back on the opener when the dApp hears', async (_name, request) => {
    let focused: Element | null = null;
    await confirm(request, () => (focused = document.activeElement));

    expect(focused).toBe(opener);
  });

  it.each(cases)('for %s, a modal the dApp opens on the answer keeps the body locked', async (_name, request) => {
    await confirm(request, () => (document.body.style.pointerEvents = 'none'));
    expect(container()).not.toBeNull();

    await act(async () => vi.advanceTimersByTime(850));
    expect(container()).toBeNull();
    expect(document.body.style.pointerEvents).toBe('none');
  });

  it.each(cases)('for %s, the tick stays in the top layer', async (_name, request) => {
    await confirm(request, () => undefined);

    expect(poppedOver.has(container() as Element)).toBe(true);
    expect((container() as HTMLDialogElement).open).toBe(false);
  });

  // Pico and sanitize.css ship `dialog:not([open]) { display: none }`, and a popover has no `open`.
  it('shows the tick on a page whose CSS hides closed dialogs', async () => {
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = 'dialog:not([open]) { display: none }';
    try {
      await confirm(cases[0][1], () => undefined);

      expect(getComputedStyle(container() as Element).display).toBe('block');
    } finally {
      style.remove();
    }
  });

  // The card stays in the body, so nothing the dApp does to its own modal takes the tick along.
  it.each([
    ['keeps', () => undefined],
    ['closes', (modal: HTMLDialogElement) => modal.close()],
    ['removes', (modal: HTMLDialogElement) => modal.remove()],
    ['replaces the contents of', (modal: HTMLDialogElement) => modal.replaceChildren('Done')],
    ['hides', (modal: HTMLDialogElement) => (modal.style.display = 'none')],
  ])('keeps the tick when the dApp %s its native modal on the answer', async (_name, change) => {
    const modal = document.body.appendChild(document.createElement('dialog'));
    const field = modal.appendChild(document.createElement('input'));
    modal.showModal();
    field.focus();
    let focused: Element | null = null;
    await confirm(cases[0][1], () => {
      focused = document.activeElement;
      change(modal);
    });

    expect(focused).toBe(field);
    expect(container()?.parentElement).toBe(document.body);
    expect(poppedOver.has(container() as Element)).toBe(true);
    expect(container()?.textContent).toContain('Transaction submitted');

    await act(async () => vi.advanceTimersByTime(850));
    expect(container()).toBeNull();
  });

  describe('with a native modal that makes the card inert', () => {
    const TYPES = ['pointerdown', 'mousedown', 'touchstart', 'pointerup', 'mouseup', 'touchend', 'click'];
    let heard: string[];

    /** A modal holding a button, which is what a press on the inert card really hits. */
    const openModal = (parent: Node = document.body) => {
      const modal = parent.appendChild(document.createElement('dialog'));
      const button = modal.appendChild(document.createElement('button'));
      modal.showModal();
      for (const type of [...TYPES, 'cancel']) button.addEventListener(type, () => heard.push(type));
      return button;
    };
    const fire = (target: Element, type: string, at = 150, detail = 1) => {
      const event = new MouseEvent(type, { bubbles: true, composed: true, cancelable: true, detail, clientX: at });
      if (type.startsWith('touch')) Object.assign(event, { changedTouches: [{ clientX: at, clientY: 0 }] });
      return target.dispatchEvent(event);
    };
    const hold = async (onAnswer: () => void = () => undefined) => {
      await confirm(cases[0][1], onAnswer);
      const card = container()?.querySelector('[data-slot="dialog-content"]') as HTMLElement;
      card.getBoundingClientRect = () =>
        card.isConnected ? ({ left: 100, right: 200, top: 0, bottom: 100 } as DOMRect) : new DOMRect();
    };
    beforeEach(() => (heard = []));

    it.each(['the page', 'an open shadow root', 'a closed shadow root'])(
      'keeps a press on the card from a modal in %s',
      async (where) => {
        const mode = where.includes('closed') ? 'closed' : 'open';
        const host = document.body.appendChild(document.createElement('div'));
        const button = openModal(where === 'the page' ? document.body : host.attachShadow({ mode }));
        await hold();

        expect(TYPES.map((type) => fire(button, type))).toEqual(TYPES.map(() => false));
        expect(heard).toEqual([]);
      }
    );

    it('leaves presses beside the card, and clicks from the keyboard, to the modal', async () => {
      const button = openModal();
      await hold();

      TYPES.forEach((type) => fire(button, type, 50));
      expect(heard).toEqual(TYPES);
      act(() => void vi.advanceTimersByTime(0));
      fire(button, 'click', 150, 0);
      expect(heard).toEqual([...TYPES, 'click']);
    });

    it('lets a drag that began beside the card end over it', async () => {
      const button = openModal();
      await hold();

      fire(button, 'pointerdown', 50);
      fire(button, 'pointerup');
      expect(heard).toEqual(['pointerdown', 'pointerup']);
    });

    it('leaves a modal opened on the answer, above the card, its clicks', async () => {
      openModal();
      let above: HTMLElement | undefined;
      await hold(() => (above = openModal()));

      TYPES.forEach((type) => fire(above as HTMLElement, type));
      expect(heard).toEqual(TYPES);
    });

    // A press on the backdrop asks a modal with closedby="any" to close.
    it('stops a press on the card from closing the modal, but not Escape', async () => {
      const button = openModal();
      await hold();

      expect(fire(button, 'cancel')).toBe(true);
      fire(button, 'pointerdown');
      expect(fire(button, 'cancel')).toBe(false);
      expect(heard).toEqual(['cancel']);
    });

    it('contains a press that outlasts the hold, and nothing after it', async () => {
      const button = openModal();
      await hold();
      fire(button, 'pointerdown');
      await act(async () => vi.advanceTimersByTime(850));
      expect(container()).toBeNull();

      fire(button, 'pointerup');
      fire(button, 'click');
      expect(heard).toEqual([]);
      await act(async () => vi.advanceTimersByTime(0));
      TYPES.forEach((type) => fire(button, type));
      expect(heard).toEqual(TYPES);
    });

    it('gives the modal its clicks back once the hold is over', async () => {
      const button = openModal();
      await hold();
      await act(async () => vi.advanceTimersByTime(850));

      TYPES.forEach((type) => fire(button, type));
      expect(heard).toEqual(TYPES);
    });
  });

  it('leaves nothing focused when nothing was', async () => {
    opener.blur();
    await confirm(cases[0][1], () => undefined);

    expect(document.activeElement).toBe(document.body);
  });

  it('gives focus back inside a shadow root', async () => {
    const host = document.body.appendChild(document.createElement('div'));
    const inner = host.attachShadow({ mode: 'open' }).appendChild(document.createElement('button'));
    inner.focus();
    await confirm(cases[0][1], () => undefined);

    expect(host.shadowRoot?.activeElement).toBe(inner);
  });

  it('still shows the tick, above the page, where popovers are not supported', async () => {
    delete (HTMLDialogElement.prototype as { showPopover?: unknown }).showPopover;
    await confirm(cases[0][1], () => input.focus());

    expect((container() as HTMLDialogElement).open).toBe(true);
    expect((container() as HTMLElement).style.zIndex).toBe('2147483647');
    expect(document.activeElement).toBe(input);
  });

  // The host's modal closes on a press outside it, which it hears on the document.
  it.each(cases)('for %s, the page does not hear a click on the card', async (_name, request) => {
    await confirm(request, () => input.focus());
    const heard = vi.fn();
    const types = ['pointerdown', 'mousedown', 'touchstart', 'pointerup', 'mouseup', 'touchend', 'click'];
    for (const type of types) document.addEventListener(type, heard);
    try {
      const card = container()?.querySelector('h2') as HTMLElement;
      const notPrevented = types.map((type) =>
        card.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }))
      );
      expect(heard).not.toHaveBeenCalled();
      // The default of mousedown is what would take focus from the input.
      expect(notPrevented).toEqual(types.map(() => false));

      opener.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      for (const type of types) document.removeEventListener(type, heard);
    }
  });

  it.each(cases)('for %s, only the card takes clicks during the hold', async (_name, request) => {
    await confirm(request, () => undefined);

    expect((container() as HTMLElement).style.pointerEvents).toBe('none');
    expect((container()?.querySelector('[data-slot="dialog-content"]') as HTMLElement).style.pointerEvents).toBe(
      'auto'
    );
    expect(document.body.style.pointerEvents).toBe('');
  });

  it.each(cases)('for %s, a tick that fails to render still answers with the result', async (_name, request) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    crashOnHold = true;

    expect(await confirm(request, () => undefined)).toMatchObject({ approved: true });
    expect(container()).toBeNull();
  });
});
