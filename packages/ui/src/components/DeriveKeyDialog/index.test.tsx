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
    // The grant is lasting and covers spending: the screen must not suggest otherwise.
    expect(text).toContain('spend funds for you');
    expect(text).toContain('you cannot take it back');
    expect(text).not.toContain('no funds move');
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

  it('says the key was sent once it is delivered, never that something was signed', async () => {
    await render(base({ isSuccess: true }));
    const text = document.body.textContent ?? '';
    expect(text).toContain('Key sent');
    expect(text).not.toContain('Signed');
    expect(button('Allow')).toBeUndefined();
  });

  it('cancels from the close button before the key is sent, and not after', async () => {
    const props = base();
    await render(props);
    act(() => (document.body.querySelector('button[aria-label="Cancel"]') as HTMLButtonElement).click());
    expect(props.onCancel).toHaveBeenCalledTimes(1);

    const delivered = base({ isSuccess: true });
    await render(delivered);
    expect(document.body.querySelector('button[aria-label="Cancel"]')).toBeNull();
    expect(delivered.onCancel).not.toHaveBeenCalled();
  });

  it('cannot be closed while the passkey prompt is open', async () => {
    await render(base({ isProcessing: true }));
    expect(document.body.querySelector('button[aria-label="Cancel"]')).toBeNull();
  });

  it('replaces the actions with the passkey prompt while it runs', async () => {
    await render(base({ isProcessing: true }));
    expect(document.body.textContent).toContain('Confirm with your passkey');
    expect(button('Allow')).toBeUndefined();
  });
});
