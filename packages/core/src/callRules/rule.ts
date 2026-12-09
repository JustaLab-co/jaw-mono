import {
    bytesToHex,
    concat,
    getAddress,
    getContractAddress,
    hexToBytes,
    isHex,
    keccak256,
    numberToHex,
    zeroHash,
    type Address,
    type Hex,
} from 'viem';

import { CALL_RULES_ADDRESS, MAX_RULE_BYTES } from '../constants.js';

/**
 * CallRules (JustaLab-co/call-checkers v2) makes call checkers from rule bytes. A rule is
 * `bytes4 selector ‖ line ‖ line ‖ …`, and a line is `kind ‖ index ‖ count ‖ count × 32-byte values`.
 * `80 00 00` is the "or" line between groups. This file is an offline copy of what the contract
 * reads, pinned by vectors/call-rules.json, which holds the deployed contract's own answers.
 */

/** The kind byte of a condition line. See {@link RULE_KIND}. */
export type RuleKind = 0x00 | 0x01 | 0x02 | 0x03 | 0x04 | 0x05 | 0x08 | 0x12 | 0x14;

/** Every condition kind CallRules accepts, by what it does. */
export const RULE_KIND = {
    /** Argument `index` is one of the values. */
    ONE_OF: 0x00,
    /** Argument `index` is the wallet making the call, or one of the values (none needed). */
    WALLET_OR_ONE_OF: 0x08,
    /** Argument `index`, as an unsigned number, is at most the value. */
    AT_MOST: 0x02,
    /** Argument `index`, as an unsigned number, is at least the value. */
    AT_LEAST: 0x04,
    /** Argument `index`, as an int256, is at most the value. */
    SIGNED_AT_MOST: 0x12,
    /** Argument `index`, as an int256, is at least the value. */
    SIGNED_AT_LEAST: 0x14,
    /** The ETH sent is one of the values. */
    VALUE_ONE_OF: 0x01,
    /** The ETH sent is at most the value. */
    VALUE_AT_MOST: 0x03,
    /** The ETH sent is at least the value. */
    VALUE_AT_LEAST: 0x05,
} as const satisfies Record<string, RuleKind>;

/** One condition line of a rule. `values` are the raw 32-byte words, as unsigned numbers. */
export type RuleLine = {
    kind: RuleKind;
    /** The argument word it reads, at calldata byte `4 + 32 × index`. 0 for a line that reads the ETH sent. */
    index: number;
    values: bigint[];
};

/** A rule read into its parts. The call passes when every line of some group passes. */
export type DecodedRule = {
    /** The function the call must be to. `0xe0e0e0e0` is a plain send: the calldata must be empty. */
    selector: Hex;
    /** One group for a rule without "or" lines. */
    groups: RuleLine[][];
};

/** What {@link validateRule} found: valid, or the byte where reading failed, as `CallRules_InvalidRule(at)` reports it. */
export type RuleValidation = { valid: true } | { valid: false; at: number };

/** The selector a plain-send rule carries: the call must have no calldata. */
export const PLAIN_SEND_SELECTOR: Hex = '0xe0e0e0e0';

const FROM_VALUE = 0x01;
const OR_WALLET = 0x08;
const SIGNED = 0x10;
const OR_LINE = 0x80;
const MAX_GROUPS = 4;
const MAX_CONDITIONS = 16;
const PLAIN_SEND = 0xe0e0e0e0;

/** A checker's code is these 10 bytes, CallRules' address, these 15 bytes, then the rule. */
const POINTER_HEAD: Hex = '0x363d3d373d3d3d363d73';
const POINTER_TAIL: Hex = '0x5af43d82803e903d91602b57fd5bf3';
const POINTER_BYTES = 45;

/**
 * An error for rule bytes CallRules would refuse. `at` is the byte where reading failed, the same
 * as the `at` of the contract's `CallRules_InvalidRule(at)`.
 */
export class InvalidRuleError extends Error {
    /** The byte of the rule where reading it failed. */
    readonly at: number;
    constructor(at: number, reason = 'not in its one written form') {
        super(`Invalid call rule at byte ${at}: ${reason}`);
        this.name = 'InvalidRuleError';
        this.at = at;
    }
}

function ruleBytes(rule: Hex): Uint8Array {
    if (!isHex(rule, { strict: true }) || rule.length % 2 !== 0) {
        throw new TypeError(`A call rule must be hex bytes, got ${String(rule).slice(0, 20)}`);
    }
    return hexToBytes(rule);
}

function word(bytes: Uint8Array, at: number): bigint {
    let w = 0n;
    for (let i = at; i < at + 32; i++) w = (w << 8n) | BigInt(bytes[i]);
    return w;
}

function groupHash(bytes: Uint8Array, start: number, end: number): bigint {
    return BigInt(keccak256(bytes.subarray(start, end)));
}

/**
 * Whether CallRules accepts `rule`: the same checks as the contract's `_requireValid`, in the same
 * order, so an invalid rule reports the same `at` as `CallRules_InvalidRule(at)`. It does not judge
 * what the rule means: "at least 0" next to "at most 5" is valid, and so is a rule no call can pass.
 *
 * @throws TypeError when `rule` is not hex bytes.
 */
