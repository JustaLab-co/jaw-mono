import {
  formatEther,
  formatUnits,
  getAddress,
  parseAbi,
  parseAbiItem,
  toFunctionSelector,
  type AbiFunction,
  type AbiParameter,
  type Address,
} from 'viem';
import { ANY_FN_SEL, ANY_TARGET, PLAIN_SEND_SELECTOR, RULE_KIND, type DecodedRule, type RuleLine } from '@jaw.id/core';

import { groupNumber } from './displayFormat';

/** A piece of a rule's sentence: text, an address the screen draws as one, or the granting wallet. */
export type RulePart = string | { address: Address } | { wallet: true };

/** One condition in words, such as "To must be 0x…1a4d". */
export type RuleSentence = RulePart[];

/**
 * How the grant screen states a CallRules rule.
 * - `rule`: what the contract enforces, in words. One group, or several of which a call passes any
 *   one ("Either … or …"). `warnings` are the ways the rule allows more than its words suggest.
 * - `blocks`: a rule that can never pass a call to the function it guards.
 * - `custom`: a rule whose effect the screen can't state truthfully, shown as a custom check.
 */
export type RuleText =
  | {
      tone: 'rule';
      groups: RuleSentence[][];
      warnings: string[];
      /** What the rule means for this permission that is worth knowing but is no risk, in a muted line. */
      notes: string[];
      /** On an entry for any function: the one function the rule passes, which the entry is narrowed to. */
      narrowsTo?: string;
    }
  | { tone: 'blocks'; reason: string }
  | { tone: 'custom' };

/** An ERC-7730 descriptor's format for the function: its named signature and the labels it gives fields. */
export interface CallDescriptor {
  formatKey: string;
  fields: ReadonlyArray<{ path?: string; label?: string }>;
}

/** The call a rule guards, as the grant names it. */
export interface RuleCall {
  target?: string;
  selector?: string;
  /** The dapp's own signature. Its types are bound to the selector; its parameter names are not. */
  signature?: string;
  /** The clear-signing descriptor's format for the rule's function, when the registry has one. */
  descriptor?: CallDescriptor;
}

export interface RuleContext {
  call: RuleCall;
  /** The target token's units, for an ERC-20 amount. */
  token?: { decimals: number; symbol: string };
  nativeSymbol: string;
  chainId?: number;
  /**
   * The permission's spend limit on the native coin as the screen shows it, such as "0.01 ETH per
   * day", or null when it has none. The permission manager charges the ETH every call sends to that
   * limit, and refuses ETH a permission has no limit for, so it bounds what a rule leaves open.
   * Left out when the host doesn't say, and then nothing is assumed to bound the ETH sent.
   */
  nativeSpendLimit?: string | null;
  /**
   * The permission's spend limits on ERC-20s, one entry per token, with its decimals when known.
   * The permission manager charges what a transfer, approve or increaseAllowance moves to the
   * token's limit and refuses a token with none, so on an entry for any contract these are the only
   * tokens an amount bound can apply to. Left out when the host doesn't say.
   */
  erc20Spends?: ReadonlyArray<{ symbol: string; decimals: number | null }>;
}

/**
 * The ERC-20 functions whose amount the permission manager always charges to the token's spend
 * limit (JustaPermissionManager `execute`), refusing a token with none. transferFrom is charged only
 * when it takes from the account, so it is not here.
 */
const SPEND_CHARGED = new Set(
  ['transfer(address,uint256)', 'approve(address,uint256)', 'increaseAllowance(address,uint256)'].map((signature) =>
    toFunctionSelector(`function ${signature}`).toLowerCase()
  )
);

/** The ERC-20 functions with the standard's own parameter names, keyed by selector. */
const ERC20 = new Map(
  parseAbi([
    'function transfer(address to, uint256 amount)',
    'function approve(address spender, uint256 amount)',
    'function transferFrom(address from, address to, uint256 amount)',
    'function increaseAllowance(address spender, uint256 amount)',
    'function decreaseAllowance(address spender, uint256 amount)',
  ]).map((item) => [toFunctionSelector(item).toLowerCase(), item as AbiFunction])
);

