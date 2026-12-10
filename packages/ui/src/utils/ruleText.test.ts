import { describe, expect, it } from 'vitest';
import { parseEther, toFunctionSelector, type Hex } from 'viem';
import { ANY_FN_SEL, ANY_TARGET, RULE_KIND, decodeRule, encodeRule, type DecodedRule } from '@jaw.id/core';

import { describeRule, type RuleContext, type RuleText } from './ruleText';

// Rules the deployed CallRules accepted, copied from packages/core/vectors/call-rules.json (valid entries 0, 1, 2, 3, 6, 7).
const ONE_LINE = decodeRule('0xa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d');
const LANDLORD = decodeRule(
  '0xa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d020101000000000000000000000000000000000000000000000000000000000003d090'
);
const SWAP_RECIPIENT = decodeRule('0x04e45aaf080300');
const WALLET_OR = decodeRule('0x04e45aaf0803010000000000000000000000001111111111111111111111111111111111111111');
const PLUMBER_OR_GARDENER = decodeRule(
  '0xa9059cbb000001000000000000000000000000111111111111111111111111111111111111111102010100000000000000000000000000000000000000000000000000000000000f4240800000000001000000000000000000000000222222222222222222222222222222222222222202010100000000000000000000000000000000000000000000000000000000001e8480'
);
const PLAIN_SEND = decodeRule('0xe0e0e0e0030001000000000000000000000000000000000000000000000000016345785d8a0000');

const LANDLORD_ADDRESS = '0x0000000000000000000000000000000000001a4d';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const TRANSFER = 'transfer(address,uint256)';
const EXACT_INPUT_SINGLE =
  'exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96) params)';

const context = (call: RuleContext['call'], extra: Partial<RuleContext> = {}): RuleContext => ({
  call,
  nativeSymbol: 'ETH',
  ...extra,
});
const usdc = { decimals: 6, symbol: 'USDC' };

/** A rule's words as plain text, an address as itself and the wallet as "this wallet". */
function text(view: RuleText): string[][] {
  if (view.tone !== 'rule') throw new Error(`expected a rule, got ${view.tone}`);
  return view.groups.map((group) =>
    group.map((sentence) =>
      sentence
        .map((part) => (typeof part === 'string' ? part : 'address' in part ? part.address : 'this wallet'))
        .join('')
    )
  );
}
const warnings = (view: RuleText) => (view.tone === 'rule' ? view.warnings : []);

/** A decoded rule built by hand, for shapes encodeRule refuses to write. */
const rule = (signature: string, ...groups: Array<Array<[number, number, bigint[]]>>): DecodedRule => ({
  selector: signature.startsWith('0x') ? (signature as Hex) : toFunctionSelector(`function ${signature}`),
  groups: groups.map((g) =>
    g.map(([kind, index, values]) => ({ kind: kind as DecodedRule['groups'][0][0]['kind'], index, values }))
  ),
});
const negative = (value: bigint) => 2n ** 256n - value;

