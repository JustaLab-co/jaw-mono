// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AddFundsDialog } from '../components/AddFundsDialog';
import type { OnrampClient, OnrampOffer, OnrampOrderStatus, SavedOrder } from './useBuyCrypto';

vi.mock('./useChainIcons', () => ({ useChainIcons: () => ({}) }));
vi.mock('./useReverseIdentity', () => ({ useReverseIdentity: () => ({ name: null, plainName: null, avatar: null }) }));

const ADDRESS = '0x742149f6aB17d7d2FD3A29ae2782b26EDa9c6F82';
const OPEN_URL = 'https://api.justaname.id/proxy/v2/onramp/open/token';
const HOUR = 3_600_000;
const BASE = 8453;
const BASE_SEPOLIA = 84532;

let host: HTMLDivElement;
let root: Root;
let status: OnrampOrderStatus;
/** The payments tried on the order, which a new try adds to. */
let attempts: number;
/** What the browser keeps, which every screen and tab shares. */
let saved: SavedOrder | null;
let tab: {
  opener: unknown;
  closed: boolean;
  location: { replace: ReturnType<typeof vi.fn> };
  close: ReturnType<typeof vi.fn>;
};

const client = (over: Partial<OnrampClient> = {}) => ({
  isAvailable: vi.fn(async () => true),
  createOrder: vi.fn(async () => ({
    orderId: 'order-1',
    openUrl: OPEN_URL,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  })),
  orderStatus: vi.fn(async () => ({ status, attempts })),
  savedOrder: vi.fn((_offer: OnrampOffer) => saved),
  saveOrder: vi.fn((_offer: OnrampOffer, order: Omit<SavedOrder, 'fits'>) => void (saved = { ...order, fits: true })),
  forgetOrder: vi.fn((_address: string, orderId: string) => {
    if (saved?.orderId === orderId) saved = null;
  }),
  ...over,
});

