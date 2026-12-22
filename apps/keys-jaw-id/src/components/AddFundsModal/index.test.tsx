// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddFundsDialog } from '@jaw.id/ui';

let shown: ComponentProps<typeof AddFundsDialog> | null = null;
vi.mock('@jaw.id/ui', () => ({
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
