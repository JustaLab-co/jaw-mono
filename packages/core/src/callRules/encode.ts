import {
    bytesToHex,
    encodeAbiParameters,
    hexToBigInt,
    isHex,
    keccak256,
    parseAbiItem,
    toFunctionSelector,
    type AbiFunction,
    type AbiParameter,
    type Hex,
} from 'viem';

import { MAX_RULE_BYTES } from '../constants.js';
import { PLAIN_SEND_SELECTOR, RULE_KIND, validateRule, type RuleKind } from './rule.js';

/**
 * A value a condition compares with. With the function's ABI it is encoded as the argument's type:
 * an address, a boolean, a `bytesN` as hex, a number in range. Without one it is the 32-byte word
 * itself: a bigint, or hex read as an unsigned number.
 */
export type RuleValue = bigint | number | boolean | Hex;

/** What a condition reads: an argument, or the ETH sent with the call. */
export type RuleSubject =
    | {
          /**
           * An argument. A name or a dotted path into a struct (`'to'`, `'params.recipient'`, or by
           * position `'0.3'`), which needs the function's ABI, or the number of a 32-byte calldata
           * word, read at byte `4 + 32 × arg`.
           */
          arg: string | number;
          eth?: never;
      }
    | { eth: true; arg?: never };

/** The test a condition makes. Exactly one of these per condition. */
export type RuleTest =
    | { oneOf: readonly RuleValue[] }
    | { isWallet: true; orOneOf?: readonly RuleValue[] }
    | { atMost: bigint | number; signed?: boolean }
    | { atLeast: bigint | number; signed?: boolean };

/** One condition of a rule: what it reads and what it must be. */
export type RuleCondition = RuleSubject & RuleTest;

/** A rule as an intent, for {@link encodeRule}. Give `all` for one group, or `anyOf` for groups joined by "or". */
export type RuleSpec = {
    /**
     * The function the call must be to. A signature (`'transfer(address to, uint256 amount)'`) or an
     * ABI item gives `encodeRule` the argument types, which it needs to enforce the rule-writing
     * requirements. A bare 4-byte selector gives none: the rule is then written as given.
     * `0xe0e0e0e0` is a plain send, a call with no calldata.
     */
    function: string | AbiFunction | Hex;
    /** Every condition must pass. */
    all?: readonly RuleCondition[];
    /** The call passes when every condition of some group passes. At most 4 groups. */
    anyOf?: readonly (readonly RuleCondition[])[];
};

/** `encodeRule` refused a spec, because CallRules would refuse it or it breaks a rule-writing requirement. */
export class InvalidRuleSpecError extends Error {
    constructor(message: string) {
        super(`Call rule: ${message}`);
        this.name = 'InvalidRuleSpecError';
    }
}

const WORD_MAX = (1n << 256n) - 1n;
const INT256_MIN = -(1n << 255n);
const INT256_MAX = (1n << 255n) - 1n;
const MAX_GROUPS = 4;
const MAX_CONDITIONS = 16;
const MAX_VALUES = 255;

/** A 32-byte word of the call's head the rule can read, and the argument type that sits there. */
type Field = {
    word: number;
    type: string;
    path: string;
    /** A field of a struct behind an offset: the offset word and the value it must be pinned to. */
    pin?: { word: number; value: bigint };
};

type Layout = {
    byPath: Map<string, Field>;
    byWord: Map<number, Field>;
    /** Offset words of dynamic arguments, by word. A "one of" on one pins it. */
    offsets: Set<number>;
    payable: boolean;
    /** The function's parameters, to say what a name that reads no field was meant to be. */
    inputs: readonly AbiParameter[];
};

const fail = (message: string): never => {
    throw new InvalidRuleSpecError(message);
};

function isDynamic(param: AbiParameter): boolean {
    const t = param.type;
    if (t === 'bytes' || t === 'string' || t.endsWith('[]')) return true;
    const fixed = /^(.*)\[(\d+)\]$/.exec(t);
    if (fixed) return isDynamic({ ...param, type: fixed[1] } as AbiParameter);
    if (t === 'tuple') return componentsOf(param).some(isDynamic);
    return false;
}

function componentsOf(param: AbiParameter): readonly AbiParameter[] {
    return 'components' in param && param.components ? param.components : [];
}

