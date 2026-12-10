/**
 * Golden vectors for the offline copy of CallRules, against answers from the deployed contract.
 *
 * Every `checker` is what `CallRules.predict(rule)` returned on Base Sepolia, every `createCalldata`
 * is `cast calldata 'create(bytes)'`, and every `at` is the argument of the
 * `CallRules_InvalidRule(at)` that `predict` reverted with. None of it was computed by this
 * codebase: see vectors/README.md, "Call rules", for the commands. A failure here means the
 * TypeScript no longer reads rules the way the contract does. Fix the code, never the vector.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import type { Address, Hex } from 'viem';

import { CALL_RULES_ADDRESS } from '../constants.js';
// Through the package's entry point, so the vectors also pin what an integrator imports.
import { predictRuleChecker, validateRule, decodeRule, InvalidRuleError, ruleCreateCalls } from '../index.js';

type Vectors = {
    chainId: number;
    callRules: Address;
    valid: Array<{ description: string; rule: Hex; checker: Address; createCalldata: Hex }>;
    invalid: Array<{ description: string; rule: Hex; at: number }>;
};

const VECTORS: Vectors = JSON.parse(readFileSync(new URL('../../vectors/call-rules.json', import.meta.url), 'utf8'));

describe('call-rules vectors', () => {
    it('were read from the CallRules this SDK pins', () => {
        expect(VECTORS.callRules).toBe(CALL_RULES_ADDRESS);
    });

    describe.each(VECTORS.valid)('$description', ({ rule, checker, createCalldata }) => {
        it('is valid', () => {
            expect(validateRule(rule)).toEqual({ valid: true });
        });

        it('lands at the checker CallRules.predict gives', () => {
            expect(predictRuleChecker(rule)).toBe(checker);
        });

        it('is made by the create call the grant sends', () => {
            expect(ruleCreateCalls({ calls: [{ rule }] })).toEqual([{ to: CALL_RULES_ADDRESS, data: createCalldata }]);
        });

        it('decodes into lines that cover every byte', () => {
            const decoded = decodeRule(rule);
            const lines = decoded.groups.flat();
            const size =
                4 + lines.reduce((sum, l) => sum + 3 + 32 * l.values.length, 0) + 3 * (decoded.groups.length - 1);
            expect(size).toBe((rule.length - 2) / 2);
            expect(decoded.selector).toBe(rule.slice(0, 10));
        });
    });

    describe.each(VECTORS.invalid)('$description', ({ rule, at }) => {
        it('is refused at the byte CallRules_InvalidRule reports', () => {
            expect(validateRule(rule)).toEqual({ valid: false, at });
        });

        it('has no checker, as predict reverts', () => {
            expect(() => predictRuleChecker(rule)).toThrow(InvalidRuleError);
            expect(() => predictRuleChecker(rule)).toThrow(expect.objectContaining({ at }));
        });
    });
});
