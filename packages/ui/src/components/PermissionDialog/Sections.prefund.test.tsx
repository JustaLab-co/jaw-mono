import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import { SpenderPrefundNotice } from './Sections';
import { describeSpenderPrefund } from '../../hooks/useSpenderPrefund';

const TOKEN = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
const SPENDER = '0x2222222222222222222222222222222222222222' as const;

/**
 * A grant that asks for a prefund moves tokens to an address the requester chose, the moment it
 * lands, and revoking the permission does not bring them back. None of that was on the screen.
 */
describe('the grant screen states the transfer to the spender', () => {
  const markup = (props: Parameters<typeof SpenderPrefundNotice>[0]) =>
    renderToStaticMarkup(<SpenderPrefundNotice {...props} />);

  it('names the amount and the token, not the spender the screen already shows', () => {
    const html = markup({ prefund: { kind: 'transfer', amount: '0.0188', symbol: 'USDC' } });

    expect(html).toContain('Sent now');
    expect(html).toContain('0.0188 USDC');
    expect(html).not.toContain('→');
  });

  it('says that revoking alone does not return it', () => {
    const html = markup({ prefund: { kind: 'transfer', amount: '0.08125', symbol: 'USDC' } });

    expect(html).toContain('Revoking the permission alone doesn&#x27;t return it');
  });

  // The prefund can be larger than the limit the screen just showed, so it says it is not part of it.
  it('says it is sent apart from the spend limit', () => {
    const html = markup({ prefund: { kind: 'transfer', amount: '0.08125', symbol: 'USDC' } });

    expect(html).toContain('0.08125 USDC');
    expect(html).toContain('separate transfer, on top of the spend limit');
  });

  it('says what is not used comes back at disconnect', () => {
    const html = markup({ prefund: { kind: 'transfer', amount: '0.08125', symbol: 'USDC' } });

    expect(html).toContain('returned to your account when the session disconnects');
  });

  it('names the decline a person can act on, by granting more', () => {
    const html = markup({
      prefund: { kind: 'below-one-operation', operationCost: '6', symbol: 'USDC' },
    });

    expect(html).toContain('won&#x27;t be funded');
    expect(html).toContain('below one transaction&#x27;s fee (6 USDC)');
    expect(html).not.toContain('Sent now');
  });

  it('holds the section open while the transfer is being sized', () => {
    expect(markup({ prefund: null, isLoading: true })).toContain('Sent now');
  });

  it('renders nothing when there is no prefund', () => {
    expect(markup({ prefund: null })).toBe('');
  });
});

describe('describeSpenderPrefund', () => {
  it('scales the transfer by the token decimals', () => {
    expect(
      describeSpenderPrefund(
        { kind: 'transfer', token: TOKEN, spender: SPENDER, amount: 18_800n },
        {
          decimals: 6,
          symbol: 'USDC',
        }
      )
    ).toEqual({ kind: 'transfer', amount: '0.0188', symbol: 'USDC' });
  });

  // Scaled by a guessed 18, a 6-decimal amount would read a trillion times smaller.
  it('says base units when the decimals could not be read', () => {
    expect(
      describeSpenderPrefund(
        { kind: 'transfer', token: TOKEN, spender: SPENDER, amount: 18_800n },
        {
          decimals: null,
          symbol: '',
        }
      )
    ).toEqual({ kind: 'transfer', amount: '18800', symbol: 'base units' });
    expect(describeSpenderPrefund({ kind: 'transfer', token: TOKEN, spender: SPENDER, amount: 18_800n })).toEqual({
      kind: 'transfer',
      amount: '18800',
      symbol: 'base units',
    });
  });

  it('does not put the symbol on base units when only the symbol could be read', () => {
    expect(
      describeSpenderPrefund(
        { kind: 'transfer', token: TOKEN, spender: SPENDER, amount: 18_800n },
        { decimals: null, symbol: 'USDC' }
      )
    ).toEqual({ kind: 'transfer', amount: '18800', symbol: 'base units' });
  });

  it('names a token JAW knows on the chain without reading it', () => {
    const quote = { kind: 'transfer', token: TOKEN, spender: SPENDER, amount: 81_250n } as const;
    const usdc = { kind: 'transfer', amount: '0.08125', symbol: 'USDC' };

    expect(describeSpenderPrefund(quote, undefined, 8453)).toEqual(usdc);
    expect(describeSpenderPrefund(quote, { decimals: null, symbol: '' }, 8453)).toEqual(usdc);
    // The same address on another chain is some other contract.
    expect(describeSpenderPrefund(quote, undefined, 84532)).toMatchObject({ amount: '81250', symbol: 'base units' });
  });

  it('carries the cost of one operation for the decline', () => {
    expect(
      describeSpenderPrefund(
        { kind: 'below-one-operation', token: TOKEN, allowance: 1_000_000n, operationCost: 6_000_000n },
        { decimals: 6, symbol: 'USDC' }
      )
    ).toEqual({ kind: 'below-one-operation', operationCost: '6', symbol: 'USDC' });
  });

  it('is nothing without a quote', () => {
    expect(describeSpenderPrefund(null)).toBeNull();
  });
});