function staticWords(param: AbiParameter): number {
    const fixed = /^(.*)\[(\d+)\]$/.exec(param.type);
    if (fixed) return Number(fixed[2]) * staticWords({ ...param, type: fixed[1] } as AbiParameter);
    if (param.type === 'tuple') return componentsOf(param).reduce((sum, c) => sum + staticWords(c), 0);
    return 1;
}

/** Records every fixed-size word of a static parameter starting at `word`. */
function addStatic(
    param: AbiParameter,
    word: number,
    path: string[],
    out: Field[],
    pin: Field['pin'] | undefined
): void {
    const fixed = /^(.*)\[(\d+)\]$/.exec(param.type);
    if (fixed) {
        const element = { ...param, type: fixed[1] } as AbiParameter;
        const size = staticWords(element);
        for (let i = 0; i < Number(fixed[2]); i++) addStatic(element, word + i * size, [...path, String(i)], out, pin);
        return;
    }
    if (param.type === 'tuple') {
        let at = word;
        componentsOf(param).forEach((c, i) => {
            addStatic(c, at, [...path, c.name || String(i)], out, pin);
            at += staticWords(c);
        });
        return;
    }
    out.push({ word, type: param.type, path: path.join('.'), ...(pin ? { pin } : {}) });
}

/**
 * Where each argument sits in the call's head. Fixed-size arguments and the fields of all-fixed-size
 * structs are always at one word. A struct with a `bytes`, `string` or array member sits behind an
 * offset word the caller picks; the first such struct's fixed-size fields are at one word only when
 * that offset is the usual one, so they carry a pin. Nothing else behind an offset can be read.
 */
function layoutOf(fn: AbiFunction): Layout {
    const fields: Field[] = [];
    const offsets = new Set<number>();
    const dynamicTuples: Array<{ param: AbiParameter; offsetWord: number; path: string }> = [];
    let head = 0;
    let firstDynamic: number | null = null;
    fn.inputs.forEach((input, i) => {
        const path = input.name || String(i);
        if (isDynamic(input)) {
            offsets.add(head);
            if (firstDynamic === null) {
                firstDynamic = head;
                if (input.type === 'tuple') dynamicTuples.push({ param: input, offsetWord: head, path });
            }
            head += 1;
        } else {
            addStatic(input, head, [path], fields, undefined);
            head += staticWords(input);
        }
    });
    for (const { param, offsetWord, path } of dynamicTuples) {
        const pin = { word: offsetWord, value: BigInt(head * 32) };
        let at = head;
        componentsOf(param).forEach((c, i) => {
            if (!isDynamic(c)) addStatic(c, at, [path, c.name || String(i)], fields, pin);
            at += isDynamic(c) ? 1 : staticWords(c);
        });
    }
    const byPath = new Map<string, Field>();
    const byWord = new Map<number, Field>();
    for (const f of fields) {
        byPath.set(f.path, f);
        byWord.set(f.word, f);
    }
    // Positions work as names too: '0.3' as well as 'params.recipient'.
    fn.inputs.forEach((input, i) => aliasPositions(input, [String(i)], [input.name || String(i)], byPath));
    return { byPath, byWord, offsets, payable: fn.stateMutability === 'payable', inputs: fn.inputs };
}

function aliasPositions(param: AbiParameter, byIndex: string[], byName: string[], byPath: Map<string, Field>): void {
    const named = byPath.get(byName.join('.'));
    if (named) byPath.set(byIndex.join('.'), named);
    const fixed = /^(.*)\[(\d+)\]$/.exec(param.type);
    if (fixed) {
        const element = { ...param, type: fixed[1] } as AbiParameter;
        for (let i = 0; i < Number(fixed[2]); i++)
            aliasPositions(element, [...byIndex, String(i)], [...byName, String(i)], byPath);
        return;
    }
    componentsOf(param).forEach((c, i) =>
        aliasPositions(c, [...byIndex, String(i)], [...byName, c.name || String(i)], byPath)
    );
}

function resolveFunction(fn: RuleSpec['function']): { selector: Hex; abi: AbiFunction | null } {
    if (typeof fn === 'object') {
        if (fn.type !== 'function') fail('function must be an ABI function item');
        return { selector: toFunctionSelector(fn), abi: fn };
    }
    if (typeof fn !== 'string') return fail('function must be a selector, a signature or an ABI item');
    if (/^0x[0-9a-fA-F]{8}$/.test(fn)) return { selector: fn.toLowerCase() as Hex, abi: null };
    let item: unknown;
    try {
        item = parseAbiItem(fn.trim().startsWith('function ') ? fn.trim() : `function ${fn.trim()}`);
    } catch {
        return fail(`can't read the function signature "${fn}"`);
    }
    return { selector: toFunctionSelector(item as AbiFunction), abi: item as AbiFunction };
}

