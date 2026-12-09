// @vitest-environment jsdom
// When the grant screen reads a checker as a CallRules rule: its code is CallRules' pointer and a
// valid rule, and its address is the one that rule makes. The chain and the clear-signing registry
// are the network edge, so they are mocked; the trust check itself runs for real.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Hex } from 'viem';
import { ruleCheckerCode } from '@jaw.id/core';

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
vi.mock('../utils/publicClient', () => ({
  jawRpcUrl: () => 'https://rpc.example',
  getPublicClient: () => ({
    getCode: async ({ address }: { address: string }) => {
      chain.asked.push(address.toLowerCase());
      return chain.code[address.toLowerCase()] ?? '0x';
    },
  }),
}));
vi.mock('../utils/clearSigning', () => ({
  getDefaultDescriptorSource: () => ({}),
  resolveCalldataDescriptor: async () => null,
  createTokenResolver: () => async () => ({ decimals: 6, symbol: 'USDC' }),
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

  it('says nothing for a call with no checker', async () => {
    expect(await read({})).toBeUndefined();
  });
});
