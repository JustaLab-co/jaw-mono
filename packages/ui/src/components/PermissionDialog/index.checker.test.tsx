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

  // The checker's address and its copy button are in the info popover (Sections.rule.test.tsx).
  it('warns, in amber, on a rule for another function, and keeps the checker one tap away', () => {
    const html = render({ ...landlord, selector: '0x095ea7b3', functionSignature: 'approve(address,uint256)' });

    expect(html).toContain('Blocks every call to this function');
    expect(html).toContain('text-warning');
    expect(html).toContain('aria-label="About this check"');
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

/**
 * The permission manager charges the ETH a call sends to the permission's native spend limit and
 * refuses ETH a permission has no limit for. So a rule with no ETH line on a payable function is a
 * concern only as far as that limit goes.
 */
describe('the grant screen and the ETH a rule leaves open', () => {
  // multicall(uint256 deadline, bytes[] data), payable on the Uniswap routers: deadline at most
  // 2,000,000,000 and nothing on the ETH sent. Checker from the deployed CallRules' `predict` on
  // Base Sepolia (`cast call … "predict(bytes)(address)"`).
  const MULTICALL = {
    target: '0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4',
    selector: '0x5ae401dc',
    functionSignature: 'multicall(uint256,bytes[])',
    rule: '0x5ae401dc0200010000000000000000000000000000000000000000000000000000000077359400',
    checker: '0x1956C22276456113c2DEDC1302C68cF5EC5976a4',
  };
  const spend = (tokenAddress: string, limit: string) => ({
    amount: '0',
    token: 'x',
    tokenAddress,
    duration: '1 day',
    limit,
  });
  const renderWith = (spends: ReturnType<typeof spend>[]) =>
    renderToStaticMarkup(
      <PermissionDialog
        open
        onOpenChange={() => undefined}
        mode="grant"
        spenderAddress="0x2222222222222222222222222222222222222222"
        origin="https://dapp.example"
        calls={[MULTICALL]}
        spends={spends}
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

  it('raises no ETH warning when the permission has no ETH spend limit, since no ETH can be sent', () => {
    const html = renderWith([spend('0x036CbD53842c5426634e7929541eC2318f3dCF7e', '1 USDC')]);
    // The rule itself is stated, so the missing warning is the screen's choice, not a missing rule.
    expect(html).toContain('at most 2,000,000,000 per call');
    expect(html).not.toContain('can be sent with each call');
    expect(html).not.toContain('up to the spend limit');
  });

  it('bounds the warning by the ETH spend limit when there is one', () => {
    const html = renderWith([spend('0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE', '0.01 ETH')]);
    expect(html).toContain('up to the spend limit (0.01 ETH per day)');
    expect(html).not.toContain('Any amount of ETH');
  });

  // The manager charges only its NATIVE_TOKEN to ETH; a spend on the zero address is an ERC-20 to it.
  it('does not read a spend on the zero address as an ETH spend limit', () => {
    const html = renderWith([spend('0x0000000000000000000000000000000000000000', '1 ETH')]);
    expect(html).toContain('at most 2,000,000,000 per call');
    expect(html).not.toContain('up to the spend limit');
  });
});

/** A grant screen for these calls, spends and token data, as markup. */
const renderGrant = (
  calls: Array<Record<string, string>>,
  spends: Array<{ tokenAddress: string; limit: string }> = [],
  tokenMeta?: Record<string, { symbol: string; decimals: number }>
) =>
  renderToStaticMarkup(
    <PermissionDialog
      open
      onOpenChange={() => undefined}
      mode="grant"
      spenderAddress="0x2222222222222222222222222222222222222222"
      origin="https://dapp.example"
      calls={calls as never}
      spends={spends.map((spend) => ({ amount: '1', token: 'USDC', duration: '1 day', ...spend }))}
      tokenMeta={tokenMeta}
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

const USDC_ADDRESS = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const ANY_FUNCTION = '0x32323232';
const ANY_CONTRACT = '0x3232323232323232323232323232323232323232';

// CallRules passes only the rule's own function, so an entry for any function with a rule allows
// just that function: the screen shows it as that function, without the any-function warnings.
describe('the grant screen and an entry for any function that a rule narrows', () => {
  it('shows the rule\'s function and a note, not "Any function"', () => {
    const html = renderGrant([{ target: USDC_ADDRESS, selector: ANY_FUNCTION, ...LANDLORD }]);

    expect(html).toContain('transfer(address,uint256)');
    expect(html).toContain('its rule passes only this one');
    expect(html).not.toContain('Any function');
  });

  // A checker that is no rule, so the calls section opens as it does for the rule above.
  it('keeps "Any function" for an entry whose checker is not a rule', () => {
    const html = renderGrant([{ target: USDC_ADDRESS, selector: ANY_FUNCTION, checker: CHECKER }]);

    expect(html).toContain('Any function');
    expect(html).not.toContain('its rule passes only this one');
  });
});

// The permission manager charges a transfer to the token's spend limit and refuses a token with
// none, so on an entry for any contract the spend limits say which tokens can move.
describe('the grant screen and an amount bound on an entry for any contract', () => {
  const call = {
    target: ANY_CONTRACT,
    selector: '0xa9059cbb',
    functionSignature: 'transfer(address,uint256)',
    ...LANDLORD,
  };

  it('reads the bound in the one token with a spend limit, without the warning', () => {
    const html = renderGrant([call], [{ tokenAddress: USDC_ADDRESS, limit: '1 USDC' }], {
      [USDC_ADDRESS]: { symbol: 'USDC', decimals: 6 },
    });

    expect(html).toContain('Amount at most 0.25 USDC per call');
    expect(html).toContain('Only USDC can move');
    expect(html).not.toContain('whatever its decimals');
  });

  it('notes that no token can move when the only spend limit is on ETH', () => {
    const html = renderGrant(
      [call],
      [{ tokenAddress: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE', limit: '0.01 ETH' }]
    );

    expect(html).toContain('no token spend limits');
    expect(html).not.toContain('whatever its decimals');
  });
});