type Line = { kind: RuleKind; index: number; values: bigint[] };

const intBits = (type: string): { signed: boolean; bits: number } | null => {
    const m = /^(u?)int(\d*)$/.exec(type);
    return m ? { signed: m[1] === '', bits: m[2] ? Number(m[2]) : 256 } : null;
};

const toWord = (v: bigint): bigint => (v < 0n ? v + (1n << 256n) : v);

/** A value as the 32-byte word the target reads for `type`. */
function typedWord(type: string, value: RuleValue, where: string): bigint {
    try {
        return hexToBigInt(encodeAbiParameters([{ type }], [typeof value === 'number' ? BigInt(value) : value]));
    } catch {
        return fail(`${where}: ${String(value)} is not a ${type}`);
    }
}

/** A value with no type to go by: the word itself. */
function rawWord(value: RuleValue, where: string): bigint {
    if (typeof value === 'boolean') return value ? 1n : 0n;
    if (typeof value === 'string') {
        if (!isHex(value, { strict: true }) || value.length > 66) fail(`${where}: ${value} is not a 32-byte word`);
        return value === '0x' ? 0n : hexToBigInt(value);
    }
    const v = BigInt(value);
    if (v < INT256_MIN || v > WORD_MAX) fail(`${where}: ${v} does not fit a 32-byte word`);
    return toWord(v);
}

type Test =
    | { op: 'oneOf'; values: readonly RuleValue[] }
    | { op: 'wallet'; values: readonly RuleValue[] }
    | { op: 'atMost' | 'atLeast'; bound: bigint; signed: boolean | undefined };

function testOf(c: RuleCondition, where: string): Test {
    const tests = (['oneOf', 'isWallet', 'atMost', 'atLeast'] as const).filter(
        (k) => (c as Record<string, unknown>)[k] !== undefined
    );
    if (tests.length !== 1) fail(`${where} must have exactly one of oneOf, isWallet, atMost or atLeast`);
    const t = c as Record<string, unknown>;
    if (tests[0] === 'oneOf') {
        if (!Array.isArray(t.oneOf) || t.oneOf.length === 0) fail(`${where}: oneOf needs at least one value`);
        return { op: 'oneOf', values: t.oneOf as RuleValue[] };
    }
    if (tests[0] === 'isWallet') {
        if (t.isWallet !== true) fail(`${where}: isWallet must be true`);
        return { op: 'wallet', values: (t.orOneOf as RuleValue[] | undefined) ?? [] };
    }
    const raw = t[tests[0]];
    if (typeof raw !== 'bigint' && !(typeof raw === 'number' && Number.isSafeInteger(raw)))
        fail(`${where}: ${tests[0]} must be a bigint or a safe integer`);
    return { op: tests[0], bound: BigInt(raw as bigint | number), signed: t.signed as boolean | undefined };
}

