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
    const onramp = { isAvailable: vi.fn(), createOrder: vi.fn(), orderStatus: vi.fn() };
    const handler = await open({ onramp });
    expect(shown?.onramp).toBe(onramp);
    expect(shown?.token).toBe('ETH');
    await act(async () => handler.dismiss());
  });
});
