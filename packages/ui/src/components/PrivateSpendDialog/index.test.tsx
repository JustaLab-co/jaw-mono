// @vitest-environment jsdom
// The approval screen for wallet_privateTransfer and wallet_privateWithdraw: the
// user sees what the app asked for, then the relayer's fee, and only confirming
// that sends anything.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { PrivateSpendDialog, type PrivateSpendDialogProps } from './index';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

const RECIPIENT = '0x2222222222222222222222222222222222222222';

function base(overrides: Partial<PrivateSpendDialogProps> = {}): PrivateSpendDialogProps {
  return {
    open: true,
    onOpenChange: () => undefined,
    kind: 'transfer',
    origin: 'https://demo.example',
    appName: 'Demo',
    accountAddress: '0x1111111111111111111111111111111111111111',
    mainnetRpcUrl: 'https://rpc.test/mainnet',
    networkName: 'BNB Chain',
    amount: '0.012345678901234567',
    symbol: 'BNB',
    recipient: RECIPIENT,
    stage: 'review',
    onContinue: vi.fn(),
    onConfirm: vi.fn(),
    onCancel: vi.fn(),
    canContinue: true,
    ...overrides,
  };
}

async function render(props: PrivateSpendDialogProps) {
  await act(async () => root.render(createElement(PrivateSpendDialog, props)));
}

function button(label: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
}

const text = () => document.body.textContent ?? '';

beforeEach(() => {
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

describe('PrivateSpendDialog', () => {
  it('shows the exact amount, the full recipient and the site, and holds the fee until the passkey', async () => {
    const props = base();
    await render(props);
    expect(text()).toContain('demo.example');
    expect(text()).toContain('0.012345678901234567 BNB');
    expect(text()).toContain(RECIPIENT);
    expect(text()).toContain('Shown after your passkey');
    expect(text()).toContain('stay private');
    act(() => button('Continue')?.click());
    expect(props.onContinue).toHaveBeenCalled();
    expect(props.onConfirm).not.toHaveBeenCalled();
  });

  it('shows the most the relayer may take and the total, and confirming sends', async () => {
    const props = base({ stage: 'confirm', maxFee: '0.0011', maxTotal: '0.013445678901234567' });
    await render(props);
    expect(text()).toContain('Up to 0.0011 BNB');
    expect(text()).toContain('Up to 0.013445678901234567 BNB');
    act(() => button('Send')?.click());
    expect(props.onConfirm).toHaveBeenCalled();
    expect(props.onContinue).not.toHaveBeenCalled();
  });

  it('says a withdrawal is public, and names its button', async () => {
    await render(base({ kind: 'withdraw', stage: 'confirm', maxFee: '1', maxTotal: '2' }));
    expect(text()).toContain('The amount and the address are public');
    expect(button('Withdraw')).toBeDefined();
  });

  it('shows a note about the recipient', async () => {
    await render(base({ recipientNote: 'Not registered yet' }));
    expect(text()).toContain('Not registered yet');
  });

  it('shows progress while preparing and sending, with no buttons', async () => {
    await render(base({ stage: 'preparing', progress: 'Finding your funds' }));
    expect(text()).toContain('Opening private account...');
    expect(text()).toContain('Finding your funds');
    expect(button('Continue')).toBeUndefined();
    await render(base({ stage: 'sending', progress: 'Making the proof' }));
    expect(text()).toContain('Sending...');
    await render(base({ kind: 'withdraw', stage: 'sending' }));
    expect(text()).toContain('Withdrawing...');
  });

  it('shows the request is being read before anything else', async () => {
    await render(base({ stage: 'loading', amount: undefined, recipient: undefined }));
    expect(text()).toContain('Reading the request...');
  });

  it('shows an error, cannot continue when told so, and cancels', async () => {
    const props = base({ errorMessage: 'Not enough left for the relayer fee', canContinue: false });
    await render(props);
    expect(text()).toContain('Not enough left for the relayer fee');
    expect(button('Continue')?.disabled).toBe(true);
    act(() => button('Cancel')?.click());
    expect(props.onCancel).toHaveBeenCalled();
  });

  it('shows the success screen once done', async () => {
    await render(base({ isSuccess: true }));
    expect(button('Continue')).toBeUndefined();
  });

  it('shows dashes for an amount or recipient not read yet', async () => {
    await render(base({ amount: undefined, recipient: undefined }));
    expect(text()).toContain('-');
  });
});
