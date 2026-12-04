// @vitest-environment jsdom
// The consent screen for wallet_derivePrivacyKeys: the user must see which site
// asks and for what before a key made from their passkey leaves keys.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { DeriveKeyDialog, type DeriveKeyDialogProps } from './index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

function base(overrides: Partial<DeriveKeyDialogProps> = {}): DeriveKeyDialogProps {
  return {
    open: true,
    onOpenChange: () => undefined,
    origin: 'https://demo.example',
    purpose: 'privacy-pools/v1',
    appName: 'Demo',
    accountAddress: '0x1111111111111111111111111111111111111111',
    mainnetRpcUrl: 'https://rpc.test/mainnet',
    onApprove: vi.fn(),
    onCancel: vi.fn(),
    isProcessing: false,
    canApprove: true,
    ...overrides,
  };
}

async function render(props: DeriveKeyDialogProps) {
  await act(async () => root.render(createElement(DeriveKeyDialog, props)));
}

function button(label: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
}

beforeEach(() => {
  // Name and avatar lookups for the account: nothing to resolve here.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200 }))
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('DeriveKeyDialog', () => {
  it('names the requesting site and the purpose before anything is approved', async () => {
    await render(base());
    const text = document.body.textContent ?? '';
    expect(text).toContain('demo.example');
    expect(text).toContain('privacy-pools/v1');
    expect(text).toContain('Only this site can get this key');
  });

  it('approves and cancels through the buttons', async () => {
    const props = base();
    await render(props);
    act(() => button('Allow')?.click());
    act(() => button('Cancel')?.click());
    expect(props.onApprove).toHaveBeenCalledTimes(1);
    expect(props.onCancel).toHaveBeenCalled();
  });

  it('keeps Allow disabled until approving is possible', async () => {
    const props = base({ canApprove: false });
    await render(props);
    expect(button('Allow')?.disabled).toBe(true);
    act(() => button('Allow')?.click());
    expect(props.onApprove).not.toHaveBeenCalled();
  });

  it('shows an error above the actions', async () => {
    await render(base({ errorMessage: 'This passkey does not support deriving keys' }));
    expect(document.body.textContent).toContain('This passkey does not support deriving keys');
  });

  it('replaces the actions with the passkey prompt while it runs', async () => {
    await render(base({ isProcessing: true }));
    expect(document.body.textContent).toContain('Confirm with your passkey');
    expect(button('Allow')).toBeUndefined();
  });
});