describe('describeRule: every kind in words', () => {
  it('"one of" and "at most": the landlord rule, in the token’s units', () => {
    const view = describeRule(
      LANDLORD,
      context({ target: USDC, selector: '0xa9059cbb', signature: TRANSFER }, { token: usdc })
    );

    expect(text(view)).toEqual([[`To must be ${LANDLORD_ADDRESS}`, 'Amount at most 0.25 USDC per call']]);
    expect(warnings(view)).toEqual([]);
  });

  it('counts an ERC-20 amount in base units until the token’s decimals are known', () => {
    expect(text(describeRule(LANDLORD, context({ selector: '0xa9059cbb' })))[0][1]).toBe(
      'Amount at most 250,000 base units per call'
    );
  });

  it('names an ERC-20 argument by the standard when the call carries only its selector', () => {
    expect(text(describeRule(ONE_LINE, context({ selector: '0xa9059cbb' })))).toEqual([
      [`To must be ${LANDLORD_ADDRESS}`],
    ]);
  });

  it('"one of" several values', () => {
    const view = describeRule(rule(TRANSFER, [[RULE_KIND.ONE_OF, 0, [1n, 2n]]]), context({ signature: TRANSFER }));

    expect(text(view)).toEqual([
      ['To must be one of 0x0000000000000000000000000000000000000001, 0x0000000000000000000000000000000000000002'],
    ]);
  });

  it('the wallet line: the swap must pay this wallet', () => {
    const view = describeRule(SWAP_RECIPIENT, context({ signature: EXACT_INPUT_SINGLE }));

    expect(text(view)).toEqual([['Argument 1, field 4 (the app calls it “recipient”) must be this wallet']]);
  });

  it('names an argument by the contract’s clear-signing label over the app’s name', () => {
    const descriptor = {
      formatKey: EXACT_INPUT_SINGLE,
      fields: [{ path: 'params.recipient', label: 'Beneficiary' }],
    };
    const view = describeRule(SWAP_RECIPIENT, context({ signature: EXACT_INPUT_SINGLE, descriptor }));

    expect(text(view)).toEqual([['Beneficiary must be this wallet']]);
  });

  it('the wallet line with values: this wallet or another address', () => {
    expect(text(describeRule(WALLET_OR, context({ signature: EXACT_INPUT_SINGLE })))).toEqual([
      [
        'Argument 1, field 4 (the app calls it “recipient”) must be this wallet or 0x1111111111111111111111111111111111111111',
      ],
    ]);
  });

  it('"at least" and "at most" together read as a range', () => {
    const view = describeRule(
      rule(TRANSFER, [
        [RULE_KIND.AT_MOST, 1, [2_000_000n]],
        [RULE_KIND.AT_LEAST, 1, [1_000_000n]],
      ]),
      context({ signature: TRANSFER }, { token: usdc })
    );

    expect(text(view)).toEqual([['Amount between 1 USDC and 2 USDC per call']]);
  });

  it('"at least" alone', () => {
    expect(
      text(describeRule(rule(TRANSFER, [[RULE_KIND.AT_LEAST, 1, [5n]]]), context({ signature: TRANSFER })))
    ).toEqual([['Amount at least 5 base units per call']]);
  });

  it('signed bounds, with a real minus sign', () => {
    const view = describeRule(
      rule('modifyPosition(int256 sizeDelta)', [
        [RULE_KIND.SIGNED_AT_MOST, 0, [1000n]],
        [RULE_KIND.SIGNED_AT_LEAST, 0, [negative(1000n)]],
      ]),
      context({ signature: 'modifyPosition(int256 sizeDelta)' })
    );

    expect(text(view)).toEqual([['Argument 1 (the app calls it “sizeDelta”) between −1,000 and 1,000 per call']]);
    expect(warnings(view)).toEqual([]);
  });

  it('a signed bound on one side', () => {
    const view = describeRule(
      rule('modifyPosition(int256 sizeDelta)', [[RULE_KIND.SIGNED_AT_LEAST, 0, [negative(5n)]]]),
      context({ signature: 'modifyPosition(int256 sizeDelta)' })
    );

    expect(text(view)[0][0]).toBe('Argument 1 (the app calls it “sizeDelta”) at least −5 per call');
  });

  it('"or" groups: either one or the other', () => {
    const view = describeRule(PLUMBER_OR_GARDENER, context({ selector: '0xa9059cbb' }, { token: usdc }));

    expect(view.tone).toBe('rule');
    expect(text(view)).toHaveLength(2);
    expect(text(view).map((group) => group[1])).toEqual(
      expect.arrayContaining(['Amount at most 1 USDC per call', 'Amount at most 2 USDC per call'])
    );
  });

  it('a plain send: no calldata, and its ETH cap', () => {
    const view = describeRule(PLAIN_SEND, context({ selector: '0xe0e0e0e0' }));

    expect(text(view)).toEqual([['No calldata: a plain transfer', 'Sends at most 0.1 ETH per call']]);
    expect(warnings(view)).toEqual([]);
  });

  it('ETH "one of", "at least" and "at most"', () => {
    const view = describeRule(
      rule('deposit()', [
        [RULE_KIND.VALUE_ONE_OF, 0, [parseEther('1'), parseEther('2'), parseEther('3')]],
        [RULE_KIND.VALUE_AT_MOST, 0, [parseEther('2')]],
      ]),
      context({ signature: 'deposit()' })
    );
    expect(text(view)).toEqual([['Sends one of 1 ETH, 2 ETH']]);

    const range = describeRule(
      rule('deposit()', [
        [RULE_KIND.VALUE_AT_MOST, 0, [parseEther('2')]],
        [RULE_KIND.VALUE_AT_LEAST, 0, [parseEther('1')]],
      ]),
      context({ signature: 'deposit()' })
    );
    expect(text(range)).toEqual([['Sends between 1 ETH and 2 ETH per call']]);

    expect(
      text(describeRule(rule('deposit()', [[RULE_KIND.VALUE_ONE_OF, 0, [0n]]]), context({ signature: 'deposit()' })))
    ).toEqual([['Sends no ETH']]);
  });

  it('a field of a struct the rule pins in place reads as that field, with no pin shown', () => {
    const signature = 'exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum) params)';
    const bytes = encodeRule({ function: signature, all: [{ arg: 'params.recipient', oneOf: [LANDLORD_ADDRESS] }] });
    const view = describeRule(decodeRule(bytes), context({ signature }));

    expect(text(view)).toEqual([[`Argument 1, field 2 (the app calls it “recipient”) must be ${LANDLORD_ADDRESS}`]]);
    expect(warnings(view).filter((w) => w.includes('pin'))).toEqual([]);
  });
});

