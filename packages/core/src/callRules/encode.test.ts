import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { toFunctionSelector, type Hex } from 'viem';

import { encodeRule, InvalidRuleSpecError, type RuleCondition } from './encode.js';
import { decodeRule, RULE_KIND } from './rule.js';

const { valid }: { valid: Array<{ description: string; rule: Hex }> } = JSON.parse(
    readFileSync(new URL('../../vectors/call-rules.json', import.meta.url), 'utf8')
);
/** Bytes the deployed CallRules accepted, so the expected output is not this code's own. */
const vector = (start: string) => valid.find((v) => v.description.startsWith(start))!.rule;

const LANDLORD = '0x0000000000000000000000000000000000001a4d';
const PLUMBER = '0x1111111111111111111111111111111111111111';
const GARDENER = '0x2222222222222222222222222222222222222222';
const TRANSFER = 'transfer(address to, uint256 amount)';
const EXACT_INPUT_SINGLE =
    'exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params)';
const EXACT_INPUT = 'exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params)';

const refused = (spec: Parameters<typeof encodeRule>[0], message: RegExp) => {
    expect(() => encodeRule(spec)).toThrow(InvalidRuleSpecError);
    expect(() => encodeRule(spec)).toThrow(message);
};

describe('encodeRule: the README rules, from their intent', () => {
    it('writes the landlord rule from argument names', () => {
        expect(
            encodeRule({
                function: TRANSFER,
                all: [
                    { arg: 'to', oneOf: [LANDLORD] },
                    { arg: 'amount', atMost: 250_000n },
                ],
            })
        ).toBe(vector('the landlord rule'));
    });

    it('writes the same bytes from positions, raw words, or a bare selector', () => {
        const landlord = vector('the landlord rule');
        expect(
            encodeRule({
                function: 'transfer(address,uint256)',
                all: [
                    { arg: '1', atMost: 250_000 },
                    { arg: '0', oneOf: [LANDLORD] },
                ],
            })
        ).toBe(landlord);
        expect(
            encodeRule({
                function: '0xa9059cbb',
                all: [
                    { arg: 0, oneOf: [LANDLORD] },
                    { arg: 1, atMost: 250_000n },
                ],
            })
        ).toBe(landlord);
    });

    it('writes the swap-recipient rule from a struct field, by name or position', () => {
        const swap = vector('the swap-recipient rule');
        expect(encodeRule({ function: EXACT_INPUT_SINGLE, all: [{ arg: 'params.recipient', isWallet: true }] })).toBe(
            swap
        );
        expect(encodeRule({ function: EXACT_INPUT_SINGLE, all: [{ arg: '0.3', isWallet: true }] })).toBe(swap);
    });

    it('writes the "or" rule the same whichever group comes first', () => {
        const plumber: RuleCondition[] = [
            { arg: 'to', oneOf: [PLUMBER] },
            { arg: 'amount', atMost: 1_000_000n },
        ];
        const gardener: RuleCondition[] = [
            { arg: 'amount', atMost: 2_000_000n },
            { arg: 'to', oneOf: [GARDENER] },
        ];
        const either = vector('an "or" rule');
        expect(encodeRule({ function: TRANSFER, anyOf: [plumber, gardener] })).toBe(either);
        expect(encodeRule({ function: TRANSFER, anyOf: [gardener, plumber] })).toBe(either);
    });

    it('writes the signed rule, with signed kinds asked for by a bare selector', () => {
        expect(
            encodeRule({
                function: '0x4ad4914b',
                all: [
                    { arg: 0, atLeast: -1000n * 10n ** 18n, signed: true },
                    { arg: 0, atMost: 1000n * 10n ** 18n, signed: true },
                ],
            })
        ).toBe(vector('a signed rule'));
    });

    it('writes the signed rule from an int256 argument, which picks the signed kinds itself', () => {
        expect(toFunctionSelector('function modifyPosition(int256 sizeDelta)')).not.toBe('0x4ad4914b');
        const rule = encodeRule({
            function: 'modifyPosition(int256 sizeDelta)',
            all: [
                { arg: 'sizeDelta', atMost: 1000n * 10n ** 18n },
                { arg: 'sizeDelta', atLeast: -1000n * 10n ** 18n },
            ],
        });
        expect(rule.slice(10)).toBe(vector('a signed rule').slice(10));
    });

    it('writes the plain send of at most 0.1 ETH', () => {
        expect(encodeRule({ function: '0xe0e0e0e0', all: [{ eth: true, atMost: 10n ** 17n }] })).toBe(
            vector('a plain send of at most 0.1 ETH')
        );
    });

    it('writes the wallet-or-address line', () => {
        expect(
            encodeRule({
                function: EXACT_INPUT_SINGLE,
                all: [{ arg: 'params.recipient', isWallet: true, orOneOf: [PLUMBER] }],
            })
        ).toBe(vector('a wallet line with values'));
    });
});

