// @vitest-environment jsdom
// A CallRules rule under the function it guards: what the owner can read, reveal and copy on it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { CallRow } from './Sections';
import type { CallPermission, CheckerView } from './types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const LANDLORD = '0x0000000000000000000000000000000000001a4d';
const CHECKER = '0xa3c43d39f1C251Bc5fDA9C7676c43404924C8Ebe';
const truncate = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

const VIEW: CheckerView = {
  tone: 'rule',
  groups: [[['To must be ', { address: LANDLORD }], ['Amount at most 0.25 USDC per call']]],
  warnings: ['A warning'],
  notes: ['A note'],
};

let root: Root | null = null;
let host: HTMLDivElement;
const written: string[] = [];

beforeEach(() => {
  written.length = 0;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async (text: string) => void written.push(text)) },
  });
  // Radix positions the popover with these, which jsdom lacks.
  globalThis.ResizeObserver ??= class {
    observe = () => undefined;
    unobserve = () => undefined;
    disconnect = () => undefined;
  } as unknown as typeof ResizeObserver;
});

afterEach(() => {
  const mounted = root;
  if (mounted) act(() => mounted.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function show(call: Partial<CallPermission> = {}, view: CheckerView = VIEW) {
  host = document.createElement('div');
  document.body.appendChild(host);
  const full: CallPermission = {
    target: USDC,
    selector: '0xa9059cbb',
    functionSignature: 'transfer(address,uint256)',
    checker: CHECKER,
    ...call,
  };
  const created = createRoot(host);
  root = created;
  await act(async () =>
    created.render(
      createElement(
        'ul',
        null,
        createElement(CallRow, { call: full, truncateAddress: truncate, checkerRuleOf: () => view })
      )
    )
  );
}

const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const click = (element: Element | null) =>
  act(async () => {
    if (!element) throw new Error('nothing to click');
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });

// Each address in a rule is its own copy target, so what is copied is the address it sits next to.
describe('the addresses a rule names', () => {
  it('copies the address next to the button, not the checker', async () => {
    await show();

    await click(button(`Copy address ${LANDLORD}`));

    expect(written).toEqual([LANDLORD]);
    expect(button('Copy checker address')).toBeNull();
  });

  // A hover title can't be read on a phone or from a keyboard, so a tap shows the whole address.
  it('shows the whole address on a tap, and shortens it on another', async () => {
    await show();
    const reveal = button(`Show full address ${LANDLORD}`);
    expect(reveal?.textContent).toBe(truncate(LANDLORD));

    await click(reveal);
    expect(button(`Shorten address ${LANDLORD}`)?.textContent).toBe(LANDLORD);

    await click(button(`Shorten address ${LANDLORD}`));
    expect(button(`Show full address ${LANDLORD}`)?.textContent).toBe(truncate(LANDLORD));
  });
});

describe('the checker behind a rule', () => {
  it('is in the info popover, whole and copyable, with what the chain enforces', async () => {
    await show();

    await click(button('About this check'));

    expect(document.body.textContent).toContain(CHECKER);
    expect(document.body.textContent).toContain("whatever the app's note says");
    await click(button('Copy checker address'));
    expect(written).toEqual([CHECKER]);
  });

  it('is there too for a rule that blocks every call', async () => {
    await show({}, { tone: 'blocks', reason: 'The rule is for another function' });

    await click(button('About this check'));

    expect(document.body.textContent).toContain('The rule is for another function.');
    await click(button('Copy checker address'));
    expect(written).toEqual([CHECKER]);
  });
});

// The checker passes a call that meets any one group, so lines read as one or the other, not all.
describe('a rule with several groups', () => {
  it('reads "Either:" on the first and "Or:" on the next', async () => {
    await show(
      {},
      {
        tone: 'rule',
        groups: [[['To must be ', { address: LANDLORD }]], [['Amount at most 0.1 USDC per call']]],
        warnings: [],
        notes: [],
      }
    );

    const lines = [...document.querySelectorAll('[data-testid="call-rule"] > span')].map((line) => line.textContent);
    expect(lines[0]).toMatch(/^Either: To must be /);
    expect(lines[1]).toMatch(/^Or: Amount at most 0\.1 USDC per call/);
  });

  it('has no "Either:" for a rule with one group', async () => {
    await show();
    expect(document.querySelector('[data-testid="call-rule"]')?.textContent).not.toContain('Either');
  });
});

// The rule is what the chain enforces on the call, so it reads like the function it guards.
describe('how a rule reads', () => {
  const lineOf = (text: string) =>
    [...document.querySelectorAll('[data-testid="call-rule"] > span')].find((line) => line.textContent?.includes(text));

  it('in the foreground at the function name’s size, with notes muted and warnings amber', async () => {
    await show();

    expect(lineOf('Amount at most')?.className).toMatch(
      /text-foreground .*text-body-sm|text-body-sm .*text-foreground/
    );
    expect(lineOf('A note')?.className).toContain('text-muted-foreground');
    expect(lineOf('A warning')?.className).toContain('text-warning');
  });
});
