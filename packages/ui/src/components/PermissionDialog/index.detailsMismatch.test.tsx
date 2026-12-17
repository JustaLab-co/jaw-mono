// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';

vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../hooks/useAddressIdentities', () => ({ useAddressIdentities: () => ({}) }));

import { PermissionDialog } from './index';

const render = (sponsored: boolean) => {
  const html = renderToStaticMarkup(
    <PermissionDialog
      open
      onOpenChange={() => undefined}
      mode="revoke"
      permissionId={`0x${'ab'.repeat(32)}`}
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
      revocationProblem="details-mismatch"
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
    const doc = render(sponsored);

    expect(doc.body.textContent).toContain('Permission details don’t match');
    const revoke = [...doc.querySelectorAll('button')].find((b) => b.textContent === 'Revoke');
    expect(revoke?.disabled).toBe(true);
  });
});