describe('encodeRule: smallest form', () => {
    it('gives the same bytes for the same intent written in any order, with repeats', () => {
        const a = encodeRule({
            function: TRANSFER,
            anyOf: [
                [
                    { arg: 'to', oneOf: [GARDENER, PLUMBER, PLUMBER] },
                    { arg: 'amount', atMost: 5n },
                ],
                [{ arg: 'to', oneOf: [LANDLORD] }],
                [{ arg: 'to', oneOf: [LANDLORD] }],
            ],
        });
        const b = encodeRule({
            function: TRANSFER,
            anyOf: [
                [{ arg: 'to', oneOf: [LANDLORD] }],
                [
                    { arg: 'amount', atMost: 5n },
                    { arg: 'to', oneOf: [PLUMBER, GARDENER] },
                ],
            ],
        });
        expect(a).toBe(b);
        expect(decodeRule(a).groups).toHaveLength(2);
    });

    it('merges two bounds on one argument into the tighter one', () => {
        const rule = encodeRule({
            function: TRANSFER,
            all: [
                { arg: 'amount', atMost: 9n },
                { arg: 'amount', atMost: 5n },
                { arg: 'amount', atLeast: 1n },
                { arg: 'amount', atLeast: 2n },
            ],
        });
        expect(decodeRule(rule).groups[0]).toEqual([
            { kind: RULE_KIND.AT_MOST, index: 1, values: [5n] },
            { kind: RULE_KIND.AT_LEAST, index: 1, values: [2n] },
        ]);
    });

    it('merges two "one of" lists into the values both allow', () => {
        const rule = encodeRule({
            function: TRANSFER,
            all: [
                { arg: 'to', oneOf: [PLUMBER, GARDENER] },
                { arg: 'to', oneOf: [GARDENER, LANDLORD] },
            ],
        });
        expect(decodeRule(rule).groups[0]).toEqual([{ kind: RULE_KIND.ONE_OF, index: 0, values: [BigInt(GARDENER)] }]);
    });

    it('refuses a rule no value can pass', () => {
        refused(
            {
                function: TRANSFER,
                all: [
                    { arg: 'to', oneOf: [PLUMBER] },
                    { arg: 'to', oneOf: [GARDENER] },
                ],
            },
            /no value can pass/
        );
        refused(
            {
                function: TRANSFER,
                all: [
                    { arg: 'amount', atMost: 1n },
                    { arg: 'amount', atLeast: 2n },
                ],
            },
            /no value can pass/
        );
        refused(
            {
                function: 'adjust(int256 delta)',
                all: [
                    { arg: 'delta', atMost: -5n },
                    { arg: 'delta', atLeast: 5n },
                ],
            },
            /no value can pass/
        );
    });
});

