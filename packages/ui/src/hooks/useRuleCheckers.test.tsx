// @vitest-environment jsdom
// When the grant screen reads a checker as a CallRules rule: its code is CallRules' pointer and a
// valid rule, and its address is the one that rule makes. The chain and the clear-signing registry
// are the network edge, so they are mocked; the trust check itself runs for real.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Hex } from 'viem';
import { ANY_FN_SEL, encodeRule, predictRuleChecker, ruleCheckerCode } from '@jaw.id/core';

import type { CallPermission, CheckerView } from '../components/PermissionDialog/types';
import { useRuleCheckers } from './useRuleCheckers';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// packages/core/vectors/call-rules.json, valid entries 0 and 1: each rule and the checker CallRules' predict returned for it.
const ONE_LINE = {
  rule: '0xa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d',
  checker: '0x99455e2398fc9a14690E64cf2197d687F5A13362',
} as { rule: Hex; checker: Hex };
const LANDLORD = {
  rule: '0xa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d020101000000000000000000000000000000000000000000000000000000000003d090',
  checker: '0xa3c43d39f1C251Bc5fDA9C7676c43404924C8Ebe',
} as { rule: Hex; checker: Hex };
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

/** The code each address has on the chain; anything missing reads as no code. */
const chain = vi.hoisted(() => ({ code: {} as Record<string, string>, asked: [] as string[] }));
/** The decimals each token answers; anything missing answers 6. */
const tokenDecimals = vi.hoisted(() => ({}) as Record<string, number>);
vi.mock('../utils/publicClient', () => ({
  jawRpcUrl: () => 'https://rpc.example',
  getJawPublicClient: () => ({
    readContract: async ({ address, functionName }: { address: string; functionName: string }) =>
      functionName === 'symbol' ? 'USDC' : (tokenDecimals[address.toLowerCase()] ?? 6),
  }),
  getPublicClient: () => ({
    getCode: async ({ address }: { address: string }) => {
      chain.asked.push(address.toLowerCase());
      return chain.code[address.toLowerCase()] ?? '0x';
    },
  }),
}));
/** What the clear-signing registry describes, by target and selector, and what it was asked. */
const registry = vi.hoisted(() => ({
  formats: {} as Record<string, { formatKey: string; format: { fields: Array<{ path: string; label: string }> } }>,
  asked: [] as string[],
}));
vi.mock('../utils/clearSigning', async () => ({
  getDefaultDescriptorSource: () => ({}),
  resolveCalldataDescriptor: async (_source: unknown, _chainId: number, target: string, calldata: string) => {
    const key = `${target.toLowerCase()}:${calldata.slice(0, 10).toLowerCase()}`;
    registry.asked.push(key);
    return registry.formats[key] ?? null;
  },
  createTokenResolver: (await vi.importActual<typeof import('../utils/clearSigning')>('../utils/clearSigning'))
    .createTokenResolver,
}));

let root: Root | null = null;
let viewOf: ((call: CallPermission) => CheckerView | undefined) | undefined;
function Probe({ calls }: { calls: CallPermission[] }) {
  viewOf = useRuleCheckers(calls, { chainId: 84532, nativeSymbol: 'ETH' });
  return null;
}
async function read(call: Partial<CallPermission>): Promise<CheckerView | undefined> {
  const full: CallPermission = {
    target: USDC,
    selector: '0xa9059cbb',
    functionSignature: 'transfer(address,uint256)',
    ...call,
  };
  const created = createRoot(document.createElement('div'));
  root = created;
  await act(async () => created.render(createElement(Probe, { calls: [full] })));
  return viewOf?.(full);
}

afterEach(() => {
  const mounted = root;
  if (mounted) act(() => mounted.unmount());
  root = null;
  chain.code = {};
  chain.asked = [];
  registry.formats = {};
  registry.asked = [];
});