/**
 * ERC-20 functions whose selector ERC-721 shares: approve(address,uint256) and
 * transferFrom(address,address,uint256), where the third word is a tokenId. On these the
 * standard's names and units are used only once the target is known to be an ERC-20.
 */
const SHARED_WITH_ERC721 = new Set(
  ['approve(address,uint256)', 'transferFrom(address,address,uint256)'].map((signature) =>
    toFunctionSelector(`function ${signature}`).toLowerCase()
  )
);

/** Whether `selector` is one of the ERC-20 functions, so the call's target is the token it moves. */
export function isErc20Function(selector: string): boolean {
  return ERC20.has(selector.toLowerCase());
}

/**
 * Functions that take ETH, by selector, for the "any ETH" warning: a signature doesn't say whether
 * its function is payable. WETH's deposit, and the swap entry points of the Uniswap routers.
 */
const PAYABLE = new Set(
  [
    'deposit()',
    'exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))',
    'exactInput((bytes,address,uint256,uint256))',
    'exactOutputSingle((address,address,uint24,address,uint256,uint256,uint160))',
    'exactOutput((bytes,address,uint256,uint256))',
    'multicall(uint256,bytes[])',
    'multicall(bytes[])',
    'execute(bytes,bytes[],uint256)',
    'execute(bytes,bytes[])',
  ].map((signature) => toFunctionSelector(`function ${signature}`).toLowerCase())
);

/**
 * Chains whose native coin also moves through an ERC-20 contract, which an ETH line doesn't see:
 * Polygon and Amoy (POL), Celo, Alfajores and Celo Sepolia (CELO), Arc and Arc testnet (USDC).
 */
const NATIVE_AS_ERC20: Record<number, string> = {
  137: 'Polygon',
  80002: 'Polygon Amoy',
  42220: 'Celo',
  44787: 'Celo Alfajores',
  11142220: 'Celo Sepolia',
  5042: 'Arc',
  5042002: 'Arc testnet',
};

/** A word a rule can read: a value, or the offset of a value of variable size. */
interface Slot {
  type: string;
  /** Parameter names from the top-level argument down; '' where the signature gives none. */
  names: string[];
  /** Positions from the top-level argument down, 0-based. Array elements count as positions. */
  positions: number[];
  /** The word holds an offset to a variable-size value, not a value. */
  offset?: boolean;
  /** A field of the struct behind the first offset: right only while that offset word is `value`. */
  pin?: { word: number; value: bigint };
}

const isDynamic = (param: AbiParameter): boolean => {
  const { type } = param;
  if (type === 'string' || type === 'bytes' || type.endsWith('[]')) return true;
  const fixed = /^(.*)\[(\d+)\]$/.exec(type);
  if (fixed) return isDynamic({ ...param, type: fixed[1] } as AbiParameter);
  if (type === 'tuple') return componentsOf(param).some(isDynamic);
  return false;
};

const componentsOf = (param: AbiParameter): readonly AbiParameter[] =>
  (param as { components?: readonly AbiParameter[] }).components ?? [];

const staticWords = (param: AbiParameter): number => {
  const fixed = /^(.*)\[(\d+)\]$/.exec(param.type);
  if (fixed) return Number(fixed[2]) * staticWords({ ...param, type: fixed[1] } as AbiParameter);
  if (param.type === 'tuple') return componentsOf(param).reduce((sum, c) => sum + staticWords(c), 0);
  return 1;
};

function addStatic(
  param: AbiParameter,
  at: number,
  names: string[],
  positions: number[],
  slots: Map<number, Slot>,
  pin: Slot['pin']
): void {
  const fixed = /^(.*)\[(\d+)\]$/.exec(param.type);
  if (fixed) {
    const element = { ...param, type: fixed[1] } as AbiParameter;
    const size = staticWords(element);
    for (let i = 0; i < Number(fixed[2]); i++)
      addStatic(element, at + i * size, [...names, `[${i}]`], [...positions, i], slots, pin);
    return;
  }
  if (param.type === 'tuple') {
    let word = at;
    componentsOf(param).forEach((c, i) => {
      addStatic(c, word, [...names, c.name ?? ''], [...positions, i], slots, pin);
      word += staticWords(c);
    });
    return;
  }
  slots.set(at, { type: param.type, names, positions, ...(pin ? { pin } : {}) });
}