/** The lines one condition writes, before merging, plus the lines its type requires next to it. */
function linesOf(c: RuleCondition, where: string, layout: Layout | null, plainSend: boolean): Line[] {
    const test = testOf(c, where);
    const hasArg = c.arg !== undefined;
    if (hasArg === (c.eth === true)) fail(`${where} must read either an arg or the eth sent`);

    if (c.eth === true) {
        if (test.op === 'wallet') return fail(`${where}: the ETH sent is never the wallet`);
        if (test.op === 'oneOf') {
            return [{ kind: RULE_KIND.VALUE_ONE_OF, index: 0, values: test.values.map((v) => ethWord(v, where)) }];
        }
        if (test.signed) fail(`${where}: the ETH sent is never negative, so it has no signed bound`);
        const kind = test.op === 'atMost' ? RULE_KIND.VALUE_AT_MOST : RULE_KIND.VALUE_AT_LEAST;
        return [{ kind, index: 0, values: [ethWord(test.bound, where)] }];
    }

    if (plainSend) fail(`${where}: a plain send has no calldata, so a rule on it reads only the eth sent`);
    const field = fieldOf(c.arg as string | number, where, layout, test.op === 'oneOf');
    const index = field ? field.word : (c.arg as number);
    const pins: Line[] = field?.pin
        ? [{ kind: RULE_KIND.ONE_OF, index: field.pin.word, values: [field.pin.value] }]
        : [];

    if (test.op === 'oneOf' || test.op === 'wallet') {
        if (test.op === 'wallet' && field && field.type !== 'address')
            fail(`${where}: only an address can be the wallet, and ${field.path} is a ${field.type}`);
        const values = test.values.map((v) => (field ? typedWord(field.type, v, where) : rawWord(v, where)));
        const kind = test.op === 'wallet' ? RULE_KIND.WALLET_OR_ONE_OF : RULE_KIND.ONE_OF;
        return [{ kind, index, values }, ...pins];
    }

    // A bound. Signed or not comes from the argument's type when there is one, never from the caller.
    const typed = field ? { field, int: intBits(field.type) } : null;
    if (typed && !typed.int)
        fail(`${where}: ${typed.field.path} is a ${typed.field.type}, not a number, so it has no bound`);
    const int = typed?.int ?? null;
    const signed = int ? int.signed : test.signed === true;
    if (typed && int && test.signed !== undefined && test.signed !== int.signed) {
        fail(
            `${where}: ${typed.field.path} is a ${typed.field.type}, so its bound is ${int.signed ? 'signed' : 'unsigned'}`
        );
    }
    if (!signed && test.bound < 0n) fail(`${where}: a negative bound needs a signed argument`);
    const value = typed && int ? typedWord(typed.field.type, test.bound, where) : rawWord(test.bound, where);
    if (signed && !int && (test.bound < INT256_MIN || test.bound > INT256_MAX))
        fail(`${where}: ${test.bound} does not fit an int256`);
    const atMost = test.op === 'atMost';
    const kind = signed
        ? atMost
            ? RULE_KIND.SIGNED_AT_MOST
            : RULE_KIND.SIGNED_AT_LEAST
        : atMost
          ? RULE_KIND.AT_MOST
          : RULE_KIND.AT_LEAST;
    const lines: Line[] = [{ kind, index, values: [value] }, ...pins];

    // A target that doesn't check the high bits of a narrow argument reads only its low bits, so
    // junk above them would pass a one-sided bound. Close the other side at the type's limit.
    if (int && int.bits < 256) {
        if (!signed && !atMost) {
            lines.push({ kind: RULE_KIND.AT_MOST, index, values: [(1n << BigInt(int.bits)) - 1n] });
        }
        if (signed) {
            const limit = atMost ? -(1n << BigInt(int.bits - 1)) : (1n << BigInt(int.bits - 1)) - 1n;
            lines.push({
                kind: atMost ? RULE_KIND.SIGNED_AT_LEAST : RULE_KIND.SIGNED_AT_MOST,
                index,
                values: [toWord(limit)],
            });
        }
    }
    return lines;
}

function ethWord(v: RuleValue, where: string): bigint {
    if (typeof v === 'boolean' || (typeof v === 'string' && !isHex(v, { strict: true })))
        fail(`${where}: an ETH amount must be a number`);
    const w = typeof v === 'string' ? hexToBigInt(v as Hex) : BigInt(v as bigint | number);
    if (w < 0n || w > WORD_MAX) fail(`${where}: ${w} is not an ETH amount`);
    return w;
}

/** The argument a condition reads, checked to be at a fixed place in the call. Null when there is no ABI. */
function fieldOf(arg: string | number, where: string, layout: Layout | null, oneOf: boolean): Field | null {
    if (!layout) {
        if (typeof arg !== 'number') return fail(`${where}: reading "${arg}" by name needs the function's ABI`);
        if (!Number.isInteger(arg) || arg < 0 || arg > 255) fail(`${where}: arg ${arg} is not a word 0 to 255`);
        return null;
    }
    if (typeof arg === 'number') {
        if (!Number.isInteger(arg) || arg < 0 || arg > 255) fail(`${where}: arg ${arg} is not a word 0 to 255`);
        const field = layout.byWord.get(arg);
        if (field) return field;
        // An offset word may be pinned to the value it must hold, and nothing else.
        if (layout.offsets.has(arg) && oneOf) return { word: arg, type: 'uint256', path: `word ${arg}` };
        return fail(`${where}: word ${arg} is not a fixed-size argument, so a rule can't read it safely`);
    }
    const field = layout.byPath.get(arg);
    if (!field) {
        const missing = missingSegment(layout.inputs, arg);
        if (missing) return fail(`${where}: ${missing}`);
        return fail(
            `${where}: "${arg}" is not a fixed-size argument or a field of a struct a rule can read; values behind an offset can't be checked`
        );
    }
    // A line holds its word in one byte. Past 255 it would wrap and read some other argument.
    if (field.word > 255 || (field.pin && field.pin.word > 255)) {
        return fail(`${where}: "${arg}" is word ${field.word}, past the 255 words a rule can read`);
    }
    return field;
}