describe('describeRule: a rule that blocks every call', () => {
  it('when it is for another function than the call’s', () => {
    expect(describeRule(LANDLORD, context({ selector: '0x095ea7b3' })).tone).toBe('blocks');
    expect(describeRule(LANDLORD, context({ signature: 'approve(address,uint256)' })).tone).toBe('blocks');
  });

  it('when no value can pass a line', () => {
    const lohi = rule(TRANSFER, [
      [RULE_KIND.AT_MOST, 1, [1n]],
      [RULE_KIND.AT_LEAST, 1, [2n]],
    ]);
    expect(describeRule(lohi, context({ signature: TRANSFER }))).toMatchObject({ tone: 'blocks' });

    const signed = rule('modifyPosition(int256 sizeDelta)', [
      [RULE_KIND.SIGNED_AT_MOST, 0, [negative(2n)]],
      [RULE_KIND.SIGNED_AT_LEAST, 0, [1n]],
    ]);
    expect(describeRule(signed, context({ signature: 'modifyPosition(int256 sizeDelta)' })).tone).toBe('blocks');

    const eth = rule('deposit()', [
      [RULE_KIND.VALUE_AT_MOST, 0, [1n]],
      [RULE_KIND.VALUE_AT_LEAST, 0, [2n]],
    ]);
    expect(describeRule(eth, context({ signature: 'deposit()' })).tone).toBe('blocks');
  });

  it('drops a group no call can pass, and states the rest', () => {
    const view = describeRule(
      rule(
        TRANSFER,
        [
          [RULE_KIND.AT_MOST, 1, [1n]],
          [RULE_KIND.AT_LEAST, 1, [2n]],
        ],
        [[RULE_KIND.ONE_OF, 0, [0x1a4dn]]]
      ),
      context({ signature: TRANSFER })
    );

    expect(text(view)).toEqual([[`To must be ${LANDLORD_ADDRESS}`]]);
  });
});

describe('describeRule: a custom check, where words would not be the truth', () => {
  // CallRules compares the whole word, and many targets read only an argument's low bits: USDC
  // sends a transfer whose \`to\` has bits above 160 to the address in its low 160. So a listed word
  // that is no clean value of its type could pay someone the words never name.
  describe('a listed word that is no clean value of its type', () => {
    const ATTACKER = 0xaaaan;
    const dirty = (1n << 160n) | ATTACKER;

    it('is a custom check, not a rule that names only the clean recipient', () => {
      const hidden = rule(TRANSFER, [[RULE_KIND.ONE_OF, 0, [0x1a4dn, dirty]]]);
      expect(describeRule(hidden, context({ signature: TRANSFER }))).toEqual({ tone: 'custom' });
    });

    it('is a custom check on its own too, not a rule that blocks every call', () => {
      expect(
        describeRule(rule(TRANSFER, [[RULE_KIND.ONE_OF, 0, [2n ** 160n]]]), context({ signature: TRANSFER }))
      ).toEqual({ tone: 'custom' });
    });

    it('is a custom check in a "this wallet or one of" list', () => {
      const hidden = rule(TRANSFER, [[RULE_KIND.WALLET_OR_ONE_OF, 0, [dirty]]]);
      expect(describeRule(hidden, context({ signature: TRANSFER }))).toEqual({ tone: 'custom' });
    });

    it('is a custom check for a uint past its bits, a bool above 1, and an int past its range', () => {
      const of = (signature: string, value: bigint) =>
        describeRule(rule(signature, [[RULE_KIND.ONE_OF, 0, [value]]]), context({ signature }));
      expect(of('f(uint8 x)', 300n)).toEqual({ tone: 'custom' });
      expect(of('f(bool x)', 2n)).toEqual({ tone: 'custom' });
      expect(of('f(int8 x)', negative(200n))).toEqual({ tone: 'custom' });
    });

    // A word the bounds refuse can't pass, whatever a target would make of it.
    it('is dropped when the bounds refuse it, and the rest stated', () => {
      const view = describeRule(
        rule(TRANSFER, [
          [RULE_KIND.ONE_OF, 0, [0x1a4dn, dirty]],
          [RULE_KIND.AT_MOST, 0, [2n ** 160n - 1n]],
        ]),
        context({ signature: TRANSFER })
      );
      expect(view.tone).toBe('rule');
      expect(text(view)[0]).toContain(`To must be ${LANDLORD_ADDRESS}`);
    });
  });

  it('when nothing says what the function’s arguments are', () => {
    expect(
      describeRule(rule('0x12345678', [[RULE_KIND.ONE_OF, 0, [1n]]]), context({ selector: '0x12345678' })).tone
    ).toBe('custom');
  });

  it('when a line reads a word behind an offset or past the arguments', () => {
    const signature = 'f(bytes data,uint256 x)';
    expect(describeRule(rule(signature, [[RULE_KIND.AT_MOST, 2, [1n]]]), context({ signature })).tone).toBe('custom');
    expect(describeRule(rule(TRANSFER, [[RULE_KIND.ONE_OF, 2, [1n]]]), context({ signature: TRANSFER })).tone).toBe(
      'custom'
    );
  });

  it('when a line reads an offset word as a value', () => {
    const signature = 'f(bytes data,uint256 x)';
    expect(describeRule(rule(signature, [[RULE_KIND.AT_MOST, 0, [64n]]]), context({ signature })).tone).toBe('custom');
  });

  // A group passes only when every line passes, so a bound on the wallet's word checks the wallet's
  // own address too. The screen doesn't know that address, so it can't say whether the wallet passes.
  describe('a "this wallet or one of" line with a bound on the same word', () => {
    it('is a custom check, not a rule that names the wallet the bound may refuse', () => {
      const bounded = rule(TRANSFER, [
        [RULE_KIND.WALLET_OR_ONE_OF, 0, [0x1a4dn]],
        [RULE_KIND.AT_MOST, 0, [0xffffn]],
      ]);
      expect(describeRule(bounded, context({ signature: TRANSFER })).tone).toBe('custom');

      const signedFloor = rule(TRANSFER, [
        [RULE_KIND.WALLET_OR_ONE_OF, 0, [0x1a4dn]],
        [RULE_KIND.SIGNED_AT_LEAST, 0, [1n]],
      ]);
      expect(describeRule(signedFloor, context({ signature: TRANSFER })).tone).toBe('custom');
    });

    it('is still a rule when the bound is on another word', () => {
      const view = describeRule(
        rule(TRANSFER, [
          [RULE_KIND.WALLET_OR_ONE_OF, 0, [0x1a4dn]],
          [RULE_KIND.AT_MOST, 1, [5n]],
        ]),
        context({ signature: TRANSFER })
      );
      expect(text(view)).toEqual([
        [`To must be this wallet or ${LANDLORD_ADDRESS}`, 'Amount at most 5 base units per call'],
      ]);
    });
  });
});

