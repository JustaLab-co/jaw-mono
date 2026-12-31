// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddFundsDialog } from '@jaw.id/ui';

let shown: ComponentProps<typeof AddFundsDialog> | null = null;
vi.mock('@jaw.id/ui', () => ({
  jawRpcUrl: () => 'https://rpc.test',
  AddFundsDialog: (props: ComponentProps<typeof AddFundsDialog>) => {
    shown = props;
    return null;
  },
}));
vi.mock('../../hooks', () => ({
  useAuth: () => ({ walletAddress: '0x742149f6aB17d7d2FD3A29ae2782b26EDa9c6F82', isLoading: false }),
}));

const { AddFundsModal } = await import('./index');

let root: Root;
const open = (props: ComponentProps<typeof AddFundsModal>) =>
  act(async () => root.render(<AddFundsModal apiKey="k" {...props} />));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  shown = null;
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

const ONRAMP = { provider: 'moonpay' };

describe('AddFundsModal buying', () => {
  it('offers it to the account page, starting on the token it names', async () => {
    await open({
      origin: 'https://my.jaw.id',
      onrampPreference: ONRAMP,
      params: [{ chainId: '0x2105', token: 'ETH' }],
    });
    expect(shown?.onramp).toBeDefined();
    expect(shown?.token).toBe('ETH');
  });

  it('offers nothing without the flag', async () => {
    await open({ origin: 'https://my.jaw.id', params: [{}] });
    expect(shown).not.toBeNull();
    expect(shown?.onramp).toBeUndefined();
  });

  it('offers nothing to another app that sets the flag', async () => {
    await open({ origin: 'https://dapp.example', onrampPreference: ONRAMP, params: [{}] });
    expect(shown).not.toBeNull();
    expect(shown?.onramp).toBeUndefined();
  });
});

describe('AddFundsModal chain', () => {
  const BASE = '0x2105';
  const CONNECTED = { id: 10, rpcUrl: 'https://rpc.test' };

  it.each([
    ['nothing', undefined, 10],
    ['an empty request', [{}], 10],
    ['several chains', [{ chains: [BASE, '0x1'] }], 8453],
    // Falls back to a default, which must not be shown as the app's choice.
    ['only a chain the wallet does not have', [{ chainId: '0x539' }], 1],
  ])('shows no chain as chosen when the app names %s', async (_what, params, chainId) => {
    await open({ params, chain: CONNECTED });
    expect(shown?.anyChain).toBe(true);
    // Still sent, for the coin a purchase starts on.
    expect(shown?.chainId).toBe(chainId);
    expect(shown?.token).toBeUndefined();
  });

  it.each([
    ['a chain', [{ chainId: BASE }], 8453],
    ['a chain among several', [{ chainId: BASE, chains: ['0x1', BASE] }], 8453],
    ['a list of one', [{ chains: [BASE] }], 8453],
    ['a token on a chain', [{ chainId: BASE, token: 'USDC' }], 8453],
    ['a token alone', [{ token: 'USDC' }], 10],
  ])('stays on the chain when the app names %s', async (_what, params, chainId) => {
    await open({ params, chain: CONNECTED });
    expect(shown?.anyChain).toBeFalsy();
    expect(shown?.chainId).toBe(chainId);
  });
});