describe('encodeRule: rule-writing requirements, with the ABI', () => {
    // A name that is in no parameter is a different mistake from one behind an offset, and is told apart.
    describe('a name the function does not have', () => {
        it('says the signature names no arguments, and how to name them, when it has only types', () => {
            refused(
                { function: 'transfer(address,uint256)', all: [{ arg: 'to', oneOf: [PLUMBER] }] },
                /no argument named "to": the signature names none of the arguments\. Name them, as in transfer\(address to, uint256 amount\), or use a position, as in arg: 0/
            );
        });

        it('lists the arguments for a name that is not one of them', () => {
            refused(
                { function: TRANSFER, all: [{ arg: 'recipient', oneOf: [PLUMBER] }] },
                /no argument named "recipient"; the arguments are to, amount/
            );
        });

        it("lists a struct's fields for a field it does not have", () => {
            refused(
                { function: EXACT_INPUT, all: [{ arg: 'params.recipeint', isWallet: true }] },
                /params has no field named "recipeint"; its fields are path, recipient, amountIn, amountOutMinimum/
            );
        });

        it('says an index is not an element of a fixed-size array', () => {
            refused(
                { function: 'f(uint256[3] xs)', all: [{ arg: 'xs.3', atMost: 5n }] },
                /"xs\.3": xs is an array, and "3" is not an element of it/
            );
        });

        it('still says "behind an offset" for a name the function has but a rule can\'t read', () => {
            refused(
                { function: 'multi(address[] to, uint256 amount)', all: [{ arg: 'to.0', oneOf: [PLUMBER] }] },
                /behind an offset/
            );
        });
    });

    it('reads only head words: never what sits behind an offset', () => {
        refused({ function: EXACT_INPUT, all: [{ arg: 'params.path', oneOf: ['0x12'] }] }, /behind an offset/);
        refused(
            { function: 'multi(address[] to, uint256 amount)', all: [{ arg: 'to', oneOf: [PLUMBER] }] },
            /behind an offset/
        );
        refused(
            { function: 'multi(address[] to, uint256 amount)', all: [{ arg: 0, atMost: 5n }] },
            /not a fixed-size argument/
        );
        refused({ function: TRANSFER, all: [{ arg: 2, atMost: 5n }] }, /not a fixed-size argument/);
    });

    it('reads a fixed-size argument after a dynamic one at its head word', () => {
        const rule = encodeRule({ function: 'call(bytes data, address to)', all: [{ arg: 'to', oneOf: [PLUMBER] }] });
        expect(decodeRule(rule).groups[0]).toEqual([{ kind: RULE_KIND.ONE_OF, index: 1, values: [BigInt(PLUMBER)] }]);
    });

    // AA-1: a struct with a bytes member sits behind an offset the caller picks. Its fixed-size
    // fields are where the rule looks only when the offset is the usual one, so it is pinned.
    it('pins the offset word of a struct with a dynamic member', () => {
        const rule = encodeRule({ function: EXACT_INPUT, all: [{ arg: 'params.recipient', isWallet: true }] });
        expect(rule.slice(0, 10)).toBe('0xb858183f');
        expect(decodeRule(rule).groups[0]).toEqual([
            { kind: RULE_KIND.ONE_OF, index: 0, values: [0x20n] },
            { kind: RULE_KIND.WALLET_OR_ONE_OF, index: 2, values: [] },
        ]);
    });

    it('lets a raw "one of" pin an offset word, and nothing else read it', () => {
        expect(encodeRule({ function: EXACT_INPUT, all: [{ arg: 0, oneOf: [0x20n] }] })).toBe(
            '0xb858183f0000010000000000000000000000000000000000000000000000000000000000000020'
        );
        refused({ function: EXACT_INPUT, all: [{ arg: 0, atMost: 0x20n }] }, /not a fixed-size argument/);
    });

    it('picks signed kinds for intN and unsigned for uintN, never from the caller', () => {
        const signed = decodeRule(
            encodeRule({ function: 'adjust(int256 delta)', all: [{ arg: 'delta', atMost: 5n }] })
        );
        expect(signed.groups[0][0].kind).toBe(RULE_KIND.SIGNED_AT_MOST);
        refused({ function: 'adjust(int256 delta)', all: [{ arg: 'delta', atMost: 5n, signed: false }] }, /signed/);
        refused({ function: TRANSFER, all: [{ arg: 'amount', atMost: 5n, signed: true }] }, /unsigned/);
        refused({ function: TRANSFER, all: [{ arg: 'amount', atLeast: -1n }] }, /negative bound/);
    });

    it('adds "at most" the type max to an "at least" on a uintN under 256 bits', () => {
        const rule = encodeRule({ function: 'f(uint128 x)', all: [{ arg: 'x', atLeast: 5n }] });
        expect(decodeRule(rule).groups[0]).toEqual([
            { kind: RULE_KIND.AT_MOST, index: 0, values: [(1n << 128n) - 1n] },
            { kind: RULE_KIND.AT_LEAST, index: 0, values: [5n] },
        ]);
        // Same bytes as the vector the contract accepted, under this function's selector.
        expect(rule.slice(10)).toBe(vector('an unsigned floor on a uint128').slice(10));
        const wide = encodeRule({ function: 'f(uint256 x)', all: [{ arg: 'x', atLeast: 5n }] });
        expect(decodeRule(wide).groups[0]).toHaveLength(1);
    });

    it('closes the other side of a one-sided bound on an intN under 256 bits at the type limit', () => {
        const atMost = decodeRule(encodeRule({ function: 'f(int64 x)', all: [{ arg: 'x', atMost: 7n }] }));
        expect(atMost.groups[0]).toEqual([
            { kind: RULE_KIND.SIGNED_AT_MOST, index: 0, values: [7n] },
            { kind: RULE_KIND.SIGNED_AT_LEAST, index: 0, values: [(1n << 256n) - (1n << 63n)] },
        ]);
        const atLeast = decodeRule(encodeRule({ function: 'f(int64 x)', all: [{ arg: 'x', atLeast: -7n }] }));
        expect(atLeast.groups[0]).toEqual([
            { kind: RULE_KIND.SIGNED_AT_MOST, index: 0, values: [(1n << 63n) - 1n] },
            { kind: RULE_KIND.SIGNED_AT_LEAST, index: 0, values: [(1n << 256n) - 7n] },
        ]);
        const wide = decodeRule(encodeRule({ function: 'f(int256 x)', all: [{ arg: 'x', atMost: 7n }] }));
        expect(wide.groups[0]).toHaveLength(1);
    });

    it('needs an ETH condition in every group on a payable function', () => {
        const payable = `function ${EXACT_INPUT_SINGLE} payable`;
        refused({ function: payable, all: [{ arg: 'params.recipient', isWallet: true }] }, /payable/);
        refused(
            {
                function: payable,
                anyOf: [
                    [
                        { arg: 'params.recipient', isWallet: true },
                        { eth: true, oneOf: [0n] },
                    ],
                    [{ arg: 'params.recipient', oneOf: [PLUMBER] }],
                ],
            },
            /group 1 is on a payable function/
        );
        const rule = encodeRule({
            function: payable,
            all: [
                { arg: 'params.recipient', isWallet: true },
                { eth: true, oneOf: [0n] },
            ],
        });
        expect(decodeRule(rule).groups[0].map((l) => l.kind)).toEqual([
            RULE_KIND.VALUE_ONE_OF,
            RULE_KIND.WALLET_OR_ONE_OF,
        ]);
    });

    it('encodes values as the argument type, and refuses ones that do not fit', () => {
        refused({ function: 'f(uint8 x)', all: [{ arg: 'x', atMost: 300n }] }, /not a uint8/);
        refused({ function: TRANSFER, all: [{ arg: 'to', oneOf: [5n] }] }, /not a address/);
        refused({ function: TRANSFER, all: [{ arg: 'to', atMost: 5n }] }, /not a number/);
        refused({ function: TRANSFER, all: [{ arg: 'amount', isWallet: true }] }, /only an address can be the wallet/);
        const flag = decodeRule(encodeRule({ function: 'f(bool on)', all: [{ arg: 'on', oneOf: [true] }] }));
        expect(flag.groups[0][0].values).toEqual([1n]);
        const tag = decodeRule(encodeRule({ function: 'f(bytes4 tag)', all: [{ arg: 'tag', oneOf: ['0xa9059cbb'] }] }));
        expect(tag.groups[0][0].values).toEqual([0xa9059cbbn << 224n]);
    });
});