/**
 * The words of calldata a rule can read, as `encodeRule` in @jaw.id/core lays them out: fixed-size
 * arguments inline, one offset word for each variable-size one, and the fixed-size fields of the
 * first variable-size argument when it is a struct, which sit right after the head while its
 * offset word says so. Anything else lies behind an offset, where no rule can be stated truthfully.
 */
function layoutOf(fn: AbiFunction): Map<number, Slot> {
  const slots = new Map<number, Slot>();
  let head = 0;
  let first: { param: AbiParameter; word: number; names: string[]; positions: number[] } | null = null;
  fn.inputs.forEach((input, i) => {
    const names = [input.name ?? ''];
    if (isDynamic(input)) {
      slots.set(head, { type: input.type, names, positions: [i], offset: true });
      if (first === null) first = { param: input, word: head, names, positions: [i] };
      head += 1;
    } else {
      addStatic(input, head, names, [i], slots, undefined);
      head += staticWords(input);
    }
  });
  const tuple = first as { param: AbiParameter; word: number; names: string[]; positions: number[] } | null;
  if (tuple && tuple.param.type === 'tuple') {
    const pin = { word: tuple.word, value: BigInt(head * 32) };
    let at = head;
    componentsOf(tuple.param).forEach((c, i) => {
      if (!isDynamic(c)) addStatic(c, at, [...tuple.names, c.name ?? ''], [...tuple.positions, i], slots, pin);
      at += isDynamic(c) ? 1 : staticWords(c);
    });
  }
  return slots;
}

function parseSignature(signature: string | undefined): AbiFunction | null {
  if (!signature) return null;
  try {
    const item = parseAbiItem(`function ${signature.replace(/^function\s+/, '')}`);
    return item.type === 'function' ? item : null;
  } catch {
    return null;
  }
}

const selectorOfSignature = (signature: string | undefined): string | undefined => {
  const item = parseSignature(signature);
  return item ? toFunctionSelector(item).toLowerCase() : undefined;
};

/** The name a reader knows the value by: its own field name, with any array index after it. */
function nameOf(names: string[]): string | null {
  if (names.some((part) => part === '')) return null;
  let name = '';
  for (const part of names) name = part.startsWith('[') ? `${name}${part}` : part;
  return name || null;
}

/** "argument 2" for a top-level one, "argument 2, field 3" or "argument 1, item 4" below it. */
function positionLabel(slot: Slot): string {
  const [top, ...rest] = slot.positions;
  const below = rest.map((p, i) => (slot.names[i + 1]?.startsWith('[') ? `item ${p + 1}` : `field ${p + 1}`));
  return [`argument ${top + 1}`, ...below].join(', ');
}