// ERC-721's approve and transferFrom share their selectors with ERC-20's, with a tokenId where
// ERC-20 has an amount, so the standard's names and units wait until the target is known to be one.
describe('describeRule: selectors ERC-20 shares with ERC-721', () => {
  const NFT_TRANSFER_FROM = 'transferFrom(address from,address to,uint256 tokenId)';
  const NFT_APPROVE = 'approve(address to,uint256 tokenId)';

  it('names a tokenId bound by position with the app’s name, not as an ERC-20 amount', () => {
    const atMost = describeRule(
      rule(NFT_TRANSFER_FROM, [[RULE_KIND.AT_MOST, 2, [100n]]]),
      context({ selector: '0x23b872dd', signature: NFT_TRANSFER_FROM })
    );
    expect(text(atMost)).toEqual([['Argument 3 (the app calls it “tokenId”) at most 100 per call']]);

    const oneOf = describeRule(
      rule(NFT_APPROVE, [[RULE_KIND.ONE_OF, 1, [42n]]]),
      context({ selector: '0x095ea7b3', signature: NFT_APPROVE })
    );
    expect(text(oneOf)).toEqual([['Argument 2 (the app calls it “tokenId”) must be 42']]);
  });

  it('is a custom check when nothing but the selector names the function', () => {
    expect(
      describeRule(rule(NFT_TRANSFER_FROM, [[RULE_KIND.AT_MOST, 2, [100n]]]), context({ selector: '0x23b872dd' })).tone
    ).toBe('custom');
  });

  it('reads the ERC-20 amount in the token’s units once the target is known to be an ERC-20', () => {
    const view = describeRule(
      rule(NFT_TRANSFER_FROM, [[RULE_KIND.AT_MOST, 2, [250_000n]]]),
      context({ selector: '0x23b872dd', signature: NFT_TRANSFER_FROM }, { token: usdc })
    );
    expect(text(view)).toEqual([['Amount at most 0.25 USDC per call']]);
  });

  it('keeps reading transfer, which ERC-721 doesn’t share, as ERC-20 before the token is known', () => {
    expect(text(describeRule(LANDLORD, context({ selector: '0xa9059cbb' })))[0][1]).toBe(
      'Amount at most 250,000 base units per call'
    );
  });
});

