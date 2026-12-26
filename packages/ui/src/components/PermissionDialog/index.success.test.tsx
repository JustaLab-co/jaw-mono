import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';

vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
// The shell's close X and dismissal are what this suite checks, so the mock reports them.
vi.mock('../ShellDialog', () => ({
  ShellDialog: ({
    children,
    onClose,
    dismissable,
  }: {
    children: ReactNode;
    onClose?: () => void;
    dismissable?: boolean;
  }) => (
    <div data-close={onClose ? 'yes' : 'no'} data-dismissable={String(dismissable)}>
      {children}
    </div>
  ),
}));
vi.mock('../../hooks/useAddressIdentities', () => ({ useAddressIdentities: () => ({}) }));

import { PermissionDialog } from './index';

const render = (mode: 'grant' | 'revoke', extra: { isSuccess?: boolean; isProcessing?: boolean } = {}) =>
  renderToStaticMarkup(
    <PermissionDialog
      open
      onOpenChange={() => undefined}
      mode={mode}
      permissionId={mode === 'revoke' ? `0x${'ab'.repeat(32)}` : undefined}
      spenderAddress="0x2222222222222222222222222222222222222222"
      accountAddress="0x1111111111111111111111111111111111111111"
      origin="https://dapp.example"
      calls={[
        {
          target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
          selector: '0xa9059cbb',
          functionSignature: 'transfer(address,uint256)',
        },
      ]}
      expiryDate="11/19/2026"
      networkName="Base Sepolia"
      chainId={84532}
      onConfirm={() => undefined}
      onCancel={() => undefined}
      isProcessing={false}
      gasFee="0.0001"
      sponsored
      mainnetRpcUrl="https://mainnet.example"
      {...extra}
    />
  );

describe('PermissionDialog success', () => {
  it('says the permission was granted once a grant is delivered', () => {
    const html = render('grant', { isSuccess: true });
    expect(html).toContain('Permission granted');
    expect(html).toContain('jaw-check-pop');
  });

  it('says the permission was revoked once a revoke is delivered', () => {
    const html = render('revoke', { isSuccess: true });
    expect(html).toContain('Permission revoked');
    expect(html).toContain('jaw-check-pop');
  });

  it.each(['grant', 'revoke'] as const)('replaces the %s review, with no close X and no dismissal', (mode) => {
    const html = render(mode, { isSuccess: true });
    expect(html).not.toContain('Requesting Permission');
    expect(html).not.toContain('Revoke Permission');
    expect(html).toContain('data-close="no"');
    expect(html).toContain('data-dismissable="false"');
  });

  it('shows success over processing when both are set', () => {
    const html = render('grant', { isSuccess: true, isProcessing: true });
    expect(html).toContain('Permission granted');
    expect(html).not.toContain('Granting permission');
  });

  it('shows the review with its close X before success', () => {
    const html = render('grant');
    expect(html).toContain('Requesting Permission');
    expect(html).not.toContain('jaw-check-pop');
    expect(html).toContain('data-close="yes"');
  });
});