const show = (props: Partial<Parameters<typeof AddFundsDialog>[0]> = {}) =>
  act(async () =>
    root.render(
      <AddFundsDialog
        open
        address={ADDRESS}
        chainId={BASE}
        mainnetRpcUrl="https://rpc.test"
        onDone={vi.fn()}
        {...props}
      />
    )
  );

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name) as HTMLButtonElement | undefined;
const tap = (name: string) => act(async () => button(name)!.click());
const buyUntil = async (next: OnrampOrderStatus) => {
  await tap('Buy crypto');
  status = next;
  await later(5_000);
};
const line = () => document.querySelector('[role="status"]')?.textContent ?? '';
const solid = (b?: HTMLButtonElement) => !!b?.className.split(' ').includes('bg-primary');
const names = () => [...document.querySelectorAll('[data-slot="button"]')].map((b) => b.textContent?.trim());
const later = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );
  status = 'LINK_ISSUED';
  attempts = 1;
  saved = null;
  tab = { opener: window, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
  vi.spyOn(window, 'open').mockImplementation(() => tab as unknown as Window);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Buy crypto on the add funds screen', () => {
  it('is not there when the host gives no onramp', async () => {
    await show();
    expect(button('Done')).toBeDefined();
    expect(button('Buy crypto')).toBeUndefined();
  });

  it('is not there when nothing can be bought in the region', async () => {
    await show({ onramp: client({ isAvailable: vi.fn(async () => false) }) });
    expect(button('Buy crypto')).toBeUndefined();
  });

  it('is not there when the check fails', async () => {
    await show({ onramp: client({ isAvailable: vi.fn(async () => Promise.reject(new Error('down'))) }) });
    expect(button('Buy crypto')).toBeUndefined();
  });

  it('is not there on a testnet, where a real payment makes no sense', async () => {
    const onramp = client();
    await show({ onramp, chainId: BASE_SEPOLIA });
    expect(button('Buy crypto')).toBeUndefined();
    expect(onramp.isAvailable).not.toHaveBeenCalled();
  });

  it('offers only the mainnets the screen takes deposits on', async () => {
    const onramp = client();
    await show({ onramp, chains: [BASE, 10, BASE_SEPOLIA], token: 'ETH' });
    expect(onramp.isAvailable).toHaveBeenCalledWith({
      address: ADDRESS,
      chainId: BASE,
      chainIds: [BASE, 10],
      token: 'ETH',
    });
  });

  // The wallet's default is not a choice, so it must never be sent as one.
  it('sends neither a chain nor a token when none was named', async () => {
    const onramp = client();
    await show({ onramp, anyChain: true, chains: [BASE, 10] });
    await tap('Buy crypto');
    const offer = { address: ADDRESS, chainIds: [BASE, 10] };
    expect(onramp.isAvailable.mock.calls).toEqual([[offer]]);
    expect(onramp.createOrder.mock.calls).toEqual([[offer]]);
  });

  it.each([[[BASE_SEPOLIA, BASE]], [[BASE, BASE_SEPOLIA]]])(
    'offers the mainnets of several chains whichever comes first: %j',
    async (chains) => {
      const onramp = client();
      await show({ onramp, anyChain: true, chainId: chains[0], chains });
      expect(button('Buy crypto')).toBeDefined();
      expect(onramp.isAvailable).toHaveBeenCalledWith({ address: ADDRESS, chainIds: [BASE] });
    }
  );

  it.each([undefined, [BASE_SEPOLIA, 11155111]])(
    'offers nothing on a testnet wallet with chains %j',
    async (chains) => {
      await show({ onramp: client(), anyChain: true, chainId: BASE_SEPOLIA, chains });
      expect(button('Buy crypto')).toBeUndefined();
    }
  );

  it('offers every mainnet when the app names no chains', async () => {
    const onramp = client();
    await show({ onramp });
    const { chainIds } = (onramp.isAvailable.mock.calls as unknown as [{ chainIds: number[] }][])[0][0];
    expect(chainIds).toEqual(expect.arrayContaining([1, 10, 137, 8453, 42161]));
    expect(chainIds).not.toContain(BASE_SEPOLIA);
  });

  it('makes no order until the tap', async () => {
    const onramp = client();
    await show({ onramp });
    expect(onramp.createOrder).not.toHaveBeenCalled();
  });

  // A tab opened after the order call is no longer the tap's, so Safari blocks it.
  it('opens the tab in the tap itself, cut off from this page, and sends it to the order', async () => {
    let made!: () => void;
    const order = { orderId: 'order-1', openUrl: OPEN_URL, expiresAt: new Date(Date.now() + 1e6).toISOString() };
    const onramp = client({ createOrder: vi.fn(() => new Promise<typeof order>((r) => (made = () => r(order)))) });
    await show({ onramp });

    await tap('Buy crypto');
    expect(window.open).toHaveBeenCalledTimes(1);
    expect(tab.opener).toBeNull();
    expect(tab.location.replace).not.toHaveBeenCalled();

    await act(async () => made());
    expect(tab.location.replace).toHaveBeenCalledWith(OPEN_URL);
  });

  it('gives a link when the browser blocks the tab', async () => {
    vi.mocked(window.open).mockReturnValue(null);
    await show({ onramp: client() });
    await tap('Buy crypto');
    const link = document.querySelector<HTMLAnchorElement>(`a[href="${OPEN_URL}"]`);
    expect(link?.target).toBe('_blank');
    expect(link?.rel).toContain('noopener');
  });

  it('closes the empty tab and says so when no order can be made', async () => {
    await show({ onramp: client({ createOrder: vi.fn(async () => Promise.reject(new Error('paused'))) }) });
    await tap('Buy crypto');
    expect(tab.close).toHaveBeenCalled();
    expect(line()).toMatch(/not available right now/i);
    expect(button('Buy crypto')?.disabled).toBe(false);
  });

  // A retry in a minute would fail as well, so the line must not promise one.
  it('says to try later when too many purchases were started', async () => {
    await show({ onramp: client({ createOrder: vi.fn(async () => 'limited' as const) }) });
    await tap('Buy crypto');
    expect(tab.close).toHaveBeenCalled();
    expect(line()).toBe('Too many purchases were started. Try again later.');
    expect(button('Buy crypto')?.disabled).toBe(false);
  });

  it('closes the empty tab when the screen closed before the order was made', async () => {
    let made!: (o: { orderId: string; openUrl: string; expiresAt: string }) => void;
    await show({ onramp: client({ createOrder: vi.fn(() => new Promise((r) => (made = r))) }) });
    await tap('Buy crypto');
    await act(async () => root.render(null));
    await act(async () => made({ orderId: 'order-1', openUrl: OPEN_URL, expiresAt: '2100-01-01T00:00:00Z' }));
    expect(tab.close).toHaveBeenCalled();
    expect(tab.location.replace).not.toHaveBeenCalled();
  });

  it('follows the purchase to the end', async () => {
    const onramp = client();
    await show({ onramp });
    await tap('Buy crypto');
    expect(line()).toMatch(/finish paying/i);

    status = 'PROCESSING';
    await later(5_000);
    expect(onramp.orderStatus).toHaveBeenLastCalledWith('order-1', ADDRESS);
    expect(line()).toMatch(/on its way/i);
    expect(button('Buy crypto')?.disabled).toBe(true);

    status = 'COMPLETED';
    await later(5_000);
    expect(line()).toMatch(/purchase complete/i);

    const reads = onramp.orderStatus.mock.calls.length;
    await later(60_000);
    expect(onramp.orderStatus).toHaveBeenCalledTimes(reads);
  });

  it('says declined, and a new try opens the same order', async () => {
    const onramp = client();
    await show({ onramp });
    await tap('Buy crypto');
    status = 'FAILED';
    await later(5_000);
    expect(line()).toMatch(/declined/i);

    await tap('Try again');
    expect(onramp.createOrder).toHaveBeenCalledTimes(1);
    expect(tab.location.replace).toHaveBeenCalledTimes(2);

    // The backend still answers with the first failure while the new payment is entered.
    await later(9_000);
    expect(line()).toMatch(/finish paying/i);

    status = 'COMPLETED';
    await later(5_000);
    expect(line()).toMatch(/purchase complete/i);
  });

  it('makes a new order once the last one is done', async () => {
    const onramp = client();
    await show({ onramp });
    await tap('Buy crypto');
    status = 'COMPLETED';
    await later(5_000);
    await tap('Buy again');
    expect(onramp.createOrder).toHaveBeenCalledTimes(2);
  });

  it('makes a new order once the last one expired', async () => {
    const onramp = client();
    await show({ onramp });
    await tap('Buy crypto');
    status = 'EXPIRED';
    await later(5_000);
    expect(line()).toBe('');
    await tap('Buy crypto');
    expect(onramp.createOrder).toHaveBeenCalledTimes(2);
  });

  // An identity check can hold a payment past the hour its link lives.
  it('never sells a second order while a payment is pending, even once its link expired', async () => {
    const onramp = client();
    await show({ onramp });
    await buyUntil('PENDING');
    vi.setSystemTime(Date.now() + 2 * 3_600_000);

    await tap('Buy crypto');
    expect(onramp.createOrder).toHaveBeenCalledTimes(1);

    status = 'COMPLETED';
    await later(5_000);
    expect(line()).toMatch(/purchase complete/i);
  });

  describe('when a payment is pending past its link', () => {
    const held = async () => {
      const onramp = client();
      await show({ onramp });
      await tap('Buy crypto');
      status = 'PENDING';
      await later(2 * HOUR);
      expect(line()).toBe(
        'Waiting for your payment to be confirmed. If you did not pay, you can start a new purchase.'
      );
      return onramp;
    };

    // A transfer never sent and a card check never finished stay PENDING too.
    it('starts a new purchase when the user asks for one', async () => {
      const onramp = await held();
      expect(button('Buy crypto')).toBeUndefined();
      onramp.createOrder.mockResolvedValueOnce({
        orderId: 'order-2',
        openUrl: OPEN_URL,
        expiresAt: new Date(Date.now() + HOUR).toISOString(),
      });
      await tap('Start a new purchase');
      expect(onramp.createOrder).toHaveBeenCalledTimes(2);
      expect(saved?.orderId).toBe('order-2');
      expect(line()).toMatch(/finish paying/i);
    });

    it.each<[OnrampOrderStatus, RegExp]>([
      ['PROCESSING', /on its way/i],
      ['COMPLETED', /purchase complete/i],
    ])('starts none when the payment turns out to be %s', async (next, says) => {
      const onramp = await held();
      status = next;
      await tap('Start a new purchase');
      expect(onramp.createOrder).toHaveBeenCalledTimes(1);
      expect(line()).toMatch(says);
    });

    it('starts none when the payment cannot be read', async () => {
      const onramp = await held();
      onramp.orderStatus.mockRejectedValueOnce(new Error('offline'));
      await tap('Start a new purchase');
      expect(onramp.createOrder).toHaveBeenCalledTimes(1);
    });

    // The button spoke of the order on this screen, not of one another tab made since.
    it('starts none when another tab has a payment pending', async () => {
      const onramp = await held();
      saved = { ...saved!, orderId: 'order-9' };
      await tap('Start a new purchase');
      expect(onramp.createOrder).toHaveBeenCalledTimes(1);
      expect(onramp.orderStatus).toHaveBeenLastCalledWith('order-9', ADDRESS);
    });

    it('keeps following the payment when the new purchase cannot be made', async () => {
      const onramp = await held();
      onramp.createOrder.mockRejectedValueOnce(new Error('paused'));
      await tap('Start a new purchase');
      expect(line()).toMatch(/not available right now/i);
      status = 'COMPLETED';
      await later(5_000);
      expect(line()).toMatch(/purchase complete/i);
    });
  });

  it('makes a new order when the link expired unpaid', async () => {
    const onramp = client();
    await show({ onramp });
    await buyUntil('LINK_ISSUED');
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await tap('Buy crypto');
    expect(onramp.createOrder).toHaveBeenCalledTimes(2);
  });

  it('says declined again when the new try fails too, even if nothing was read in between', async () => {
    await show({ onramp: client() });
    await buyUntil('FAILED');
    await tap('Try again');
    attempts = 2;
    await later(5_000);
    expect(line()).toMatch(/declined/i);
  });

  const hide = () => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

  // Nothing is read while hidden, so the screen does not know yet that a payment is held.
  it.each<[OnrampOrderStatus, RegExp]>([
    ['PENDING', /waiting for your payment/i],
    ['PROCESSING', /on its way/i],
    ['COMPLETED', /purchase complete/i],
  ])('reads an expired order before replacing it, and keeps it when it is %s', async (next, says) => {
    const onramp = client();
    await show({ onramp });
    await tap('Buy crypto');
    hide();
    await later(2 * HOUR);
    status = next;

    await tap('Buy crypto');
    expect(onramp.createOrder).toHaveBeenCalledTimes(1);
    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(line()).toMatch(says);
  });

  it('makes no new order when the expired one cannot be read', async () => {
    const onramp = client();
    await show({ onramp });
    await tap('Buy crypto');
    hide();
    await later(2 * HOUR);

    onramp.orderStatus.mockRejectedValueOnce(new Error('offline'));
    await tap('Buy crypto');
    expect(onramp.createOrder).toHaveBeenCalledTimes(1);
    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(line()).toMatch(/not available right now/i);

    status = 'EXPIRED';
    await tap('Buy crypto');
    expect(onramp.createOrder).toHaveBeenCalledTimes(2);
  });

  // The link's expiry is checked when the page is opened, so one opened in time can still be paid.
  it('keeps following an order that expired and was paid after all', async () => {
    const onramp = client();
    await show({ onramp });
    await buyUntil('EXPIRED');
    expect(line()).toBe('');

    status = 'COMPLETED';
    await later(35_000);
    expect(line()).toMatch(/purchase complete/i);
    expect(onramp.createOrder).toHaveBeenCalledTimes(1);
  });

  it('reads an expired order less often', async () => {
    const onramp = client();
    await show({ onramp });
    await buyUntil('EXPIRED');
    const reads = onramp.orderStatus.mock.calls.length;
    await later(60_000);
    expect(onramp.orderStatus.mock.calls.length - reads).toBeLessThanOrEqual(2);
  });

  // Done, a reload and the same link in a second tab all come down to a new screen.
  describe('on a new screen, after a purchase was started on an earlier one', () => {
    const reopen = async (props: Partial<Parameters<typeof AddFundsDialog>[0]> = {}) => {
      const onramp = client();
      await show({ onramp });
      await tap('Buy crypto');
      await act(async () => root.render(null));
      return async (next: OnrampOrderStatus) => {
        status = next;
        await show({ onramp, ...props });
        return onramp;
      };
    };

    it.each<[OnrampOrderStatus, RegExp]>([
      ['LINK_ISSUED', /finish paying/i],
      ['PENDING', /finish paying/i],
      ['PROCESSING', /on its way/i],
      ['COMPLETED', /purchase complete/i],
      ['FAILED', /declined/i],
    ])('shows how it goes at once when it is %s', async (next, says) => {
      const onramp = await (await reopen())(next);
      expect(line()).toMatch(says);
      expect(onramp.createOrder).toHaveBeenCalledTimes(1);
    });

    // Reading the order must not make this browser forget it while it can still be paid.
    it.each<OnrampOrderStatus>(['LINK_ISSUED', 'PENDING', 'PROCESSING'])(
      'makes no second order after the first screen read it as %s',
      async (read) => {
        const onramp = client();
        await show({ onramp });
        await buyUntil(read);
        expect(onramp.orderStatus).toHaveBeenCalled();
        await act(async () => root.render(null));

        await show({ onramp });
        await tap('Buy crypto');
        expect(onramp.createOrder).toHaveBeenCalledTimes(1);
      }
    );

    const retryThenReopen = async () => {
      const onramp = client();
      await show({ onramp });
      await buyUntil('FAILED');
      await tap('Try again');
      await act(async () => root.render(null));
      return onramp;
    };

    it('does not say declined while a new try is being entered', async () => {
      const onramp = await retryThenReopen();
      await show({ onramp });
      expect(line()).toMatch(/finish paying/i);
      attempts = 2;
      await later(5_000);
      expect(line()).toMatch(/declined/i);
    });

    it('follows an order opened again shortly before its link expired', async () => {
      const onramp = await retryThenReopen();
      vi.setSystemTime(Date.now() + 2 * HOUR);
      await show({ onramp });
      expect(line()).toBe('');
      expect(saved).not.toBeNull();

      status = 'PENDING';
      await tap('Buy crypto');
      expect(onramp.createOrder).toHaveBeenCalledTimes(1);
      expect(line()).toMatch(/waiting for your payment/i);
    });

    it('forgets an order opened again that nobody paid within a day', async () => {
      const onramp = await retryThenReopen();
      vi.setSystemTime(Date.now() + 26 * HOUR);
      await show({ onramp });
      expect(saved).toBeNull();
    });

    it('opens the unpaid order again and makes no second one', async () => {
      const onramp = await (await reopen())('LINK_ISSUED');
      await tap('Buy crypto');
      expect(onramp.createOrder).toHaveBeenCalledTimes(1);
      expect(tab.location.replace).toHaveBeenCalledTimes(2);
    });

    it('shows a payment in flight where nothing can be bought any more', async () => {
      const reopened = await reopen({ onramp: client({ isAvailable: vi.fn(async () => false) }) });
      await reopened('PROCESSING');
      expect(line()).toMatch(/on its way/i);
    });

    it.each<[OnrampOrderStatus, string]>([
      ['LINK_ISSUED', 'Finish paying in the other tab. This screen shows how it went.'],
      ['COMPLETED', 'Purchase complete. The crypto was sent to this wallet.'],
      ['FAILED', 'Payment declined.'],
      ['EXPIRED', ''],
    ])('tells about a saved order that is %s but offers no purchase where none can be made', async (next, says) => {
      const reopened = await reopen({ onramp: client({ isAvailable: vi.fn(async () => false) }) });
      await reopened(next);
      expect(line()).toBe(says);
      expect(names()).toEqual(['Done']);
      expect(solid(button('Done'))).toBe(true);

      status = 'EXPIRED';
      await later(5_000);
      expect(names()).toEqual(['Done']);
    });

    it('sells another coin when the unpaid order was for a different one', async () => {
      const reopened = await reopen({ token: 'ETH' });
      saved!.fits = false;
      const onramp = await reopened('LINK_ISSUED');
      expect(line()).toBe('');
      await tap('Buy crypto');
      expect(onramp.createOrder).toHaveBeenCalledTimes(2);
    });

    it('does not sell another coin while the payment is held', async () => {
      const reopened = await reopen({ token: 'ETH' });
      saved!.fits = false;
      const onramp = await reopened('PENDING');
      await tap('Buy crypto');
      expect(onramp.createOrder).toHaveBeenCalledTimes(1);
    });

    it('tells a result once', async () => {
      const reopened = await reopen();
      await reopened('COMPLETED');
      await act(async () => root.render(null));
      await reopened('COMPLETED');
      expect(line()).toBe('');
      expect(button('Buy crypto')).toBeDefined();
    });

    it('stops reading an order nobody paid within a day', async () => {
      const reopened = await reopen();
      vi.setSystemTime(Date.now() + 26 * HOUR);
      const onramp = await reopened('EXPIRED');
      expect(saved).toBeNull();
      const reads = onramp.orderStatus.mock.calls.length;
      await later(120_000);
      expect(onramp.orderStatus).toHaveBeenCalledTimes(reads);
      expect(button('Buy crypto')).toBeDefined();
    });
  });

  // Both screens were open before either tap, so only the tap can find the other's order.
  it('makes no second order when another tab started a purchase after this screen opened', async () => {
    const onramp = client();
    await show({ onramp });
    saved = {
      orderId: 'order-0',
      openUrl: OPEN_URL,
      expiresAt: new Date(Date.now() + HOUR).toISOString(),
      fits: true,
    };
    status = 'PENDING';
    await tap('Buy crypto');
    expect(onramp.createOrder).not.toHaveBeenCalled();
    expect(onramp.orderStatus).toHaveBeenCalledWith('order-0', ADDRESS);
    expect(line()).toMatch(/finish paying/i);
  });

  it('keeps the last known state when a status read fails', async () => {
    const onramp = client();
    await show({ onramp });
    await tap('Buy crypto');
    status = 'PROCESSING';
    await later(5_000);
    onramp.orderStatus.mockRejectedValueOnce(new Error('offline'));
    await later(5_000);
    expect(line()).toMatch(/on its way/i);
    status = 'COMPLETED';
    await later(5_000);
    expect(line()).toMatch(/purchase complete/i);
  });

  // The user is on the payment tab, so this one is in the background until they come back.
  it('reads nothing while hidden and reads at once when shown again', async () => {
    const onramp = client();
    await show({ onramp });
    await tap('Buy crypto');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await later(30_000);
    expect(onramp.orderStatus).not.toHaveBeenCalled();

    status = 'COMPLETED';
    visibility.mockReturnValue('visible');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    expect(line()).toMatch(/purchase complete/i);
  });

  it('never goes back to a paid order when the next one cannot be made', async () => {
    const onramp = client();
    await show({ onramp });
    await tap('Buy crypto');
    status = 'COMPLETED';
    await later(5_000);

    onramp.createOrder.mockRejectedValueOnce(new Error('paused'));
    await tap('Buy again');
    await later(10_000);
    expect(line()).toMatch(/not available right now/i);

    await tap('Buy crypto');
    expect(onramp.createOrder).toHaveBeenCalledTimes(3);
  });

  it('takes the payment link away once the payment is in', async () => {
    vi.mocked(window.open).mockReturnValue(null);
    await show({ onramp: client() });
    await tap('Buy crypto');
    expect(document.querySelector(`a[href="${OPEN_URL}"]`)).not.toBeNull();
    status = 'PROCESSING';
    await later(5_000);
    expect(document.querySelector(`a[href="${OPEN_URL}"]`)).toBeNull();
  });

  it('still reads the result when the user comes back after hours', async () => {
    await show({ onramp: client() });
    await tap('Buy crypto');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await later(4 * 60 * 60_000);
    status = 'COMPLETED';
    visibility.mockReturnValue('visible');
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    expect(line()).toMatch(/purchase complete/i);
  });

  describe.each<[string, string, () => Promise<void>]>([
    ['before a purchase', 'Buy crypto', async () => undefined],
    ['while waiting for the payment', 'Buy crypto', () => tap('Buy crypto')],
    ['while the payment is processing', 'Buy crypto', () => buyUntil('PROCESSING')],
    ['once a purchase is complete', 'Buy again', () => buyUntil('COMPLETED')],
    ['after a declined payment', 'Try again', () => buyUntil('FAILED')],
    ['after the order expired', 'Buy crypto', () => buyUntil('EXPIRED')],
  ])('%s', (_when, label, reach) => {
    it(`leads with a solid "${label}" and keeps Done secondary`, async () => {
      await show({ onramp: client() });
      await reach();
      expect(names()).toEqual([label, 'Done']);
      expect(solid(button(label))).toBe(true);
      expect(solid(button('Done'))).toBe(false);
    });
  });

  it('leads with a solid "Buy crypto" while the order is being made and when it cannot be', async () => {
    let refuse!: (err: Error) => void;
    const createOrder = vi.fn(() => new Promise<never>((_, reject) => (refuse = reject)));
    await show({ onramp: client({ createOrder }) });
    await tap('Buy crypto');
    const check = () => {
      expect(names()).toEqual(['Buy crypto', 'Done']);
      expect(solid(button('Buy crypto'))).toBe(true);
      expect(solid(button('Done'))).toBe(false);
    };
    check();
    await act(async () => refuse(new Error('paused')));
    expect(line()).toMatch(/not available right now/i);
    check();
  });

  it.each<[string, () => Partial<Parameters<typeof AddFundsDialog>[0]>]>([
    ['the host sells nothing', () => ({})],
    ['nothing can be bought in the region', () => ({ onramp: client({ isAvailable: vi.fn(async () => false) }) })],
    [
      'the check fails',
      () => ({ onramp: client({ isAvailable: vi.fn(async () => Promise.reject(new Error('down'))) }) }),
    ],
    ['the screen is on a testnet', () => ({ onramp: client(), chainId: BASE_SEPOLIA })],
  ])('keeps Done solid as the only button when %s', async (_why, props) => {
    await show(props());
    expect(names()).toEqual(['Done']);
    expect(solid(button('Done'))).toBe(true);
  });

  it('tells the host while a purchase is running, from the tap to its result', async () => {
    const onPurchaseChange = vi.fn();
    await show({ onramp: client(), onPurchaseChange });
    expect(onPurchaseChange).not.toHaveBeenCalledWith(true);

    await tap('Buy crypto');
    expect(onPurchaseChange).toHaveBeenLastCalledWith(true);

    // The result is what the owner came back to read, so it counts too.
    status = 'COMPLETED';
    await later(5_000);
    expect(onPurchaseChange).toHaveBeenLastCalledWith(true);
  });

  it('tells the host no purchase is running when none could be opened', async () => {
    const onPurchaseChange = vi.fn();
    const createOrder = vi.fn(async () => Promise.reject(new Error('paused')));
    await show({ onramp: client({ createOrder }), onPurchaseChange });
    await tap('Buy crypto');
    expect(onPurchaseChange).toHaveBeenLastCalledWith(false);
  });

  describe('with an order left from an earlier screen, tells the host', () => {
    const open = async (over: Partial<OnrampClient> = {}) => {
      saved = {
        orderId: 'order-1',
        openUrl: OPEN_URL,
        expiresAt: new Date(Date.now() + HOUR).toISOString(),
        fits: true,
      };
      const onPurchaseChange = vi.fn();
      await show({ onramp: client(over), onPurchaseChange });
      return onPurchaseChange;
    };

    // Opened only to copy the address: the session may still be open, so the link still has a use.
    it.each<OnrampOrderStatus>(['LINK_ISSUED', 'FAILED', 'EXPIRED'])(
      'nothing while it is %s and was not opened from here',
      async (next) => {
        status = next;
        const onPurchaseChange = await open();
        await later(5_000);
        expect(onPurchaseChange).not.toHaveBeenCalledWith(true);
      }
    );

    it('that a purchase is running once it is opened from here', async () => {
      const onPurchaseChange = await open();
      await tap('Buy crypto');
      await later(5_000);
      expect(onPurchaseChange).toHaveBeenLastCalledWith(true);
    });

    it.each<OnrampOrderStatus>(['PENDING', 'PROCESSING', 'COMPLETED'])(
      'that a purchase is running when it is %s',
      async (next) => {
        status = next;
        expect(await open()).toHaveBeenLastCalledWith(true);
      }
    );

    it('that a purchase is running when a tap could not read it, since it may be paid', async () => {
      const onPurchaseChange = await open({ orderStatus: vi.fn(async () => Promise.reject(new Error('offline'))) });
      await tap('Buy crypto');
      expect(line()).toMatch(/not available right now/i);
      expect(onPurchaseChange).toHaveBeenLastCalledWith(true);
    });
  });

  // Its payment page was opened in time, so it can still be paid.
  it('keeps telling the host a purchase is running once its order expired, until it is given up', async () => {
    const onPurchaseChange = vi.fn();
    await show({ onramp: client(), onPurchaseChange });
    await buyUntil('EXPIRED');
    expect(line()).toBe('');
    expect(onPurchaseChange).toHaveBeenLastCalledWith(true);

    vi.setSystemTime(Date.now() + 26 * HOUR);
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    expect(onPurchaseChange).toHaveBeenLastCalledWith(false);
  });
});