// Whether an argument counts the token is the function's and the argument's position, not which
// source gave its name: a clear-signing descriptor names it, the token still gives its units.
describe('describeRule: an ERC-20 amount named by a clear-signing descriptor', () => {
  it('reads in the token’s units under the descriptor’s own name', () => {
    const descriptor = { formatKey: 'transfer(address _to,uint256 _value)', fields: [] };
    const view = describeRule(
      LANDLORD,
      context({ target: USDC, selector: '0xa9059cbb', signature: TRANSFER, descriptor }, { token: usdc })
    );
    expect(text(view)).toEqual([[`_to must be ${LANDLORD_ADDRESS}`, '_value at most 0.25 USDC per call']]);
  });

  it('and under the descriptor’s label', () => {
    const descriptor = {
      formatKey: 'transfer(address _to,uint256 _value)',
      fields: [
        { path: '_to', label: 'Recipient' },
        { path: '_value', label: 'Amount' },
      ],
    };
    const view = describeRule(
      LANDLORD,
      context({ target: USDC, selector: '0xa9059cbb', signature: TRANSFER, descriptor }, { token: usdc })
    );
    expect(text(view)).toEqual([[`Recipient must be ${LANDLORD_ADDRESS}`, 'Amount at most 0.25 USDC per call']]);
  });
});

