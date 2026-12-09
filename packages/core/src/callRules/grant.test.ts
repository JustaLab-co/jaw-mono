import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import type { Address, Hex } from 'viem';

import { CALL_RULES_ADDRESS } from '../constants.js';
import { assertCallRulesChain, optionalCallRule, ruleCreateCalls } from './grant.js';

/** From vectors/call-rules.json: checkers from the deployed CallRules' `predict`, calldata from `cast calldata`. */
const VECTORS: Array<{ description: string; rule: Hex; checker: Address; createCalldata: Hex }> = JSON.parse(
    readFileSync(new URL('../../vectors/call-rules.json', import.meta.url), 'utf8')
).valid;
const [FIRST, SECOND] = VECTORS;

describe('optionalCallRule', () => {
    it('is undefined for a call with no rule, or no call at all', () => {
        expect(optionalCallRule({ target: CALL_RULES_ADDRESS }, 0)).toBeUndefined();
        expect(optionalCallRule({ rule: null }, 0)).toBeUndefined();
        expect(optionalCallRule(null, 0)).toBeUndefined();
        expect(optionalCallRule('0xa9059cbb', 0)).toBeUndefined();
    });

    it('gives the rule in lower case and its checker, checksummed', () => {
        expect(optionalCallRule({ rule: FIRST.rule.toUpperCase().replace('0X', '0x') }, 0)).toEqual({
            rule: FIRST.rule.toLowerCase(),
            checker: FIRST.checker,
        });
    });

    it('refuses a checker that is not a string, naming the call it is in', () => {
        expect(() => optionalCallRule({ rule: FIRST.rule, checker: 42 }, 3)).toThrow(
            expect.objectContaining({ code: -32602, message: expect.stringContaining('permissions.calls[3].checker') })
        );
    });
});

describe('ruleCreateCalls', () => {
    it('is empty for a grant with no calls, or none with a rule', () => {
        expect(ruleCreateCalls({})).toEqual([]);
        expect(ruleCreateCalls({ calls: [] })).toEqual([]);
        expect(ruleCreateCalls({ calls: [null, { checker: FIRST.checker }] })).toEqual([]);
    });

    it('makes each rule once, in the order calls first name it', () => {
        expect(
            ruleCreateCalls({ calls: [{ rule: SECOND.rule }, { rule: FIRST.rule }, { rule: SECOND.rule }] })
        ).toEqual([
            { to: CALL_RULES_ADDRESS, data: SECOND.createCalldata },
            { to: CALL_RULES_ADDRESS, data: FIRST.createCalldata },
        ]);
    });

    it("refuses the whole grant when one call's rule is invalid", () => {
        expect(() => ruleCreateCalls({ calls: [{ rule: FIRST.rule }, { rule: '0xa9059cbb' }] })).toThrow(
            expect.objectContaining({ code: -32602, message: expect.stringContaining('permissions.calls[1].rule') })
        );
    });
});

describe('assertCallRulesChain', () => {
    it('lets a rule through on Base Sepolia, where CallRules is deployed', () => {
        expect(() => assertCallRulesChain(84532)).not.toThrow();
    });

    // Elsewhere create(rule) calls an empty account, makes nothing, and approve reverts.
    it.each([1, 8453, 10, 42161, 11155111])('refuses a rule on chain %s with -32602', (chainId) => {
        expect(() => assertCallRulesChain(chainId)).toThrow(
            expect.objectContaining({ code: -32602, message: expect.stringContaining(`chain ${chainId}`) })
        );
    });
});