const descriptorPath = (path: string | undefined) => path?.replace(/^#\./, '');

/** The function a rule's words are read against, with the source that names its arguments. */
interface Reader {
  slots: Map<number, Slot>;
  label: (word: number, slot: Slot) => string;
  /**
   * The top-level argument that is an ERC-20 amount, which counts the target token: set by the
   * function's selector and the argument's position, whichever source named it.
   */
  amountPosition?: number;
}

/**
 * The layout of the rule's function and how to name its arguments, from sources the dapp doesn't
 * control first: the contract's clear-signing descriptor, then the ERC-20 standard. The dapp's own
 * signature (or the one looked up for its selector) has its types bound to the selector, so it
 * lays out the words too, but a name it gives is shown as the app's. Null when nothing says what
 * the function's arguments are, or what does names another function.
 *
 * `erc20Known` says the target is known to be an ERC-20. Without it, a selector ERC-721 shares
 * isn't read as the ERC-20 function: its last argument may be a tokenId, not an amount.
 */
function readerFor(selector: string, call: RuleCall, erc20Known: boolean): Reader | null {
  const bound = (item: AbiFunction | null) =>
    item && toFunctionSelector(item).toLowerCase() === selector ? item : null;
  const descriptor = call.descriptor ? bound(parseSignature(call.descriptor.formatKey)) : null;
  const erc20 = (SHARED_WITH_ERC721.has(selector) && !erc20Known ? null : ERC20.get(selector)) ?? null;
  const own = bound(parseSignature(call.signature));
  const fn = descriptor ?? erc20 ?? own;
  if (!fn) return null;
  const slots = layoutOf(fn);
  const amountPosition = erc20?.inputs.findIndex((input) => input.name === 'amount');
  return {
    slots,
    ...(amountPosition !== undefined && amountPosition >= 0 && { amountPosition }),
    label: (_word, slot) => {
      if (fn === descriptor && call.descriptor) {
        const joined = slot.names.join('.');
        const field = call.descriptor.fields.find((f) => descriptorPath(f.path) === joined && f.label);
        if (field?.label) return field.label;
      }
      const name = fn === own ? null : nameOf(slot.names);
      if (name) return name;
      const ownName = nameOf(slot.names);
      return ownName ? `${positionLabel(slot)} (the app calls it “${ownName}”)` : positionLabel(slot);
    },
  };
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A signed number with a real minus sign and grouped digits. */
const signedNumber = (value: bigint) =>
  value < 0n ? `−${groupNumber((-value).toString())}` : groupNumber(value.toString());

const TWO_255 = 2n ** 255n;
const asSigned = (word: bigint) => (word >= TWO_255 ? word - 2n ** 256n : word);
const bitsOf = (type: string, prefix: 'uint' | 'int') => {
  const match = new RegExp(`^${prefix}(\\d*)$`).exec(type);
  return match ? Number(match[1] || 256) : null;
};

/**
 * One allowed word as its argument's type reads it, or null when no valid argument of that type
 * is encoded as that word, so it can never match.
 */
function valueOf(word: bigint, type: string, amount: (value: bigint) => string): RulePart | null {
  if (type === 'address')
    return word < 2n ** 160n ? { address: getAddress(`0x${word.toString(16).padStart(40, '0')}`) } : null;
  const uint = bitsOf(type, 'uint');
  if (uint !== null) return word < 2n ** BigInt(uint) ? amount(word) : null;
  const int = bitsOf(type, 'int');
  if (int !== null) {
    const signed = asSigned(word);
    const limit = 2n ** BigInt(int - 1);
    return signed >= -limit && signed < limit ? signedNumber(signed) : null;
  }
  if (type === 'bool') return word === 0n ? 'false' : word === 1n ? 'true' : null;
  const bytes = /^bytes(\d+)$/.exec(type);
  const hex = `0x${word.toString(16).padStart(64, '0')}`;
  if (bytes) {
    const size = Number(bytes[1]);
    return /^0*$/.test(hex.slice(2 + size * 2)) ? hex.slice(0, 2 + size * 2) : null;
  }
  return hex;
}

/** A list of values: "A", "one of A, B". */
function oneOfParts(values: RulePart[]): RulePart[] {
  const list = values.flatMap((value, i) => (i === 0 ? [value] : [', ', value]));
  return values.length > 1 ? ['one of ', ...list] : list;
}

/** The lines of one group that read the same word, by kind. */
type Lines = Partial<Record<number, bigint[]>>;

const within = (value: bigint, lo: bigint | undefined, hi: bigint | undefined) =>
  (lo === undefined || value >= lo) && (hi === undefined || value <= hi);

/** A group in words, or null when no call can pass it. Throws `CUSTOM` when it can't be stated. */
const CUSTOM = Symbol('custom');

function describeGroup(
  group: RuleLine[],
  selector: string,
  reader: Reader | null,
  context: RuleContext,
  warnings: Set<string>,
  notes: Set<string>
): RuleSentence[] | null {
  const byWord = new Map<number, Lines>();
  const eth: Lines = {};
  for (const line of group) {
    if (
      line.kind === RULE_KIND.VALUE_ONE_OF ||
      line.kind === RULE_KIND.VALUE_AT_MOST ||
      line.kind === RULE_KIND.VALUE_AT_LEAST
    ) {
      eth[line.kind] = line.values;
    } else {
      const lines = byWord.get(line.index) ?? {};
      lines[line.kind] = line.values;
      byWord.set(line.index, lines);
    }
  }

  const sentences: RuleSentence[] = [];
  if (selector === PLAIN_SEND_SELECTOR.toLowerCase()) sentences.push(['No calldata: a plain transfer']);

  for (const [word, lines] of [...byWord].sort(([a], [b]) => a - b)) {
    // Nothing says what this function's arguments are, so no word of it can be named.
    if (!reader) throw CUSTOM;
    const slot = reader.slots.get(word);
    if (!slot) throw CUSTOM; // behind an offset, or past the arguments
    if (slot.offset) {
      // A "one of" pinning the struct after it in place is how its fields are read: not a condition.
      const pinned = [...reader.slots.values()].some((s) => s.pin?.word === word);
      const only = Object.keys(lines).map(Number);
      const values = lines[RULE_KIND.ONE_OF];
      if (pinned && only.length === 1 && values?.length === 1) continue;
      throw CUSTOM;
    }
    if (slot.pin) {
      const pinLine = byWord.get(slot.pin.word)?.[RULE_KIND.ONE_OF];
      if (!(pinLine?.length === 1 && pinLine[0] === slot.pin.value)) {
        warnings.add(
          `${capitalize(reader.label(word, slot))} is read from a struct the rule doesn't pin in place, so the call can move it and the check reads something else`
        );
      }
    }

    const label = reader.label(word, slot);
    const tokenAmount = slot.positions.length === 1 && slot.positions[0] === reader.amountPosition;
    const amount = (value: bigint) =>
      tokenAmount
        ? context.token
          ? `${groupNumber(formatUnits(value, context.token.decimals))} ${context.token.symbol}`
          : `${groupNumber(value.toString())} base units`
        : groupNumber(value.toString());
    const uintBits = bitsOf(slot.type, 'uint');
    const intBits = bitsOf(slot.type, 'int');

    const atMost = lines[RULE_KIND.AT_MOST]?.[0];
    const atLeast = lines[RULE_KIND.AT_LEAST]?.[0];
    const sAtMost = lines[RULE_KIND.SIGNED_AT_MOST]?.[0];
    const sAtLeast = lines[RULE_KIND.SIGNED_AT_LEAST]?.[0];
    const sHi = sAtMost === undefined ? undefined : asSigned(sAtMost);
    const sLo = sAtLeast === undefined ? undefined : asSigned(sAtLeast);
    if (atLeast !== undefined && atMost !== undefined && atLeast > atMost) return null;
    if (sLo !== undefined && sHi !== undefined && sLo > sHi) return null;

    // An exact "one of" is matched on the whole word, so only its values pass, and of those only
    // the ones the bounds leave.
    const passing = (values: readonly bigint[]) =>
      values.filter((v) => within(v, atLeast, atMost) && within(asSigned(v), sLo, sHi));
    const listedOneOf = lines[RULE_KIND.ONE_OF];
    const oneOf = listedOneOf && passing(listedOneOf);
    const onlyOneOf = (fits: (value: bigint) => boolean) => oneOf !== undefined && oneOf.every(fits);

    // Compared as signed, a word of 2^255 and above is negative. It passes only when nothing refuses
    // a negative: no signed floor, or one below zero, and no unsigned cap or "one of" under 2^255.
    if (
      (sAtMost !== undefined || sAtLeast !== undefined) &&
      uintBits !== null &&
      (sLo === undefined || sLo < 0n) &&
      !(atMost !== undefined && atMost < TWO_255) &&
      !onlyOneOf((value) => value < TWO_255)
    ) {
      warnings.add(
        `${capitalize(label)} is unsigned, but the rule compares it as signed, so values of 2^255 and above pass`
      );
    }
    if ((atMost !== undefined || atLeast !== undefined) && intBits !== null) {
      warnings.add(
        `${capitalize(label)} is signed, but the rule compares it as unsigned, so negative values read as huge numbers`
      );
    }
    // A signed floor of zero or more is a floor too: it refuses the words of 2^255 and above, which
    // read as negative, but lets through every word from past the type up to 2^255. A signed cap
    // under the type's limit closes that gap only when such a floor already refuses the rest.
    const uintLimit = uintBits !== null ? 2n ** BigInt(uintBits) : undefined;
    const signedFloor = sLo !== undefined && sLo >= 0n;
    if (
      uintBits !== null &&
      uintLimit !== undefined &&
      uintBits < 256 &&
      (atLeast !== undefined || signedFloor) &&
      !(atMost !== undefined && atMost < uintLimit) &&
      !(signedFloor && sHi !== undefined && sHi < uintLimit) &&
      !onlyOneOf((value) => value < uintLimit)
    ) {
      warnings.add(
        `${capitalize(label)} is a uint${uintBits} with a floor and no cap at its type's limit, so a word past uint${uintBits} passes`
      );
    }
    if (
      intBits !== null &&
      intBits < 256 &&
      (sAtMost === undefined) !== (sAtLeast === undefined) &&
      !onlyOneOf((value) => {
        const signed = asSigned(value);
        return signed >= -(1n << BigInt(intBits - 1)) && signed < 1n << BigInt(intBits - 1);
      })
    ) {
      warnings.add(
        `${capitalize(label)} is an int${intBits} bounded on one side only, so a word past int${intBits} passes`
      );
    }

    // A listed word that is no clean value of the type (an address with bits above 160, a uintN
    // past N bits, a bool above 1) is still a word CallRules lets through, and many targets read
    // only its low bits: USDC sends a transfer to such an address's low 160 bits. Words can't say
    // that honestly, so the rule is a custom check rather than one that hides a recipient.
    const display = (value: bigint): RulePart => {
      const shown = valueOf(value, slot.type, amount);
      if (shown === null) throw CUSTOM;
      return shown;
    };
    for (const kind of [RULE_KIND.ONE_OF, RULE_KIND.WALLET_OR_ONE_OF]) {
      const listed = lines[kind];
      if (!listed) continue;
      // A word the bounds refuse can't pass, whatever a target would make of it.
      const allowed = passing(listed).map(display);
      if (kind === RULE_KIND.ONE_OF) {
        if (allowed.length === 0) return null;
        sentences.push([`${label} must be `, ...oneOfParts(allowed)]);
      } else {
        // The bounds check the wallet's own address too, and that isn't known here, so whether the
        // wallet still passes can't be said: naming it could promise a call the chain refuses.
        if (atLeast !== undefined || atMost !== undefined || sLo !== undefined || sHi !== undefined) throw CUSTOM;
        const list = allowed.flatMap((value) => [', ', value]);
        sentences.push(
          allowed.length === 0
            ? [`${label} must be `, { wallet: true }]
            : [`${label} must be `, { wallet: true }, ' or ', ...list.slice(1)]
        );
      }
    }

    const listedOnly = lines[RULE_KIND.ONE_OF] !== undefined;
    if (!listedOnly) {
      if (atMost !== undefined || atLeast !== undefined) {
        // Compared as unsigned numbers whatever the type, so shown as one (a signed type is warned on).
        const bound = (value: bigint) => (uintBits !== null ? amount(value) : groupNumber(value.toString()));
        const lo = atLeast !== undefined ? bound(atLeast) : undefined;
        const hi = atMost !== undefined ? bound(atMost) : undefined;
        sentences.push([
          lo !== undefined && hi !== undefined
            ? `${label} between ${lo} and ${hi} per call`
            : hi !== undefined
              ? `${label} at most ${hi} per call`
              : `${label} at least ${lo} per call`,
        ]);
      }
      if (sHi !== undefined || sLo !== undefined) {
        const lo = sLo !== undefined ? signedNumber(sLo) : undefined;
        const hi = sHi !== undefined ? signedNumber(sHi) : undefined;
        sentences.push([
          lo !== undefined && hi !== undefined
            ? `${label} between ${lo} and ${hi} per call`
            : hi !== undefined
              ? `${label} at most ${hi} per call`
              : `${label} at least ${lo} per call`,
        ]);
      }
    }
  }

  const ether = (value: bigint) => `${groupNumber(formatEther(value))} ${context.nativeSymbol}`;
  const ethHi = eth[RULE_KIND.VALUE_AT_MOST]?.[0];
  const ethLo = eth[RULE_KIND.VALUE_AT_LEAST]?.[0];
  if (ethHi !== undefined && ethLo !== undefined && ethLo > ethHi) return null;
  const ethList = eth[RULE_KIND.VALUE_ONE_OF];
  if (ethList) {
    const allowed = ethList.filter((v) => within(v, ethLo, ethHi));
    if (allowed.length === 0) return null;
    sentences.push(
      allowed.length === 1 && allowed[0] === 0n
        ? ['Sends no ' + context.nativeSymbol]
        : [
            allowed.length === 1
              ? `Sends exactly ${ether(allowed[0])}`
              : `Sends one of ${allowed.map(ether).join(', ')}`,
          ]
    );
  } else if (ethHi !== undefined || ethLo !== undefined) {
    sentences.push([
      ethHi !== undefined && ethLo !== undefined
        ? `Sends between ${ether(ethLo)} and ${ether(ethHi)} per call`
        : ethHi !== undefined
          ? `Sends at most ${ether(ethHi)} per call`
          : `Sends at least ${ether(ethLo ?? 0n)} per call`,
    ]);
  }
  const hasEth = ethList !== undefined || ethHi !== undefined || ethLo !== undefined;
  // The rule lets ETH through, but the permission manager refuses ETH a permission has no spend
  // limit for, so none can be sent whatever the rule says.
  const allowsEth = ethList
    ? ethList.some((v) => v > 0n && within(v, ethLo, ethHi))
    : ethHi !== undefined
      ? ethHi > 0n
      : ethLo !== undefined;
  if (allowsEth && context.nativeSpendLimit === null) {
    notes.add(
      `This permission has no ${context.nativeSymbol} spend limit, so these calls can't send any ${context.nativeSymbol}`
    );
  }
  // A rule with no ETH line leaves the ETH each call sends to the permission's own spend limit. A
  // signature can't say whether its function is payable, so with a limit the screen says so for
  // every such rule. With no limit, the permission manager refuses any ETH, so there is nothing to
  // say. When the host doesn't say, only the functions known to take ETH are warned on.
  if (
    !hasEth &&
    context.nativeSpendLimit !== null &&
    (typeof context.nativeSpendLimit === 'string' ||
      selector === PLAIN_SEND_SELECTOR.toLowerCase() ||
      PAYABLE.has(selector))
  ) {
    warnings.add(
      context.nativeSpendLimit === undefined
        ? `Any amount of ${context.nativeSymbol} can be sent with each call: the rule has no ${context.nativeSymbol} limit`
        : `Each call can send ${context.nativeSymbol} up to the spend limit (${context.nativeSpendLimit}): the rule has no ${context.nativeSymbol} limit per call`
    );
  }
  if (hasEth && context.chainId !== undefined && NATIVE_AS_ERC20[context.chainId]) {
    warnings.add(
      `On ${NATIVE_AS_ERC20[context.chainId]} the native coin also moves as an ERC-20, which this ${context.nativeSymbol} limit doesn't cover`
    );
  }
  return sentences;
}

/** The selector a call names, lowercased, from its selector or its signature. */
export function callSelector(call: RuleCall): string | undefined {
  return call.selector?.toLowerCase() ?? selectorOfSignature(call.signature);
}

/**
 * A CallRules rule in the words the grant screen shows, stating only what the contract will check.
 * Where the contract would check something the words can't say (a value behind an offset, an
 * argument of a function nothing describes), it is a custom check instead. Bounds are per call:
 * totals come only from spend limits.
 */
export function describeRule(rule: DecodedRule, context: RuleContext): RuleText {
  const selector = rule.selector.toLowerCase();
  const own = callSelector(context.call);
  const anyFunction = own === ANY_FN_SEL.toLowerCase();
  if (own && !anyFunction && own !== selector) {
    return { tone: 'blocks', reason: 'The rule is for another function, so it blocks every call to this one' };
  }

  // Under "any function" the call says nothing about the rule's function, so only the rule names it.
  const call: RuleCall = anyFunction ? { descriptor: context.call.descriptor } : context.call;
  const plainSend = selector === PLAIN_SEND_SELECTOR.toLowerCase();
  const warnings = new Set<string>();
  const notes = new Set<string>();
  const groups: RuleSentence[][] = [];

  // The groups a call can pass. Whether one can depends only on where the rule's words sit, which
  // every source bound to the selector lays out alike, so the ERC-20 reading is fine for this. A
  // group no call can pass is dropped from the text, so nothing below is worked out from it.
  let kept: RuleLine[][];
  try {
    const layout = plainSend ? null : readerFor(selector, call, true);
    kept = rule.groups.filter(
      (group) => describeGroup(group, selector, layout, context, new Set(), new Set()) !== null
    );
  } catch (error) {
    if (error === CUSTOM) return { tone: 'custom' };
    throw error;
  }

  const amountBounds = kept.flatMap((g) =>
    g
      .filter(
        (l) =>
          l.kind === RULE_KIND.AT_MOST ||
          l.kind === RULE_KIND.AT_LEAST ||
          l.kind === RULE_KIND.SIGNED_AT_MOST ||
          l.kind === RULE_KIND.SIGNED_AT_LEAST
      )
      .flatMap((l) => l.values)
  );
  const anyTarget = context.call.target?.toLowerCase() === ANY_TARGET.toLowerCase();

  // On an entry for any contract an amount bound reads in no one token's units. But when the
  // function is one whose amount the permission manager charges to a spend limit, only the tokens
  // with a limit can move, and their decimals say what the bound means.
  let sentenceContext = context;
  if (anyTarget && amountBounds.length > 0) {
    const spends = SPEND_CHARGED.has(selector) ? context.erc20Spends : undefined;
    const decimals = new Set(spends?.map((spend) => spend.decimals));
    const symbols = spends?.map((spend) => spend.symbol).join(' or ');
    const [shared] = [...decimals];
    if (!spends) {
      warnings.add(
        'This entry allows any contract, so the same number bounds every token alike, whatever its decimals'
      );
    } else if (spends.length === 0) {
      notes.add("This permission has no token spend limits, so these calls can't move any token");
    } else if (decimals.size === 1 && typeof shared === 'number') {
      sentenceContext = { ...context, token: { decimals: shared, symbol: symbols ?? '' } };
      notes.add(
        spends.length === 1
          ? `Only ${symbols} can move: it's the one token with a spend limit`
          : `Only ${symbols} can move: they're the tokens with a spend limit`
      );
    } else {
      const [bound] = amountBounds;
      const each = spends
        .map((spend) =>
          spend.decimals === null
            ? `${spend.symbol} (decimals unknown)`
            : `${groupNumber(formatUnits(bound, spend.decimals))} ${spend.symbol}`
        )
        .join(', or ');
      warnings.add(
        new Set(amountBounds).size === 1
          ? `This entry allows any contract, so the same number bounds each token by its own decimals: ${each}`
          : 'This entry allows any contract, so the same number bounds each token by its own decimals'
      );
    }
  }

  // An ERC-20 is known once its units are: the token's own decimals, or the one set of decimals the
  // permission's spend limits leave on an entry for any contract.
  const reader = plainSend ? null : readerFor(selector, call, sentenceContext.token !== undefined);
  try {
    for (const group of kept) {
      // A group that can never pass is dropped from the text, so what it alone warns of goes too.
      const groupWarnings = new Set<string>();
      const groupNotes = new Set<string>();
      const sentences = describeGroup(group, selector, reader, sentenceContext, groupWarnings, groupNotes);
      if (!sentences) continue;
      groups.push(sentences);
      groupWarnings.forEach((warning) => warnings.add(warning));
      groupNotes.forEach((note) => notes.add(note));
    }
  } catch (error) {
    if (error === CUSTOM) return { tone: 'custom' };
    throw error;
  }
  if (groups.length === 0) return { tone: 'blocks', reason: 'No call can pass this rule, so it blocks every call' };

  // The rule passes only its own function, so an entry for any function is narrowed to that one:
  // the screen names it, and says why, rather than warning about any function.
  let narrowsTo: string | undefined;
  if (anyFunction) {
    const erc20 = ERC20.get(selector);
    narrowsTo =
      selector === PLAIN_SEND_SELECTOR.toLowerCase()
        ? 'Plain transfers (no calldata)'
        : erc20
          ? `${erc20.name}(${erc20.inputs.map((input) => input.type).join(',')})`
          : (call.descriptor?.formatKey ?? selector);
    notes.add('This entry allows any function, but its rule passes only this one: every other function is refused');
  }
  return {
    tone: 'rule',
    groups: groups.map((g) => g.map(capitalizeSentence)),
    warnings: [...warnings],
    notes: [...notes],
    ...(narrowsTo !== undefined && { narrowsTo }),
  };
}

function capitalizeSentence(sentence: RuleSentence): RuleSentence {
  const [first, ...rest] = sentence;
  return typeof first === 'string' ? [capitalize(first), ...rest] : sentence;
}