/**
 * Why a name or position path names no parameter of the function, or null when it names one,
 * readable or not. A signature written without argument names, as a permission's
 * `functionSignature` is, has only positions, so that is said along with how to fix it.
 */
function missingSegment(inputs: readonly AbiParameter[], path: string): string | null {
    let params: readonly AbiParameter[] = inputs;
    let current: AbiParameter | null = null;
    let at = '';
    for (const segment of path.split('.')) {
        const array = current && /^(.*)\[(\d*)\]$/.exec(current.type);
        if (current && array) {
            if (!/^\d+$/.test(segment) || (array[2] !== '' && Number(segment) >= Number(array[2]))) {
                return `"${path}": ${at} is an array, and "${segment}" is not an element of it`;
            }
            current = { ...current, type: array[1] } as AbiParameter;
            at = `${at}.${segment}`;
            continue;
        }
        if (current) params = componentsOf(current);
        const found = params.find((p, i) => p.name === segment || String(i) === segment);
        if (!found) {
            const names = params.map((p) => p.name).filter((name): name is string => !!name);
            const where = current ? `${at} has no field named "${segment}"` : `no argument named "${segment}"`;
            if (names.length === 0) {
                return `${where}: the signature names none of ${current ? 'its fields' : 'the arguments'}. Name them, as in transfer(address to, uint256 amount), or use a position, as in arg: 0`;
            }
            return `${where}; ${current ? 'its fields' : 'the arguments'} are ${names.join(', ')}`;
        }
        current = found;
        at = at ? `${at}.${segment}` : segment;
    }
    return null;
}

