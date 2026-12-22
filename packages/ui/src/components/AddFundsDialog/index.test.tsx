// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AddFundsDialog } from './index';

const ADDRESS = '0x742149f6aB17d7d2FD3A29ae2782b26EDa9c6F82';
const BASE = 8453;

let qr: { value: string; label?: string };
vi.mock('./QrCode', () => ({
  QrCode: (props: { value: string; label?: string }) => {
    qr = props;
    return null;
  },
}));
vi.mock('../../hooks/useChainIcons', () => ({ useChainIcons: () => ({}) }));
vi.mock('../../hooks/useReverseIdentity', () => ({
  useReverseIdentity: (_address: string, chainId: number) =>
    chainId === 1
      ? { name: 'leo.eth@ethereum', plainName: 'leo.eth', avatar: null }
      : { name: 'base-only.eth@base', plainName: 'base-only.eth', avatar: null },
}));

let root: Root;
const show = (props: Partial<ComponentProps<typeof AddFundsDialog>>) =>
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
const networks = () => document.querySelector('[aria-label*=" on "][role="img"]')?.getAttribute('aria-label') ?? '';
/** The badge on the app's logo that names one chain. */
const badge = () => document.querySelector('[title]')?.getAttribute('title') ?? null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
  );
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('AddFundsDialog', () => {
  it('keeps the QR, the badge and the name on the chain that was named', async () => {
    await show({ chains: [BASE] });
    expect(qr.value).toBe(`ethereum:${ADDRESS}@8453`);
    expect(qr.label).toContain('Base');
    expect(badge()).toBe('Base');
    expect(document.body.textContent).toContain('base-only.eth@base');
    expect(networks()).toBe('Accepted on Base');
  });

  it('shows no chain as chosen when none was named, and still lists the networks', async () => {
    await show({ anyChain: true });
    expect(qr.value).toBe(`ethereum:${ADDRESS}`);
    expect(qr.label).not.toContain('Base');
    expect(badge()).toBeNull();
    expect(document.body.textContent).toContain('leo.eth');
    expect(document.body.textContent).not.toContain('leo.eth@');
    // A name read on one network may belong to someone else, or nobody, on the others.
    expect(document.body.textContent).not.toContain('base-only.eth');
    expect(networks()).toMatch(/^Works on Ethereum, .*Base/);
  });

  it('lists the networks in the order the app gave when it named several', async () => {
    await show({ anyChain: true, chains: [10, BASE, 1] });
    expect(networks()).toBe('Accepted on OP Mainnet, Base, Ethereum');
    expect(qr.value).toBe(`ethereum:${ADDRESS}`);
  });

  it('names no chain when a list starts with a testnet but takes a mainnet too', async () => {
    await show({ anyChain: true, chainId: 84532, chains: [84532, BASE] });
    expect(qr.value).toBe(`ethereum:${ADDRESS}`);
    expect(badge()).toBeNull();
  });

  it('names the first chain when every one in the list is a testnet', async () => {
    await show({ anyChain: true, chainId: 84532, chains: [84532, 11155111] });
    expect(qr.value).toBe(`ethereum:${ADDRESS}@84532`);
  });

  // Without it a testnet app would show mainnets alone, and invite real funds.
  it('keeps naming a testnet the wallet is on, even when none was named', async () => {
    await show({ anyChain: true, chainId: 84532 });
    expect(qr.value).toBe(`ethereum:${ADDRESS}@84532`);
    expect(badge()).toBe('Base Sepolia');
  });
});