describe('useRuleCheckers', () => {
  it('states a rule the request carries, without reading the chain', async () => {
    const view = await read({ checker: LANDLORD.checker, rule: LANDLORD.rule });

    expect(view).toMatchObject({ tone: 'rule' });
    expect(chain.asked).toEqual([]);
  });

  it('states a rule read from a checker already on the chain', async () => {
    chain.code[LANDLORD.checker.toLowerCase()] = ruleCheckerCode(LANDLORD.rule);

    expect(await read({ checker: LANDLORD.checker })).toMatchObject({
      tone: 'rule',
      groups: [[expect.anything(), ['Amount at most 0.25 USDC per call']]],
    });
  });

  // The resolver remembers a token for the session, so each case reads its own address.
  it.each([
    [255, '0x00000000000000000000000000000000000000f1', `Amount at most 0.${'0'.repeat(249)}25 USDC per call`],
    [256, '0x00000000000000000000000000000000000000f2', 'Amount at most 250,000 base units per call'],
  ])('words the amount of a token that answers %d decimals', async (decimals, target, line) => {
    tokenDecimals[target] = decimals;

    expect(await read({ target, checker: LANDLORD.checker, rule: LANDLORD.rule })).toMatchObject({
      tone: 'rule',
      groups: [[expect.anything(), [line]]],
    });
  });

  // A clone of CallRules with the landlord rule, deployed somewhere other than where that rule
  // makes its checker: its code says one thing, but nothing ties it to CallRules' own checker.
  it('reads a lookalike clone, the right code at the wrong address, as a custom check', async () => {
    chain.code[ONE_LINE.checker.toLowerCase()] = ruleCheckerCode(LANDLORD.rule);

    expect(await read({ checker: ONE_LINE.checker })).toEqual({ tone: 'custom' });
  });

  it('reads any other contract as a custom check', async () => {
    chain.code[LANDLORD.checker.toLowerCase()] = '0x6080604052348015600e575f5ffd5b50';

    expect(await read({ checker: LANDLORD.checker })).toEqual({ tone: 'custom' });
  });

  it('reads CallRules’ pointer followed by bytes that are not a valid rule as a custom check', async () => {
    chain.code[LANDLORD.checker.toLowerCase()] = `${ruleCheckerCode(LANDLORD.rule)}800000`;

    expect(await read({ checker: LANDLORD.checker })).toEqual({ tone: 'custom' });
  });

  it('reads a request whose rule makes another checker as a custom check', async () => {
    expect(await read({ checker: ONE_LINE.checker, rule: LANDLORD.rule })).toEqual({ tone: 'custom' });
    expect(await read({ checker: LANDLORD.checker, rule: `${LANDLORD.rule}800000` })).toEqual({ tone: 'custom' });
  });

  // isHex accepts odd-length hex, which core's validateRule throws on. A request that skips the SDK
  // reaches the screen with one, and it must read as a custom check rather than crash the render.
  it('reads a request whose rule is odd-length hex as a custom check, rather than throwing', async () => {
    expect(await read({ checker: LANDLORD.checker, rule: '0xa9059cbb000' as Hex })).toEqual({ tone: 'custom' });
    expect(await read({ checker: LANDLORD.checker, rule: `${LANDLORD.rule}0` as Hex })).toEqual({ tone: 'custom' });
  });

  it('says nothing for a call with no checker', async () => {
    expect(await read({})).toBeUndefined();
  });

  // The SDK reads `rule: null` as no rule, so the checker is read from the chain like any other.
  it('reads the checker of a call that sends rule: null from the chain', async () => {
    chain.code[LANDLORD.checker.toLowerCase()] = ruleCheckerCode(LANDLORD.rule);

    expect(await read({ checker: LANDLORD.checker, rule: null as never })).toMatchObject({ tone: 'rule' });
    expect(chain.asked).toEqual([LANDLORD.checker.toLowerCase()]);
  });

  // A call's fields arrive in a dapp's JSON; the SDK checks the checker, rule and selector, not the target.
  it('states the rule of a call that has no target, rather than throwing', async () => {
    const view = await read({ target: undefined as unknown as string, checker: LANDLORD.checker, rule: LANDLORD.rule });

    expect(view).toMatchObject({ tone: 'rule' });
  });

  // A call can name its function by signature alone, and its amounts still read in the token's units.
  it('looks up the token of a call named by its signature alone', async () => {
    const view = await read({
      selector: undefined,
      functionSignature: 'transfer(address,uint256)',
      checker: LANDLORD.checker,
      rule: LANDLORD.rule,
    });

    expect(view).toMatchObject({ tone: 'rule', groups: [[expect.anything(), ['Amount at most 0.25 USDC per call']]] });
  });

  // An entry for any function can call only the function its rule is for, so that function's
  // descriptor is what names the rule's arguments.
  describe('an entry for any function', () => {
    const VAULT = '0x4444444444444444444444444444444444444444';
    const RECEIVER = '0x5555555555555555555555555555555555555555';
    const DEPOSIT = encodeRule({
      function: 'deposit(uint256 assets, address receiver)',
      all: [{ arg: 'receiver', oneOf: [RECEIVER] }],
    });
    const checker = predictRuleChecker(DEPOSIT);
    const described = () => {
      registry.formats[`${VAULT}:0x6e553f65`] = {
        formatKey: 'deposit(uint256 assets,address receiver)',
        format: { fields: [{ path: 'receiver', label: 'Receiver' }] },
      };
    };
    const anyFunction = { target: VAULT, selector: ANY_FN_SEL, functionSignature: 'Any function', checker };

    it('looks up the rule’s function and states the rule with its descriptor', async () => {
      described();

      expect(await read({ ...anyFunction, rule: DEPOSIT })).toMatchObject({
        tone: 'rule',
        narrowsTo: 'deposit(uint256 assets,address receiver)',
        groups: [[['Receiver must be ', { address: RECEIVER }]]],
      });
      expect(registry.asked).toEqual([`${VAULT}:0x6e553f65`]);
    });

    it('does so for a checker named without its rule, once its code is read', async () => {
      described();
      chain.code[checker.toLowerCase()] = ruleCheckerCode(DEPOSIT);

      expect(await read(anyFunction)).toMatchObject({
        tone: 'rule',
        narrowsTo: 'deposit(uint256 assets,address receiver)',
      });
    });

    it('is a custom check when nothing describes the rule’s function', async () => {
      expect(await read({ ...anyFunction, rule: DEPOSIT })).toEqual({ tone: 'custom' });
    });
  });
});
