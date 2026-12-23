// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AddFundsDialog } from '../components/AddFundsDialog';
import { ReactUIHandler, type ReactUIHandlerOptions } from './ReactUIHandler';

let shown: ComponentProps<typeof AddFundsDialog> | null = null;
vi.mock('../components/AddFundsDialog', () => ({
  AddFundsDialog: (props: ComponentProps<typeof AddFundsDialog>) => {
    shown = props;
    return null;
  },
}));

const REQUEST = {
  id: 'req-funds',
  type: 'wallet_addFunds',
  data: { address: '0x742149f6aB17d7d2FD3A29ae2782b26EDa9c6F82', chainId: 8453, token: 'ETH' },
} as unknown as Parameters<ReactUIHandler['request']>[0];

const open = async (options?: ReactUIHandlerOptions) => {
  const handler = new ReactUIHandler(options);
  await act(async () => void handler.request(REQUEST));
  return handler;
};

const ONRAMP = {
  isAvailable: vi.fn(),
  createOrder: vi.fn(),
  orderStatus: vi.fn(),
  savedOrder: vi.fn(),
  saveOrder: vi.fn(),
  forgetOrder: vi.fn(),
};

describe('ReactUIHandler add funds', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    shown = null;
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  });
  afterEach(() => {
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it('offers no purchase unless the host sells one', async () => {
    const handler = await open();
    expect(shown).not.toBeNull();
    expect(shown?.onramp).toBeUndefined();
    await act(async () => handler.dismiss());
  });

  it.each([true, undefined])('tells the screen whether a chain was chosen: anyChain %s', async (anyChain) => {
    const handler = new ReactUIHandler();
    const request = { ...REQUEST, data: { ...(REQUEST as { data: object }).data, anyChain } };
    await act(async () => void handler.request(request as typeof REQUEST));
    expect(shown?.anyChain).toBe(anyChain);
    await act(async () => handler.dismiss());
  });

  it('hands the screen the seller and the token to start on', async () => {
    const handler = await open({ onramp: ONRAMP });
    expect(shown?.onramp).toBe(ONRAMP);
    expect(shown?.token).toBe('ETH');
    await act(async () => handler.dismiss());
  });

  it('closes the screen when dismissed with no purchase running', async () => {
    const handler = await open({ onramp: ONRAMP });
    let kept: boolean | undefined;
    await act(async () => void (kept = handler.dismiss()));
    expect(kept).toBe(false);
    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  // The owner is paying in another tab, and this screen is the only place that says how it went.
  it('keeps the screen when dismissed during a purchase, until the owner closes it', async () => {
    const handler = await open({ onramp: ONRAMP });
    act(() => shown?.onPurchaseChange?.(true));

    let kept: boolean | undefined;
    await act(async () => void (kept = handler.dismiss()));
    expect(kept).toBe(true);
    expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();

    await act(async () => shown?.onDone?.());
    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  // A phone can discard the page mid-purchase without any event, so the host is told at the start.
  it('tells the host when a purchase starts, and when the owner closes its screen', async () => {
    const onPurchaseChange = vi.fn();
    await open({ onramp: ONRAMP, onPurchaseChange });
    act(() => shown?.onPurchaseChange?.(false));
    expect(onPurchaseChange).not.toHaveBeenCalled();

    act(() => shown?.onPurchaseChange?.(true));
    expect(onPurchaseChange.mock.calls).toEqual([[true]]);

    await act(async () => shown?.onDone?.());
    expect(onPurchaseChange.mock.calls).toEqual([[true], [false]]);
  });

  it('closes again once the purchase is no longer running', async () => {
    const handler = await open({ onramp: ONRAMP });
    act(() => shown?.onPurchaseChange?.(true));
    act(() => shown?.onPurchaseChange?.(false));
    await act(async () => void handler.dismiss());
    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });
});
