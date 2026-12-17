// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';

vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../hooks/useAddressIdentities', () => ({ useAddressIdentities: () => ({}) }));

import { PermissionDialog } from './index';

const render = ({ sponsored = false, spender = '', loading = false } = {}) => {
  const html = renderToStaticMarkup(
    <PermissionDialog
      open
      onOpenChange={() => undefined}
      mode="revoke"
      permissionId={`0x${'ab'.repeat(32)}`}
      spenderAddress={spender}
      isLoadingTokenInfo={loading}
      accountAddress="0x1111111111111111111111111111111111111111"
      origin="https://dapp.example"
      calls={[]}
      networkName="Base Sepolia"
      chainId={84532}
      onConfirm={() => undefined}
      onCancel={() => undefined}
      isProcessing={false}
      gasFee=""
      sponsored={sponsored}
      revocationProblem={spender || loading ? null : 'details-mismatch'}
      mainnetRpcUrl="https://mainnet.example"
    />
  );
  return new DOMParser().parseFromString(html, 'text/html');
};

describe('revoking a permission whose details do not match its id', () => {
  it.each([
    ['the account pays its own fee', false],
    ['the fee is sponsored', true],
  ])('Given %s, When the screen shows, Then it says why and Revoke is off', (_, sponsored) => {
    const doc = render({ sponsored });

    expect(doc.body.textContent).toContain('Permission details don’t match');
    const revoke = [...doc.querySelectorAll('button')].find((b) => b.textContent === 'Revoke');
    expect(revoke?.disabled).toBe(true);
  });

  it('Given no permission to show, When the screen shows, Then it names no spender and no access lost', () => {
    const text = render().body.textContent;

    expect(text).not.toContain('Spender');
    expect(text).not.toContain('This spender loses all access above');
  });

  it('Given a permission, When the screen shows, Then it names the spender and the access lost', () => {
    const text = render({ spender: '0x2222222222222222222222222222222222222222' }).body.textContent;

    expect(text).toContain('Spender0x2222');
    expect(text).toContain('This spender loses all access above');
  });

  it('Given a permission still loading, When the screen shows, Then the spender reads as loading', () => {
    expect(render({ loading: true }).body.textContent).toContain('SpenderLoading');
  });
});
