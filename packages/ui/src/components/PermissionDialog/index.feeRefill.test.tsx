// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';

vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../hooks/useAddressIdentities', () => ({ useAddressIdentities: () => ({}) }));

import { PermissionDialog, type SpendPermission } from './index';

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const usdc = (amount: string): SpendPermission => ({
  amount,
  token: 'USDC',
  tokenAddress: USDC,
  duration: '1 Month',
  limit: `${amount} USDC`,
});

/** The text of the screen, with what each element says separated by a space. */
function screen(feeRefill?: SpendPermission, mode: 'grant' | 'revoke' = 'grant'): string {
  const html = renderToStaticMarkup(
    <PermissionDialog
      open
      onOpenChange={() => undefined}
      mode={mode}
      spenderAddress="0x2222222222222222222222222222222222222222"
      origin="https://dapp.example"
      spends={[usdc('500')]}
      feeRefill={feeRefill}
      calls={[{ target: USDC, selector: '0xa9059cbb', functionSignature: 'transfer(address,uint256)' }]}
      expiryDate="11/19/2026"
      networkName="Base Sepolia"
      chainId={84532}
      onConfirm={() => undefined}
      onCancel={() => undefined}
      isProcessing={false}
      gasFee="0.0001"
      sponsored
      mainnetRpcUrl="https://mainnet.example"
    />
  );
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('the grant screen and the monthly network fees', () => {
  it('shows them under the spend limit, with what bounds them', () => {
    const text = screen(usdc('1'));

    expect(text).toContain('500 /month');
    expect(text).toContain(
      'Future network fees 1 USDC /month Separate limit, only to this app, until the same end date.'
    );
    expect(text.indexOf('500 /month')).toBeLessThan(text.indexOf('Future network fees'));
  });

  it('says that revoking the permission leaves them active', () => {
    expect(screen(usdc('1'))).toContain('Stays active if you revoke the permission above.');
  });

  it('keeps the screen as it was without them', () => {
    const text = screen();

    expect(text).not.toMatch(/network fees/i);
    expect(text).not.toContain('Stays active');
  });

  it('never shows them on a revoke', () => {
    expect(screen(usdc('1'), 'revoke')).toBe(screen(undefined, 'revoke'));
  });

  it('names the token by its address when its symbol is too long to fit beside the limit', () => {
    const text = screen({ ...usdc('1'), token: 'A'.repeat(17) });

    expect(text).toMatch(/Future network fees 1 0x036C\S+ \/month/);
    expect(screen({ ...usdc('1'), token: 'A'.repeat(16) })).toContain(`1 ${'A'.repeat(16)} /month`);
  });

  it('names the token by its address and the limit in base units when its decimals are unknown', () => {
    const text = screen({ ...usdc('1000000'), token: '', decimalsUnknown: true });

    expect(text).toMatch(/Future network fees decimals unknown 1000000 base units 0x036C\S+ \/month/);
  });
});