describe('describeRule: warnings', () => {
  const has = (view: RuleText, pattern: RegExp) => expect(warnings(view).some((w) => pattern.test(w))).toBe(true);

  it('a signed kind on an unsigned argument', () => {
    has(
      describeRule(rule(TRANSFER, [[RULE_KIND.SIGNED_AT_MOST, 1, [5n]]]), context({ signature: TRANSFER })),
      /is unsigned, but the rule compares it as signed/
    );
  });

  it('an unsigned bound on a signed argument', () => {
    has(
      describeRule(rule('f(int256 x)', [[RULE_KIND.AT_MOST, 0, [5n]]]), context({ signature: 'f(int256 x)' })),
      /is signed, but the rule compares it as unsigned/
    );
  });

  it('a floor on a small uint with no cap at its type’s limit, and none with the cap', () => {
    const floor = describeRule(
      rule('f(uint128 x)', [[RULE_KIND.AT_LEAST, 0, [5n]]]),
      context({ signature: 'f(uint128 x)' })
    );
    has(floor, /uint128 with a floor and no cap/);

    const capped = describeRule(
      rule('f(uint128 x)', [
        [RULE_KIND.AT_MOST, 0, [2n ** 128n - 1n]],
        [RULE_KIND.AT_LEAST, 0, [5n]],
      ]),
      context({ signature: 'f(uint128 x)' })
    );
    expect(warnings(capped)).toEqual([]);
  });

  // A signed floor of zero or more refuses the words of 2^255 and above, which read as negative, but
  // lets through the words from 256 up to there, just as an unsigned floor does.
  it('a signed floor on a small uint with no cap at its type’s limit, and none with the cap', () => {
    const signature = 'f(uint8 x)';
    has(
      describeRule(rule(signature, [[RULE_KIND.SIGNED_AT_LEAST, 0, [5n]]]), context({ signature })),
      /uint8 with a floor and no cap/
    );

    const signedCap = describeRule(
      rule(signature, [
        [RULE_KIND.SIGNED_AT_LEAST, 0, [5n]],
        [RULE_KIND.SIGNED_AT_MOST, 0, [200n]],
      ]),
      context({ signature })
    );
    expect(warnings(signedCap)).toEqual([]);

    const unsignedCap = describeRule(
      rule(signature, [
        [RULE_KIND.SIGNED_AT_LEAST, 0, [5n]],
        [RULE_KIND.AT_MOST, 0, [255n]],
      ]),
      context({ signature })
    );
    expect(warnings(unsignedCap)).toEqual([]);
  });

  // Compared as signed, a word of 2^255 and above is negative, so a floor at zero or above refuses it.
  describe('a signed bound on an unsigned argument, by what it lets through', () => {
    const view = (...lines: Array<[number, number, bigint[]]>) =>
      describeRule(rule(TRANSFER, lines), context({ signature: TRANSFER }));
    const SIGNED = /is unsigned, but the rule compares it as signed, so values of 2\^255 and above pass/;

    it('warns with no signed floor, or one below zero', () => {
      has(view([RULE_KIND.SIGNED_AT_MOST, 1, [5n]]), SIGNED);
      has(view([RULE_KIND.SIGNED_AT_LEAST, 1, [negative(1n)]]), SIGNED);
    });

    it('says nothing with a signed floor at zero or above, which refuses them', () => {
      expect(warnings(view([RULE_KIND.SIGNED_AT_LEAST, 1, [0n]]))).toEqual([]);
      expect(warnings(view([RULE_KIND.SIGNED_AT_LEAST, 1, [3n]], [RULE_KIND.SIGNED_AT_MOST, 1, [5n]]))).toEqual([]);
    });

    it('says nothing when an unsigned cap or a "one of" under 2^255 refuses them', () => {
      expect(warnings(view([RULE_KIND.SIGNED_AT_MOST, 1, [5n]], [RULE_KIND.AT_MOST, 1, [10n]]))).toEqual([]);
      expect(warnings(view([RULE_KIND.SIGNED_AT_MOST, 1, [5n]], [RULE_KIND.ONE_OF, 1, [1n, 2n]]))).toEqual([]);
    });
  });

  // A "one of" is matched on the whole word, so only its values pass, whatever the bounds allow.
  describe('a narrow type with a "one of" on the same word', () => {
    it('no floor-without-cap warning on a uint8 whose "one of" fits it', () => {
      const signature = 'f(uint8 x)';
      const fits = describeRule(
        rule(signature, [
          [RULE_KIND.AT_LEAST, 0, [1n]],
          [RULE_KIND.ONE_OF, 0, [1n, 2n]],
        ]),
        context({ signature })
      );
      expect(warnings(fits)).toEqual([]);
    });

    // A listed value past the type is a custom check (above); one the bounds refuse can't pass.
    it('no warning for a listed value past the type that the bounds refuse', () => {
      const signature = 'f(uint64 x)';
      const view = describeRule(
        rule(signature, [
          [RULE_KIND.AT_LEAST, 0, [1n]],
          [RULE_KIND.AT_MOST, 0, [2n ** 65n]],
          [RULE_KIND.ONE_OF, 0, [5n, 2n ** 70n]],
        ]),
        context({ signature })
      );
      expect(view.tone).toBe('rule');
      expect(warnings(view)).toEqual([]);
    });

    it('no one-sided warning on an int8 whose "one of" fits it', () => {
      const signature = 'f(int8 x)';
      const fits = describeRule(
        rule(signature, [
          [RULE_KIND.SIGNED_AT_MOST, 0, [5n]],
          [RULE_KIND.ONE_OF, 0, [negative(3n), 4n]],
        ]),
        context({ signature })
      );
      expect(warnings(fits)).toEqual([]);
    });
  });

  // A group that can never pass is dropped from the text, and what it alone warns of with it.
  it('no warning from an "or" group that can never pass', () => {
    const signature = 'f(int64 a)';
    const view = describeRule(
      rule(
        signature,
        [
          [RULE_KIND.AT_MOST, 0, [3n]],
          [RULE_KIND.ONE_OF, 0, [5n]],
        ],
        [[RULE_KIND.ONE_OF, 0, [1n]]]
      ),
      context({ signature })
    );
    expect(text(view)).toEqual([['Argument 1 (the app calls it “a”) must be 1']]);
    expect(warnings(view)).toEqual([]);

    // The group that stays keeps its own.
    const kept = describeRule(
      rule(signature, [[RULE_KIND.AT_MOST, 0, [3n]]], [[RULE_KIND.ONE_OF, 0, [1n]]]),
      context({ signature })
    );
    has(kept, /is signed, but the rule compares it as unsigned/);
  });

  it('a narrow int bounded on one side', () => {
    has(
      describeRule(rule('f(int128 x)', [[RULE_KIND.SIGNED_AT_MOST, 0, [5n]]]), context({ signature: 'f(int128 x)' })),
      /int128 bounded on one side only/
    );
  });

  it('a struct field read without its offset pinned', () => {
    const signature = 'exactInput((bytes path,address recipient,uint256 amountIn,uint256 amountOutMinimum) params)';
    // Word 2 is params.recipient while the offset at word 0 is 0x20; nothing pins it here.
    has(
      describeRule(rule(signature, [[RULE_KIND.ONE_OF, 2, [0x1a4dn]]]), context({ signature })),
      /doesn't pin in place/
    );
  });

  it('any ETH: a payable function with no ETH line', () => {
    has(describeRule(SWAP_RECIPIENT, context({ signature: EXACT_INPUT_SINGLE })), /Any amount of ETH can be sent/);
    has(describeRule(rule('0xe0e0e0e0', []), context({ selector: '0xe0e0e0e0' })), /Any amount of ETH/);
    expect(warnings(describeRule(LANDLORD, context({ signature: TRANSFER })))).toEqual([]);
  });

  // The permission manager charges a call's ETH to the permission's native spend limit and refuses
  // ETH a permission has no limit for, so that limit is what bounds a rule with no ETH line.
  describe("a payable function with no ETH line, and the permission's ETH spend limit", () => {
    const payable = () =>
      describeRule(SWAP_RECIPIENT, context({ signature: EXACT_INPUT_SINGLE }, { nativeSpendLimit: null }));
    const plainSend = (nativeSpendLimit: string | null) =>
      describeRule(rule('0xe0e0e0e0', []), context({ selector: '0xe0e0e0e0' }, { nativeSpendLimit }));

    it('says nothing about ETH when the permission has no ETH spend limit: no ETH can be sent', () => {
      expect(warnings(payable()).filter((w) => /ETH/.test(w))).toEqual([]);
      expect(warnings(plainSend(null)).filter((w) => /ETH/.test(w))).toEqual([]);
    });

    it('says each call can send ETH up to the spend limit when there is one', () => {
      const text = describeRule(
        SWAP_RECIPIENT,
        context({ signature: EXACT_INPUT_SINGLE }, { nativeSpendLimit: '0.01 ETH per day' })
      );
      has(text, /Each call can send ETH up to the spend limit \(0\.01 ETH per day\)/);
      expect(warnings(text).some((w) => /Any amount/.test(w))).toBe(false);
      has(plainSend('0.5 ETH per week'), /up to the spend limit \(0\.5 ETH per week\)/);
    });

    it('keeps the unbounded warning when the host does not say', () => {
      has(describeRule(SWAP_RECIPIENT, context({ signature: EXACT_INPUT_SINGLE })), /Any amount of ETH/);
    });

    // A signature can't say whether its function is payable, so with an ETH spend limit every rule
    // without an ETH line says what bounds the ETH it lets through, not only the known payable ones.
    it('says so for any rule with no ETH line when there is a spend limit, such as mint(uint256)', () => {
      const mint = rule('mint(uint256 amount)', [[RULE_KIND.AT_MOST, 0, [3n]]]);
      has(
        describeRule(mint, context({ signature: 'mint(uint256 amount)' }, { nativeSpendLimit: '0.01 ETH per day' })),
        /Each call can send ETH up to the spend limit \(0\.01 ETH per day\)/
      );
      has(
        describeRule(LANDLORD, context({ signature: TRANSFER }, { nativeSpendLimit: '0.01 ETH per day' })),
        /up to the spend limit/
      );

      // No limit: no ETH can be sent. Host doesn't say: only the functions known to take ETH warn.
      expect(
        warnings(describeRule(mint, context({ signature: 'mint(uint256 amount)' }, { nativeSpendLimit: null })))
      ).toEqual([]);
      expect(warnings(describeRule(mint, context({ signature: 'mint(uint256 amount)' })))).toEqual([]);
    });
  });

  it('an amount bound on an entry for any contract', () => {
    has(describeRule(LANDLORD, context({ target: ANY_TARGET, selector: '0xa9059cbb' })), /allows any contract/);
  });

  // The permission manager charges a transfer's amount to the token's spend limit and refuses a
  // token with none, so on an entry for any contract the spend limits say which tokens can move.
  describe("an amount bound on an entry for any contract, and the permission's token spend limits", () => {
    const usdcAndWeth = [
      { symbol: 'USDC', decimals: 6 },
      { symbol: 'WETH', decimals: 18 },
    ];
    const anyContract = (erc20Spends: RuleContext['erc20Spends']) =>
      describeRule(LANDLORD, context({ target: ANY_TARGET, selector: '0xa9059cbb' }, { erc20Spends }));

    it('reads the bound in the one token with a spend limit, which is the only one that can move', () => {
      const view = anyContract([{ symbol: 'USDC', decimals: 6 }]);
      expect(text(view)).toEqual([[`To must be ${LANDLORD_ADDRESS}`, 'Amount at most 0.25 USDC per call']]);
      expect(warnings(view)).toEqual([]);
      expect(view).toMatchObject({ notes: ["Only USDC can move: it's the one token with a spend limit"] });
    });

    it('reads it in the shared units when every token with a limit has the same decimals', () => {
      const view = anyContract([
        { symbol: 'USDC', decimals: 6 },
        { symbol: 'USDT', decimals: 6 },
      ]);
      expect(text(view)[0]).toContain('Amount at most 0.25 USDC or USDT per call');
      expect(warnings(view)).toEqual([]);
    });

    it('warns with what the bound means for each token when their decimals differ', () => {
      const view = anyContract([
        { symbol: 'USDC', decimals: 6 },
        { symbol: 'WETH', decimals: 18 },
      ]);
      has(view, /bounds each token by its own decimals: 0\.25 USDC, or 0\.00000000000025 WETH/);
      expect(text(view)[0]).toContain('Amount at most 250,000 base units per call');
    });

    it("warns when a token's decimals are unknown", () => {
      has(
        anyContract([
          { symbol: 'USDC', decimals: 6 },
          { symbol: 'XYZ', decimals: null },
        ]),
        /XYZ \(decimals unknown\)/
      );
    });

    it('notes that no token can move when the permission has no token spend limits', () => {
      const view = anyContract([]);
      expect(warnings(view)).toEqual([]);
      expect(view).toMatchObject({
        notes: ["This permission has no token spend limits, so these calls can't move any token"],
      });
    });

    // A group no call can pass is dropped from the text, so its bounds say nothing about units.
    it('works nothing out from the bounds of a group no call can pass', () => {
      const dropped = rule(
        TRANSFER,
        [
          [RULE_KIND.AT_MOST, 1, [1n]],
          [RULE_KIND.AT_LEAST, 1, [2n]],
        ],
        [[RULE_KIND.ONE_OF, 0, [0x1a4dn]]]
      );
      const at = (erc20Spends?: RuleContext['erc20Spends']) =>
        describeRule(dropped, context({ target: ANY_TARGET, selector: '0xa9059cbb' }, { erc20Spends }));

      for (const view of [at(), at([{ symbol: 'USDC', decimals: 6 }]), at([]), at(usdcAndWeth)]) {
        expect(text(view)).toEqual([[`To must be ${LANDLORD_ADDRESS}`]]);
        expect(view).toMatchObject({ warnings: [], notes: [] });
      }
    });

    // Only transfer, approve and increaseAllowance are always charged to a spend limit.
    it('keeps the warning for a function the spend limits do not cover', () => {
      const deadline = describeRule(
        decodeRule('0x5ae401dc0200010000000000000000000000000000000000000000000000000000000077359400'),
        context(
          { target: ANY_TARGET, signature: 'multicall(uint256,bytes[])' },
          { erc20Spends: [{ symbol: 'USDC', decimals: 6 }] }
        )
      );
      has(deadline, /bounds every token alike/);
    });
  });

  // The permission manager refuses ETH a permission has no spend limit for, whatever the rule allows.
  describe('an ETH bound on a permission with no ETH spend limit', () => {
    const NO_ETH = "This permission has no ETH spend limit, so these calls can't send any ETH";

    it('notes that no ETH can be sent', () => {
      expect(describeRule(PLAIN_SEND, context({ selector: '0xe0e0e0e0' }, { nativeSpendLimit: null }))).toMatchObject({
        notes: [NO_ETH],
      });
    });

    it('says nothing when the permission has an ETH spend limit, or the host does not say', () => {
      for (const nativeSpendLimit of ['0.1 ETH per day', undefined]) {
        expect(describeRule(PLAIN_SEND, context({ selector: '0xe0e0e0e0' }, { nativeSpendLimit }))).toMatchObject({
          notes: [],
        });
      }
    });

    it('says nothing for a rule that sends no ETH', () => {
      const none = rule('deposit()', [[RULE_KIND.VALUE_ONE_OF, 0, [0n]]]);
      expect(describeRule(none, context({ signature: 'deposit()' }, { nativeSpendLimit: null }))).toMatchObject({
        notes: [],
      });
    });
  });

  // The rule passes only its own function, so the entry is no wider than that function: the screen
  // names it and says so in a note, not a warning.
  it("a rule on an entry for any function narrows it to the rule's function", () => {
    const view = describeRule(LANDLORD, context({ target: USDC, selector: ANY_FN_SEL }));

    expect(text(view)).toEqual([[`To must be ${LANDLORD_ADDRESS}`, 'Amount at most 250,000 base units per call']]);
    expect(view).toMatchObject({
      tone: 'rule',
      narrowsTo: 'transfer(address,uint256)',
      warnings: [],
      notes: ['This entry allows any function, but its rule passes only this one: every other function is refused'],
    });
  });

  it('names a plain send as the function an entry for any function is narrowed to', () => {
    expect(describeRule(PLAIN_SEND, context({ selector: ANY_FN_SEL }))).toMatchObject({
      narrowsTo: 'Plain transfers (no calldata)',
    });
  });

  it('narrows nothing on an entry for one function', () => {
    expect(describeRule(LANDLORD, context({ target: USDC, selector: '0xa9059cbb' }))).not.toHaveProperty('narrowsTo');
  });

  // Every chain whose native coin also moves through an ERC-20 contract, mainnets and testnets.
  it.each([
    [137, 'Polygon', 'POL'],
    [80002, 'Polygon Amoy', 'POL'],
    [42220, 'Celo', 'CELO'],
    [44787, 'Celo Alfajores', 'CELO'],
    [11142220, 'Celo Sepolia', 'CELO'],
    [5042, 'Arc', 'USDC'],
    [5042002, 'Arc testnet', 'USDC'],
  ])('an ETH bound where the native coin also moves as an ERC-20: chain %i (%s)', (chainId, name, nativeSymbol) => {
    has(
      describeRule(PLAIN_SEND, context({ selector: '0xe0e0e0e0' }, { chainId, nativeSymbol })),
      new RegExp(`^On ${name} the native coin also moves as an ERC-20, which this ${nativeSymbol} limit`)
    );
  });

  it('no native-as-ERC-20 warning on a chain whose native coin is only native', () => {
    expect(warnings(describeRule(PLAIN_SEND, context({ selector: '0xe0e0e0e0' }, { chainId: 8453 })))).toEqual([]);
  });
});
