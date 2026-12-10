import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { getContractAddress, zeroHash, type Address, type Hex } from 'viem';

import { CALL_RULES_ADDRESS } from '../constants.js';
import {
    decodeRule,
    isRuleChecker,
    predictRuleChecker,
    ruleCheckerCode,
    ruleFromCheckerCode,
    validateRule,
    InvalidRuleError,
    RULE_KIND,
} from './rule.js';

const { valid }: { valid: Array<{ description: string; rule: Hex; checker: Address }> } = JSON.parse(
    readFileSync(new URL('../../vectors/call-rules.json', import.meta.url), 'utf8')
);
const vector = (start: string) => valid.find((v) => v.description.startsWith(start))!;
const LANDLORD = vector('the landlord rule');
const SWAP = vector('the swap-recipient rule');
const EITHER = vector('an "or" rule');
const SIGNED = vector('a signed rule');

const word = (hex: string) => BigInt(hex);

describe('decodeRule', () => {
    it('reads the landlord rule: to is one of 0x…1a4d, amount at most 0.25 USDC', () => {
        expect(decodeRule(LANDLORD.rule)).toEqual({
            selector: '0xa9059cbb',
            groups: [
                [
                    { kind: RULE_KIND.ONE_OF, index: 0, values: [word('0x1a4d')] },
                    { kind: RULE_KIND.AT_MOST, index: 1, values: [250_000n] },
                ],
            ],
        });
    });

    it('reads a wallet line with no values', () => {
        expect(decodeRule(SWAP.rule)).toEqual({
            selector: '0x04e45aaf',
            groups: [[{ kind: RULE_KIND.WALLET_OR_ONE_OF, index: 3, values: [] }]],
        });
    });

    it("reads signed bounds as the raw words: -1,000e18 is its two's complement", () => {
        const [[atMost, atLeast]] = decodeRule(SIGNED.rule).groups;
        expect(atMost).toEqual({ kind: RULE_KIND.SIGNED_AT_MOST, index: 0, values: [1000n * 10n ** 18n] });
        expect(atLeast).toEqual({
            kind: RULE_KIND.SIGNED_AT_LEAST,
            index: 0,
            values: [(1n << 256n) - 1000n * 10n ** 18n],
        });
    });

    it('splits groups at the "or" line', () => {
        const { groups } = decodeRule(EITHER.rule);
        expect(groups).toHaveLength(2);
        expect(groups.map((g) => g[1].values[0]).sort()).toEqual([1_000_000n, 2_000_000n]);
    });

    it('refuses what CallRules refuses, with the byte it failed at', () => {
        expect(() => decodeRule(`${LANDLORD.rule}800000`)).toThrow(InvalidRuleError);
        expect(() => decodeRule(`${LANDLORD.rule}800000`)).toThrow(/at byte 74/);
    });

    it('refuses a rule that is not hex bytes', () => {
        expect(() => validateRule('0xa9059cb' as Hex)).toThrow(TypeError);
        expect(() => validateRule('a9059cbb000001' as Hex)).toThrow(TypeError);
    });
});

describe('checker code', () => {
    it('is the 45-byte pointer to CallRules followed by the rule', () => {
        expect(ruleCheckerCode(SWAP.rule)).toBe(
            `0x363d3d373d3d3d363d73${CALL_RULES_ADDRESS.slice(2).toLowerCase()}5af43d82803e903d91602b57fd5bf3${SWAP.rule.slice(2)}`
        );
    });

    it('gives back the rule it holds, and nothing for other code', () => {
        expect(ruleFromCheckerCode(ruleCheckerCode(SWAP.rule))).toBe(SWAP.rule);
        expect(ruleFromCheckerCode(ruleCheckerCode(SWAP.rule).toUpperCase().replace('0X', '0x') as Hex)).toBe(
            SWAP.rule
        );
        expect(ruleFromCheckerCode('0x6080604052')).toBeNull();
        expect(ruleFromCheckerCode('0x')).toBeNull();
        expect(ruleFromCheckerCode(undefined)).toBeNull();
        // The pointer alone holds no rule.
        expect(ruleFromCheckerCode(ruleCheckerCode(SWAP.rule).slice(0, -14) as Hex)).toBeNull();
    });
});

describe('isRuleChecker', () => {
    it("trusts the checker at the rule's address holding the rule", () => {
        expect(isRuleChecker(SWAP.checker, ruleCheckerCode(SWAP.rule))).toBe(SWAP.rule);
        expect(isRuleChecker(SWAP.checker.toLowerCase() as Address, ruleCheckerCode(SWAP.rule))).toBe(SWAP.rule);
    });

    // Anyone can deploy the pointer followed by any rule: a lookalike sits somewhere else.
    it('refuses a lookalike: the right code shape at the wrong address', () => {
        expect(isRuleChecker(LANDLORD.checker, ruleCheckerCode(SWAP.rule))).toBeNull();
    });

    it('refuses a random contract', () => {
        expect(isRuleChecker(SWAP.checker, '0x6080604052348015600f57600080fd5b')).toBeNull();
    });

    // A clone of CallRules holding bytes create would refuse: its address is the CREATE2 of its own
    // code, but predict has none for it, so the screen never reads it as a rule.
    it('refuses code holding bytes that do not decode as a rule', () => {
        const bad = `${SWAP.rule}800000` as Hex;
        const code = ruleCheckerCode(bad);
        const at = getContractAddress({
            opcode: 'CREATE2',
            from: CALL_RULES_ADDRESS,
            salt: zeroHash,
            bytecode: `0x61${(45 + (bad.length - 2) / 2).toString(16).padStart(4, '0')}3d81600a3d39f3${code.slice(2)}`,
        });
        expect(isRuleChecker(at, code)).toBeNull();
        expect(() => predictRuleChecker(bad)).toThrow(InvalidRuleError);
    });
});
