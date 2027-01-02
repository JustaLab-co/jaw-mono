// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';

vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../hooks/useAddressIdentities', () => ({ useAddressIdentities: () => ({}) }));

import { PermissionDialog, type CallPermission, type SpendPermission } from './index';

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const usdc = (amount: string): SpendPermission => ({
  amount,
  token: 'USDC',
  tokenAddress: USDC,
  duration: '1 Month',
  limit: `${amount} USDC`,
});

const TRANSFER: CallPermission = {
  target: USDC,
  selector: '0xa9059cbb',
  functionSignature: 'transfer(address,uint256)',
};
// The swap token shows only on a grant that lets the spender swap.
const SWAP: CallPermission = {
  target: '0x3333333333333333333333333333333333333333',
  selector: '0x5ae401dc',
  functionSignature: 'multicall(uint256,bytes[])',
};

/** The text of the screen, with what each element says separated by a space. */
function screen(
  feeRefill?: SpendPermission,
  mode: 'grant' | 'revoke' = 'grant',
  calls: CallPermission[] = [TRANSFER]
): string {
  const html = renderToStaticMarkup(
    <PermissionDialog
      open
      onOpenChange={() => undefined}
      mode={mode}
      spenderAddress="0x2222222222222222222222222222222222222222"
      origin="https://dapp.example"
      spends={[usdc('500')]}
      feeRefill={feeRefill}
      swapDestination={USDC}
      calls={calls}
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
      'Future network fees 1 USDC /month Separate limit, only to the spender above, until the same end date.'
    );
    expect(text.indexOf('500 /month')).toBeLessThan(text.indexOf('Future network fees'));
  });

  it('says that revoking the permission leaves them active', () => {
    expect(screen(usdc('1'))).toContain('Stays active if you revoke the permission above.');
  });

  it('counts them as one more spend limit', () => {
    expect(screen(usdc('1'))).toContain('Spend limit 2 ');
    expect(screen()).toContain('Spend limit 1 ');
  });

  it('says that the two limits add up and are revoked one by one', () => {
    const text = screen(usdc('1'));

    expect(text).toContain('Limits are enforced onchain and add up. Revoke each permission anytime.');
    expect(text).not.toContain('one tap');
  });

  it('says it next to the swap token that is not enforced', () => {
    const text = screen(usdc('1'), 'grant', [SWAP]);

    expect(text).toContain(
      'Spend limits and allowed calls are enforced onchain, the swap token is not. Limits add up. Revoke each permission anytime.'
    );
    expect(text).not.toContain('one tap');
  });

  it('keeps the screen as it was without them', () => {
    const text = screen();

    expect(text).toContain('Limits are enforced onchain. Revoke anytime, one tap.');
    expect(screen(undefined, 'grant', [SWAP])).toContain(
      'Spend limits and allowed calls are enforced onchain, the swap token is not. Revoke anytime, one tap.'
    );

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