describe('encodeRule: what CallRules refuses', () => {
    it('refuses an argument line on a plain send', () => {
        refused({ function: '0xe0e0e0e0', all: [{ arg: 0, oneOf: [1n] }] }, /plain send/);
    });

    it('refuses more than 4 groups and more than 16 conditions, added ones included', () => {
        refused(
            { function: TRANSFER, anyOf: [1n, 2n, 3n, 4n, 5n].map((n) => [{ arg: 'amount', oneOf: [n] }]) },
            /at most 4 groups/
        );
        const sixteen = Array.from({ length: 16 }, (_, i) => ({ arg: i, oneOf: [BigInt(i)] }));
        expect(() => encodeRule({ function: '0x12345678', all: sixteen })).not.toThrow();
        refused({ function: '0x12345678', all: [...sixteen, { arg: 16, oneOf: [1n] }] }, /at most 16 conditions/);
        const fifteenAndAFloor = [...sixteen.slice(0, 15), { arg: 'x', atLeast: 1n }];
        refused(
            {
                function: `f(${Array.from({ length: 15 }, (_, i) => `uint256 a${i}`).join(', ')}, uint8 x)`,
                all: fifteenAndAFloor,
            },
            /at most 16 conditions/
        );
    });

    it('refuses an ETH condition that reads the wallet or is signed', () => {
        refused({ function: TRANSFER, all: [{ eth: true, isWallet: true }] }, /never the wallet/);
        refused({ function: TRANSFER, all: [{ eth: true, atMost: 1n, signed: true }] }, /never negative/);
    });

    it('refuses a spec that is not one rule', () => {
        refused({ function: TRANSFER }, /exactly one of all or anyOf/);
        refused({ function: TRANSFER, all: [], anyOf: [] }, /exactly one of all or anyOf/);
        refused({ function: TRANSFER, all: [] }, /no conditions/);
        refused({ function: TRANSFER, all: [{ arg: 'to', oneOf: [] }] }, /at least one value/);
        refused({ function: TRANSFER, all: [{ arg: 'to' } as never] }, /exactly one of/);
        refused({ function: '0xa9059cbb', all: [{ arg: 'to', oneOf: [LANDLORD] }] }, /needs the function's ABI/);
        refused({ function: 'not a signature(', all: [{ arg: 0, oneOf: [1n] }] }, /can't read/);
    });
});

describe('encodeRule: where arguments sit', () => {
    it('reads the elements of a fixed-size array, and what follows it, at their head words', () => {
        const rule = encodeRule({
            function: 'f(uint256[3] amounts, address to)',
            all: [
                { arg: 'amounts.2', atMost: 9n },
                { arg: 'to', oneOf: [PLUMBER] },
            ],
        });
        expect(decodeRule(rule).groups[0]).toEqual([
            { kind: RULE_KIND.AT_MOST, index: 2, values: [9n] },
            { kind: RULE_KIND.ONE_OF, index: 3, values: [BigInt(PLUMBER)] },
        ]);
        // The same words by position.
        expect(
            encodeRule({
                function: 'f(uint256[3] amounts, address to)',
                all: [
                    { arg: '0.2', atMost: 9n },
                    { arg: '1', oneOf: [PLUMBER] },
                ],
            })
        ).toBe(rule);
    });

    // A static struct sits inline, a word per field, so an argument after it starts past all of
    // them. Counted as one word, `to` would land on `p.b`, and the rule would bound the wrong value.
    it('reads an argument after a static struct past every word the struct takes', () => {
        const rule = encodeRule({
            function: 'f((uint256 a, uint256 b) p, address to)',
            all: [{ arg: 'to', oneOf: [PLUMBER] }],
        });
        expect(decodeRule(rule).groups[0]).toEqual([{ kind: RULE_KIND.ONE_OF, index: 2, values: [BigInt(PLUMBER)] }]);

        const nested = encodeRule({
            function: 'f(((uint256 x, uint256 y) inner, uint256 z) p, address to)',
            all: [
                { arg: 'p.z', atMost: 7n },
                { arg: 'to', oneOf: [PLUMBER] },
            ],
        });
        expect(decodeRule(nested).groups[0]).toEqual([
            { kind: RULE_KIND.AT_MOST, index: 2, values: [7n] },
            { kind: RULE_KIND.ONE_OF, index: 3, values: [BigInt(PLUMBER)] },
        ]);
    });

    it('reads an argument after a static array of structs past every word of every element', () => {
        const rule = encodeRule({
            function: 'f((uint256 a, uint256 b)[2] ps, address to)',
            all: [
                { arg: 'ps.1.b', atMost: 9n },
                { arg: 'to', oneOf: [PLUMBER] },
            ],
        });
        expect(decodeRule(rule).groups[0]).toEqual([
            { kind: RULE_KIND.AT_MOST, index: 3, values: [9n] },
            { kind: RULE_KIND.ONE_OF, index: 4, values: [BigInt(PLUMBER)] },
        ]);
    });

    it('reads fields of a static struct holding an array, with unnamed fields by position', () => {
        const rule = encodeRule({ function: 'f((uint8[2],address) s)', all: [{ arg: 's.1', oneOf: [GARDENER] }] });
        expect(decodeRule(rule).groups[0]).toEqual([{ kind: RULE_KIND.ONE_OF, index: 2, values: [BigInt(GARDENER)] }]);
        expect(encodeRule({ function: 'f((uint8[2],address) s)', all: [{ arg: 's.0.1', oneOf: [3n] }] })).toBe(
            encodeRule({ function: 'f((uint8[2],address) s)', all: [{ arg: 1, oneOf: [3n] }] })
        );
    });

    // Only the first dynamic argument's data is at a fixed place: where the second one's starts
    // depends on how long the first one is.
    it('refuses a field of a struct that is not the first dynamic argument', () => {
        refused(
            {
                function: 'f(bytes data, (bytes path, address to) s)',
                all: [{ arg: 's.to', oneOf: [PLUMBER] }],
            },
            /behind an offset/
        );
    });

    it('takes an ABI item, and reads payable from it', () => {
        const deposit = {
            type: 'function',
            name: 'deposit',
            stateMutability: 'payable',
            inputs: [{ name: 'to', type: 'address' }],
            outputs: [],
        } as const;
        refused({ function: deposit, all: [{ arg: 'to', oneOf: [PLUMBER] }] }, /payable/);
        const rule = encodeRule({
            function: deposit,
            all: [
                { arg: 'to', oneOf: [PLUMBER] },
                { eth: true, atMost: 10n ** 16n },
            ],
        });
        expect(rule.slice(0, 10)).toBe(toFunctionSelector('function deposit(address)'));
        refused(
            { function: { type: 'event', name: 'X', inputs: [] } as never, all: [{ eth: true, atMost: 1n }] },
            /ABI function/
        );
        refused({ function: 42 as never, all: [{ eth: true, atMost: 1n }] }, /selector, a signature or an ABI item/);
    });
});

describe('encodeRule: values', () => {
    it('reads a raw value as the word itself when there is no ABI', () => {
        const rule = encodeRule({
            function: '0x12345678',
            all: [{ arg: 0, oneOf: [true, '0x05', 7n, 9, '0x'] }],
        });
        expect(decodeRule(rule).groups[0][0].values).toEqual([0n, 1n, 5n, 7n, 9n]);
        expect(
            decodeRule(encodeRule({ function: '0x12345678', all: [{ arg: 0, oneOf: [-1n] }] })).groups[0][0].values
        ).toEqual([(1n << 256n) - 1n]);
        refused({ function: '0x12345678', all: [{ arg: 0, oneOf: [`0x${'ab'.repeat(33)}`] }] }, /32-byte word/);
        refused({ function: '0x12345678', all: [{ arg: 0, oneOf: ['nope' as Hex] }] }, /32-byte word/);
        refused({ function: '0x12345678', all: [{ arg: 0, oneOf: [1n << 256n] }] }, /does not fit a 32-byte word/);
    });

    it('takes a signed bound with no ABI only within int256', () => {
        refused(
            { function: '0x12345678', all: [{ arg: 0, atMost: 1n << 255n, signed: true }] },
            /does not fit an int256/
        );
    });

    it('takes ETH amounts as numbers or hex, never negative or true/false', () => {
        const rule = encodeRule({ function: '0xd0e30db0', all: [{ eth: true, oneOf: ['0x0a', 3, 3n] }] });
        expect(decodeRule(rule).groups[0][0]).toEqual({ kind: RULE_KIND.VALUE_ONE_OF, index: 0, values: [3n, 10n] });
        refused({ function: '0xd0e30db0', all: [{ eth: true, oneOf: [true] }] }, /must be a number/);
        refused({ function: '0xd0e30db0', all: [{ eth: true, oneOf: [-1n] }] }, /not an ETH amount/);
        refused(
            {
                function: '0xd0e30db0',
                all: [
                    { eth: true, atMost: 1n },
                    { eth: true, atLeast: 2n },
                ],
            },
            /no value can pass .* ETH value/
        );
    });

    it('refuses an argument word outside 0 to 255, with or without the ABI', () => {
        for (const arg of [256, -1, 1.5]) {
            refused({ function: '0x12345678', all: [{ arg, oneOf: [1n] }] }, /not a word 0 to 255/);
            refused({ function: TRANSFER, all: [{ arg, oneOf: [1n] }] }, /not a word 0 to 255/);
        }
    });

    it('refuses a malformed condition', () => {
        refused({ function: TRANSFER, all: [{ arg: 'to', isWallet: false as never }] }, /isWallet must be true/);
        refused({ function: TRANSFER, all: [{ arg: 'amount', atMost: 1.5 }] }, /bigint or a safe integer/);
        refused(
            { function: TRANSFER, all: [{ arg: 'to', eth: true, oneOf: [PLUMBER] } as never] },
            /either an arg or the eth/
        );
        refused({ function: TRANSFER, all: [{ oneOf: [PLUMBER] } as never] }, /either an arg or the eth/);
        refused(
            { function: '0x12345678', all: [{ arg: 0, oneOf: Array.from({ length: 256 }, (_, i) => BigInt(i)) }] },
            /at most 255 values/
        );
        refused({ function: TRANSFER, anyOf: [] }, /at least one group/);
    });

    it('names the group and condition a refusal is about', () => {
        refused(
            { function: TRANSFER, anyOf: [[{ arg: 'to', oneOf: [PLUMBER] }], [{ arg: 'nope', oneOf: [PLUMBER] }]] },
            /group 1, condition 0/
        );
    });

    it('keeps the wallet when two wallet lines on one argument share no value', () => {
        const rule = encodeRule({
            function: EXACT_INPUT_SINGLE,
            all: [
                { arg: 'params.recipient', isWallet: true, orOneOf: [PLUMBER] },
                { arg: 'params.recipient', isWallet: true, orOneOf: [GARDENER] },
            ],
        });
        expect(rule).toBe(vector('the swap-recipient rule'));
    });
});

describe('encodeRule: merging signed bounds', () => {
    // As unsigned words a negative bound is the larger one, so merging by word would pick wrong.
    it('keeps the tighter of two signed ceilings and two signed floors, negatives included', () => {
        const rule = encodeRule({
            function: 'adjust(int256 delta)',
            all: [
                { arg: 'delta', atMost: 3n },
                { arg: 'delta', atMost: -5n },
                { arg: 'delta', atLeast: -9n },
                { arg: 'delta', atLeast: -7n },
            ],
        });
        expect(decodeRule(rule).groups[0]).toEqual([
            { kind: RULE_KIND.SIGNED_AT_MOST, index: 0, values: [(1n << 256n) - 5n] },
            { kind: RULE_KIND.SIGNED_AT_LEAST, index: 0, values: [(1n << 256n) - 7n] },
        ]);
    });

    it('keeps the tighter bound whichever order they come in', () => {
        const a = encodeRule({
            function: 'adjust(int256 delta)',
            all: [
                { arg: 'delta', atLeast: -7n },
                { arg: 'delta', atLeast: 2n },
            ],
        });
        const b = encodeRule({
            function: 'adjust(int256 delta)',
            all: [
                { arg: 'delta', atLeast: 2n },
                { arg: 'delta', atLeast: -7n },
            ],
        });
        expect(a).toBe(b);
        expect(decodeRule(a).groups[0]).toEqual([{ kind: RULE_KIND.SIGNED_AT_LEAST, index: 0, values: [2n] }]);
    });
});

describe('encodeRule: more value types and limits', () => {
    it('takes a plain number as a typed value, and false as a raw word', () => {
        const typed = encodeRule({ function: TRANSFER, all: [{ arg: 'amount', oneOf: [5, 6n] }] });
        expect(decodeRule(typed).groups[0][0].values).toEqual([5n, 6n]);
        const raw = encodeRule({ function: '0x12345678', all: [{ arg: 0, oneOf: [false, true] }] });
        expect(decodeRule(raw).groups[0][0].values).toEqual([0n, 1n]);
    });

    it('refuses a rule over 8,192 bytes', () => {
        const list = (from: number) => Array.from({ length: 255 }, (_, i) => BigInt(from + i));
        refused(
            {
                function: '0x12345678',
                all: [
                    { arg: 0, oneOf: list(0) },
                    { arg: 1, oneOf: list(1000) },
                ],
            },
            /over 8192 bytes/
        );
    });
});

describe('encodeRule: unnamed fields behind an offset', () => {
    it('reads them by position, with the offset pinned', () => {
        const rule = encodeRule({ function: 'f((bytes,address) s)', all: [{ arg: 's.1', oneOf: [PLUMBER] }] });
        expect(decodeRule(rule).groups[0]).toEqual([
            { kind: RULE_KIND.ONE_OF, index: 0, values: [0x20n] },
            { kind: RULE_KIND.ONE_OF, index: 2, values: [BigInt(PLUMBER)] },
        ]);
        expect(encodeRule({ function: 'f((bytes,address))', all: [{ arg: '0.1', oneOf: [PLUMBER] }] })).toBe(rule);
    });
});

describe('encodeRule: the 255-word limit', () => {
    // A line holds its word in one byte, so word 300 would wrap to 44 and read xs[44] instead.
    it('refuses an argument found by name past word 255', () => {
        refused(
            { function: 'f(uint256[300] xs, address to)', all: [{ arg: 'to', oneOf: [PLUMBER] }] },
            /"to" is word 300, past the 255 words/
        );
        refused({ function: 'f(uint256[300] xs, address to)', all: [{ arg: 'xs.256', atMost: 1n }] }, /word 256/);
        expect(() =>
            encodeRule({ function: 'f(uint256[300] xs, address to)', all: [{ arg: 'xs.255', atMost: 1n }] })
        ).not.toThrow();
    });

    it('refuses a struct field whose offset pin would sit past word 255', () => {
        refused(
            { function: 'f(uint256[256] xs, (bytes b, address to) s)', all: [{ arg: 's.to', oneOf: [PLUMBER] }] },
            /past the 255 words/
        );
    });
});

describe('encodeRule: merging unsigned bounds', () => {
    // A uint256 at or past 2^255 would read as negative if compared as signed, so merging that way
    // would keep the looser bound: the rule would allow more than the intent says.
    const merged = (conditions: RuleCondition[]) =>
        decodeRule(encodeRule({ function: TRANSFER, all: conditions })).groups[0];

    it('keeps the lower of two ceilings, one of them at or past 2^255, in either order', () => {
        const expected = [{ kind: RULE_KIND.AT_MOST, index: 1, values: [5n] }];
        expect(
            merged([
                { arg: 'amount', atMost: 5n },
                { arg: 'amount', atMost: 2n ** 255n },
            ])
        ).toEqual(expected);
        expect(
            merged([
                { arg: 'amount', atMost: 2n ** 255n },
                { arg: 'amount', atMost: 5n },
            ])
        ).toEqual(expected);
    });

    it('keeps the higher of two floors, one of them at or past 2^255, in either order', () => {
        const expected = [{ kind: RULE_KIND.AT_LEAST, index: 1, values: [2n ** 255n] }];
        expect(
            merged([
                { arg: 'amount', atLeast: 5n },
                { arg: 'amount', atLeast: 2n ** 255n },
            ])
        ).toEqual(expected);
        expect(
            merged([
                { arg: 'amount', atLeast: 2n ** 255n },
                { arg: 'amount', atLeast: 5n },
            ])
        ).toEqual(expected);
    });
});