export function validateRule(rule: Hex): RuleValidation {
    const b = ruleBytes(rule);
    const n = b.length;
    const invalid = (at: number): RuleValidation => ({ valid: false, at });
    if (n < 7 || n > MAX_RULE_BYTES) return invalid(0);
    const plainSend = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0 === PLAIN_SEND;

    let at = 4;
    let previous = 0;
    let inGroup = 0;
    let conditions = 0;
    let groups = 1;
    let groupStart = 4;
    let previousGroup = 0n;
    while (at < n) {
        if (at + 3 > n) return invalid(at);
        const kind = b[at];
        const index = b[at + 1];
        const count = b[at + 2];

        if (kind === OR_LINE) {
            if (index !== 0 || count !== 0 || inGroup === 0 || ++groups > MAX_GROUPS) return invalid(at);
            const hash = groupHash(b, groupStart, at);
            if (groupStart !== 4 && hash <= previousGroup) return invalid(groupStart);
            previousGroup = hash;
            inGroup = 0;
            at += 3;
            groupStart = at;
            continue;
        }

        const compare = (kind >> 1) & 3;
        const key = (index << 8) | kind;
        if (inGroup !== 0 && key <= previous) return invalid(at);
        previous = key;
        ++inGroup;
        if (++conditions > MAX_CONDITIONS) return invalid(at);

        if (kind > 31 || compare === 3) return invalid(at);
        if (kind & FROM_VALUE) {
            if (index !== 0 || kind & (OR_WALLET | SIGNED)) return invalid(at);
        } else if (plainSend) {
            return invalid(at);
        }
        if (compare === 0) {
            if (kind & SIGNED || (count === 0 && !(kind & OR_WALLET))) return invalid(at);
        } else if (count !== 1 || kind & OR_WALLET) {
            return invalid(at);
        }

        const end = at + 3 + count * 32;
        if (end > n) return invalid(at);
        for (let v = at + 35; v < end; v += 32) {
            if (word(b, v) <= word(b, v - 32)) return invalid(v);
        }
        at = end;
    }
    if (inGroup === 0) return invalid(n - 3);
    if (groupStart !== 4 && groupHash(b, groupStart, n) <= previousGroup) return invalid(groupStart);
    return { valid: true };
}

function requireValid(rule: Hex): void {
    const result = validateRule(rule);
    if (!result.valid) throw new InvalidRuleError(result.at);
}

/**
 * Reads a valid rule into its selector and groups of lines.
 *
 * @throws InvalidRuleError when CallRules would refuse the rule.
 */
export function decodeRule(rule: Hex): DecodedRule {
    requireValid(rule);
    const b = hexToBytes(rule);
    const groups: RuleLine[][] = [[]];
    let at = 4;
    while (at < b.length) {
        const kind = b[at];
        const index = b[at + 1];
        const count = b[at + 2];
        at += 3;
        if (kind === OR_LINE) {
            groups.push([]);
            continue;
        }
        const values: bigint[] = [];
        for (let i = 0; i < count; i++) values.push(word(b, at + i * 32));
        groups[groups.length - 1].push({ kind: kind as RuleKind, index, values });
        at += count * 32;
    }
    return { selector: bytesToHex(b.subarray(0, 4)), groups };
}

/** The runtime code CallRules gives the checker for `rule`: an EIP-1167 pointer to CallRules, then the rule. */
export function ruleCheckerCode(rule: Hex): Hex {
    ruleBytes(rule);
    return concat([POINTER_HEAD, CALL_RULES_ADDRESS, POINTER_TAIL, rule]).toLowerCase() as Hex;
}

/**
 * The rule a checker's code holds, when the code is CallRules' pointer followed by bytes. Null for
 * any other code. This only reads the shape: a checker is a real CallRules rule only when it is also
 * at `predictRuleChecker` of the rule, and the rule is valid. See {@link isRuleChecker}.
 */
export function ruleFromCheckerCode(code: Hex | undefined): Hex | null {
    if (!code || !isHex(code, { strict: true })) return null;
    const lower = code.toLowerCase() as Hex;
    const prefix = concat([POINTER_HEAD, CALL_RULES_ADDRESS, POINTER_TAIL]).toLowerCase();
    if (!lower.startsWith(prefix) || lower.length <= prefix.length) return null;
    return `0x${lower.slice(prefix.length)}` as Hex;
}

/**
 * Where CallRules puts the checker for `rule`, made or not: the same address as
 * `CallRules.predict(rule)`. CREATE2 from CallRules with salt 0 over the clone's init code
 * `61 ‖ uint16(45 + n) ‖ 3d81600a3d39f3 ‖ pointer ‖ rule`.
 *
 * @throws InvalidRuleError when CallRules would refuse the rule, as `predict` reverts.
 */
export function predictRuleChecker(rule: Hex): Address {
    requireValid(rule);
    const initCode = concat([
        '0x61',
        numberToHex(POINTER_BYTES + (rule.length - 2) / 2, { size: 2 }),
        '0x3d81600a3d39f3',
        ruleCheckerCode(rule),
    ]);
    return getContractAddress({ opcode: 'CREATE2', from: CALL_RULES_ADDRESS, salt: zeroHash, bytecode: initCode });
}

/**
 * Whether `checker`, holding `code`, is a CallRules rule, and which. True only when both hold:
 * the code is exactly CallRules' pointer followed by a valid rule, and `checker` is
 * `predictRuleChecker` of that rule. The shape alone proves nothing: anyone can deploy it.
 *
 * @returns The rule, or null when the checker is anything else.
 */
export function isRuleChecker(checker: Address, code: Hex | undefined): Hex | null {
    const rule = ruleFromCheckerCode(code);
    if (!rule || !validateRule(rule).valid) return null;
    return getAddress(checker) === predictRuleChecker(rule) ? rule : null;
}