/** Lines that read the same word the same way must all pass, so they merge into one. */
function mergeGroup(lines: Line[], where: string): Line[] {
    const byKey = new Map<number, Line>();
    for (const line of lines) {
        const key = (line.index << 8) | line.kind;
        const values = [...new Set(line.values)];
        const seen = byKey.get(key);
        if (!seen) {
            byKey.set(key, { ...line, values });
            continue;
        }
        const compare = (line.kind >> 1) & 3;
        const signed = (line.kind & 0x10) !== 0;
        const asNumber = (w: bigint) => (signed && w > INT256_MAX ? w - (1n << 256n) : w);
        if (compare === 0) {
            // One of both lists, or for the wallet kind: the wallet, or one of both lists.
            seen.values = seen.values.filter((v) => values.includes(v));
            if (seen.values.length === 0 && line.kind !== RULE_KIND.WALLET_OR_ONE_OF) {
                fail(`${where}: no value can pass both "one of" lists on the same ${describe(line)}`);
            }
        } else {
            const [a, b] = [seen.values[0], values[0]];
            const pickLower = compare === 1;
            seen.values = [asNumber(a) <= asNumber(b) === pickLower ? a : b];
        }
    }
    const merged = [...byKey.values()].sort((x, y) => ((x.index << 8) | x.kind) - ((y.index << 8) | y.kind));

    // A floor above a ceiling on the same word lets nothing through.
    for (const line of merged) {
        if (line.kind !== RULE_KIND.AT_LEAST && line.kind !== RULE_KIND.SIGNED_AT_LEAST && line.kind !== 0x05) continue;
        const ceilingKind = line.kind - 2;
        const ceiling = merged.find((l) => l.index === line.index && l.kind === ceilingKind);
        if (!ceiling) continue;
        const signed = (line.kind & 0x10) !== 0;
        const n = (w: bigint) => (signed && w > INT256_MAX ? w - (1n << 256n) : w);
        if (n(line.values[0]) > n(ceiling.values[0])) {
            fail(`${where}: no value can pass "at least" above "at most" on the same ${describe(line)}`);
        }
    }
    for (const line of merged) {
        if (line.values.length > MAX_VALUES) fail(`${where}: a "one of" list holds at most ${MAX_VALUES} values`);
        line.values.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
    return merged;
}

const describe = (line: Line) => (line.kind & 0x01 ? 'ETH value' : `word ${line.index}`);

function groupBytes(lines: Line[]): Uint8Array {
    const size = lines.reduce((sum, l) => sum + 3 + 32 * l.values.length, 0);
    const out = new Uint8Array(size);
    let at = 0;
    for (const l of lines) {
        out[at] = l.kind;
        out[at + 1] = l.index;
        out[at + 2] = l.values.length;
        at += 3;
        for (const v of l.values) {
            for (let i = 31; i >= 0; i--) out[at + 31 - i] = Number((v >> BigInt(i * 8)) & 0xffn);
            at += 32;
        }
    }
    return out;
}

/**
 * A rule's bytes from its intent, always in the smallest form, so wallets with the same intent
 * share one checker. Lines, values and groups are sorted, repeats dropped, and two lines that read
 * one word the same way merged. The same intent written in any order gives the same bytes.
 *
 * Given the function's ABI (a signature or an ABI item, not a bare selector), it also enforces the
 * rule-writing requirements of CallRules' security model:
 * - lines only on head words: fixed-size arguments, and fields of all-fixed-size structs; a field of
 *   the first struct with a dynamic member is read only with its offset word pinned, which is added;
 * - signed kinds for `intN` and unsigned for `uintN`, from the ABI type, never from `signed`;
 * - an "at least" on a `uintN` (N < 256) gets "at most" the type's max;
 * - a one-sided bound on an `intN` (N < 256) gets the other side at the type's limit;
 * - every group of a rule on a payable function needs an ETH condition.
 *
 * @throws InvalidRuleSpecError when CallRules would refuse the result or a requirement is broken.
 */
export function encodeRule(spec: RuleSpec): Hex {
    if ((spec.all === undefined) === (spec.anyOf === undefined)) fail('give exactly one of all or anyOf');
    const { selector, abi } = resolveFunction(spec.function);
    const plainSend = selector === PLAIN_SEND_SELECTOR;
    if (plainSend && abi) fail('a plain send is written with the selector 0xe0e0e0e0, not a signature');
    const layout = abi ? layoutOf(abi) : null;

    const specGroups = spec.all !== undefined ? [spec.all] : (spec.anyOf ?? []);
    if (specGroups.length === 0) fail('anyOf needs at least one group');

    const encoded = new Map<string, Uint8Array>();
    let conditions = 0;
    specGroups.forEach((group, g) => {
        if (group.length === 0) fail(`group ${g} has no conditions; a rule needs at least one`);
        const where = (i: number) => (specGroups.length > 1 ? `group ${g}, condition ${i}` : `condition ${i}`);
        const lines = mergeGroup(
            group.flatMap((c, i) => linesOf(c, where(i), layout, plainSend)),
            specGroups.length > 1 ? `group ${g}` : 'the rule'
        );
        if (layout?.payable && !lines.some((l) => l.kind & 0x01)) {
            fail(
                `${specGroups.length > 1 ? `group ${g}` : 'the rule'} is on a payable function with no ETH condition, so it would allow any ETH`
            );
        }
        const bytes = groupBytes(lines);
        const hex = bytesToHex(bytes);
        if (!encoded.has(hex)) {
            encoded.set(hex, bytes);
            conditions += lines.length;
        }
    });
    if (encoded.size > MAX_GROUPS) fail(`a rule has at most ${MAX_GROUPS} groups`);
    if (conditions > MAX_CONDITIONS) fail(`a rule has at most ${MAX_CONDITIONS} conditions, including added ones`);

    const groups = [...encoded.values()].sort((a, b) => {
        const [x, y] = [BigInt(keccak256(a)), BigInt(keccak256(b))];
        return x < y ? -1 : x > y ? 1 : 0;
    });
    const parts: Hex[] = [selector];
    groups.forEach((group, i) => {
        if (i > 0) parts.push('0x800000');
        parts.push(bytesToHex(group));
    });
    const rule = `0x${parts.map((p) => p.slice(2)).join('')}` as Hex;
    if ((rule.length - 2) / 2 > MAX_RULE_BYTES) fail(`the rule is over ${MAX_RULE_BYTES} bytes`);

    const check = validateRule(rule);
    if (!check.valid) fail(`CallRules would refuse the result at byte ${check.at}`);
    return rule;
}
