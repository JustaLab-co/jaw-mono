import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import type { Address, Hex } from 'viem';

import { CALL_RULES_ADDRESS } from '../constants.js';
import { assertCallRulesDeployed, optionalCallRule, ruleCreateCalls } from './grant.js';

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

describe('assertCallRulesDeployed', () => {
    // A stand-in for CallRules' runtime code: all the check asks is that there is some.
    const CODE = '0x6080604052' as Hex;

    it('reads the code at CALL_RULES_ADDRESS and lets a rule through when there is some', async () => {
        const getCode = vi.fn().mockResolvedValue(CODE);
        await expect(assertCallRulesDeployed(84532, getCode)).resolves.toBeUndefined();
        expect(getCode).toHaveBeenCalledWith(CALL_RULES_ADDRESS);
    });

    // There create(rule) calls an empty account, makes nothing, and approve reverts.
    it.each([
        ['0x', '0x'],
        ['undefined, as viem gives for no code', undefined],
    ])('refuses a rule with -32602 when the code is %s', async (_label, code) => {
        await expect(assertCallRulesDeployed(8453, vi.fn().mockResolvedValue(code))).rejects.toMatchObject({
            code: -32602,
            message: expect.stringContaining('not available on chain 8453'),
        });
    });

    // Nothing then says the checker can be made, so the grant is not let through on a guess.
    it('refuses a rule with -32603 when the code cannot be read', async () => {
        await expect(
            assertCallRulesDeployed(84532, vi.fn().mockRejectedValue(new Error('rpc down')))
        ).rejects.toMatchObject({ code: -32603, message: expect.stringContaining('rpc down') });
    });
});
