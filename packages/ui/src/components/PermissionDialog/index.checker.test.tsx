import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';

import type { AddressIdentity } from '../../hooks/useAddressIdentities';
import { identityKey, type ReverseInput } from '../../utils/reverseResolve';

const CHECKER = '0x398b9d939E7E616E03eA99601c835C920621B2ca';

vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
// Every address resolves at once. The checker carries an ENS name its deployer chose, and a
// clear-signing name that only a clear-signing lookup with an api key gets back, and that lookup
// is still marked as loading.
const CLEAR_SIGNING_NAME = 'USDC Recipient Guard';
vi.mock('../../hooks/useAddressIdentities', () => ({
  useAddressIdentities: (inputs: readonly ReverseInput[], options: { apiKey?: string; include?: readonly string[] }) =>
    Object.fromEntries(
      inputs.map((input) => {
        const isChecker = input.address.toLowerCase() === CHECKER.toLowerCase();
        const asksClearSigning = !!options.apiKey && !!options.include?.includes('clearSigning');
        const identity = {
          address: input.address,
          ensName: isChecker ? 'recipient-must-be-you.eth' : null,
          clearSigningName: isChecker && asksClearSigning ? CLEAR_SIGNING_NAME : null,
          loading: { ens: false, token: false, clearSigning: isChecker },
        } as unknown as AddressIdentity;
        return [identityKey(input.address, input.chainId), identity];
      })
    ),
}));

import { PermissionDialog } from './index';

// packages/core/vectors/call-rules.json, valid entry 1: the landlord rule and the checker CallRules makes from it.
const LANDLORD = {
  rule: '0xa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d020101000000000000000000000000000000000000000000000000000000000003d090',
  checker: '0xa3c43d39f1C251Bc5fDA9C7676c43404924C8Ebe',
};

const render = (
  checker: { checker: string; rule?: string; selector?: string; functionSignature?: string } = { checker: CHECKER }
) =>
  renderToStaticMarkup(
    <PermissionDialog
      open
      onOpenChange={() => undefined}
      mode="grant"
      spenderAddress="0x2222222222222222222222222222222222222222"
      origin="https://dapp.example"
      calls={[
        {
          target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
          selector: '0xa9059cbb',
          functionSignature: 'transfer(address,uint256)',
          ...checker,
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
      apiKey="test-api-key"
    />
  );

describe('the grant screen and a call checker', () => {
  // A deployer picks a checker's ENS name, so it is the checker describing itself; only the
  // clear-signing registry may name it.
  it('does not name the checker by the ENS name its deployer chose', () => {
    const html = render();

    expect(html).toContain('Checked by');
    expect(html).not.toContain('recipient-must-be-you.eth');
  });

  it('names the checker by its clear-signing name', () => {
    expect(render()).toContain(CLEAR_SIGNING_NAME);
  });

  // The address is what gets signed and it is always shown; a name lookup that hangs must not
  // hold Confirm.
  it('does not wait on the checker name to enable Confirm', () => {
    const confirm = render().match(/<button[^>]*>[^<]*Grant[^<]*<\/button>/)?.[0] ?? '';

    expect(confirm).not.toBe('');
    expect(confirm).not.toContain('disabled=""');
  });
});

describe('the grant screen and a call rule the grant makes', () => {
  const landlord = { checker: LANDLORD.checker, rule: LANDLORD.rule };

  it('states the rule in place of the checker address', () => {
    const html = render(landlord);

    expect(html).toContain('To must be ');
    expect(html).toContain('Amount at most 250,000 base units per call');
    expect(html).not.toContain('Checked by');
  });

  it('warns, in amber, on a rule for another function, and keeps the checker copyable', () => {
    const html = render({ ...landlord, selector: '0x095ea7b3', functionSignature: 'approve(address,uint256)' });

    expect(html).toContain('Blocks every call to this function');
    expect(html).toContain('text-warning');
    expect(html).toContain('Copy checker address');
  });

  it('reads a rule that does not make the named checker as a custom check', () => {
    expect(render({ checker: CHECKER, rule: LANDLORD.rule })).toContain('Custom check');
  });

  // The rule in words, a warning, a custom check: none of them holds Confirm.
  it.each([
    ['a rule', landlord],
    ['a rule that blocks', { ...landlord, selector: '0x095ea7b3', functionSignature: 'approve(address,uint256)' }],
    ['a custom check', { checker: CHECKER, rule: LANDLORD.rule }],
  ])('does not hold Confirm on %s', (_, checker) => {
    const confirm = render(checker).match(/<button[^>]*>[^<]*Grant[^<]*<\/button>/)?.[0] ?? '';

    expect(confirm).not.toBe('');
    expect(confirm).not.toContain('disabled=""');
  });
});
