// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReactNode } from 'react';
import { decodeFunctionData, encodeFunctionData, parseAbi, type Hex } from 'viem';
import fc from 'fast-check';
import { identityKey } from '../../utils';
import {
  ACROSS_CALLS,
  PROD_RELAY_DEPOSIT,
  RELAY_OTHER_RECIPIENT_APPROVE,
  RELAY_OTHER_RECIPIENT_DEPOSIT,
  RELAY_OTHER_RECIPIENT_DEPOSITOR,
  RELAY_NATIVE_SWAP,
  RELAY_NATIVE_SWAP_ACCOUNT,
  RELAY_OTHER_RECIPIENT_ORDER,
  RELAY_SWAP,
  RELAY_SWAP_ACCOUNT,
  RELAY_SWAP_APPROVE,
  RELAY_USDC_APPROVE,
  RELAY_USDC_DEPOSIT,
  RELAY_USDC_ORDER,
  SIGNER,
} from '../../utils/bridgeCalls/fixtures';
import {
  ACROSS_ATTESTED_QUOTES,
  ACROSS_QUOTES_LIVE_AT,
  ACROSS_QUOTE_DEPOSITOR,
} from '../../utils/bridgeCalls/acrossAttestation.fixtures';
import { JAW_FEE_RECIPIENT } from '../../utils/bridgeCalls/contracts';
import type { BridgeCall } from '../../utils/bridgeCalls/view';
import type { AssetDelta } from '../../utils/assetPreview';
import { Accordion } from '../ui/accordion';

const table = vi.hoisted(() => ({ settled: true }));
vi.mock('../../hooks/useBridgeContracts', async (original) => {
  const real = await original<typeof import('../../hooks/useBridgeContracts')>();
  return {
    ...real,
    useBridgeContracts: (apiKey?: string) => ({ ...real.useBridgeContracts(apiKey), settled: table.settled }),
  };
});
// The chain side of the screen: a node that knows the tokens it is told about and nothing else.
const chain = vi.hoisted(() => ({
  tokens: {} as Record<string, { symbol: string; decimals: bigint }>,
  hang: false,
}));
vi.mock('../../utils/publicClient', async (original) => {
  const real = await original<typeof import('../../utils/publicClient')>();
  const { createPublicClient, custom, encodeAbiParameters } = await import('viem');
  const client = createPublicClient({
    transport: custom(
      {
        async request({ params }) {
          if (chain.hang) return new Promise(() => undefined);
          const { to, data } = (params as [{ to: string; data: string }])[0];
          const token = chain.tokens[to.toLowerCase()];
          if (!token) return '0x';
          return data === '0x95d89b41'
            ? encodeAbiParameters([{ type: 'string' }], [token.symbol])
            : encodeAbiParameters([{ type: 'uint256' }], [token.decimals]);
        },
      },
      { retryCount: 0 }
    ),
  });
  return { ...real, getJawPublicClient: () => client };
});
// The next attestation check answers only once `hold` resolves, and `held` is that answer.
const quoteCheck = vi.hoisted(() => ({
  hold: undefined as Promise<void> | undefined,
  held: undefined as Promise<unknown> | undefined,
}));
vi.mock('../../utils/bridgeCalls/acrossAttestation', async (original) => {
  const real = await original<typeof import('../../utils/bridgeCalls/acrossAttestation')>();
  return {
    ...real,
    readAcrossAttestation: (...args: Parameters<typeof real.readAcrossAttestation>) => {
      const answer = real.readAcrossAttestation(...args);
      if (!quoteCheck.hold) return answer;
      quoteCheck.held = quoteCheck.hold.then(() => answer);
      quoteCheck.hold = undefined;
      return quoteCheck.held;
    },
  };
});
vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../../utils/tokenPrice', () => ({ fetchTokenPrice: async (s: string) => ({ USDC: 1, WETH: 3000 })[s] ?? 0 }));
vi.mock('../../hooks/useChainIcons', () => ({ useChainIcons: () => ({}) }));
vi.mock('../../hooks/useDecodedCalldata', () => ({
  useDecodedCalldata: (_to: string, data?: string) => ({
    clearSigned: null,
    decoded: { functionName: data?.startsWith('0x095ea7b3') ? 'approve' : 'deposit', signature: '', params: [] },
    isLoading: false,
  }),
}));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../hooks/useAddressIdentities', () => {
  const identity = (address: string, chainId: number) => ({
    address,
    chainId,
    ensName: null,
    ensPlainName: null,
    ensAvatar: null,
    tokenName: null,
    tokenSymbol: null,
    tokenIcon: null,
    clearSigningName: null,
    clearSigningIcon: null,
    label: address,
  });
  return {
    useAddressIdentities: (inputs: { address: string; chainId: number }[]) =>
      Object.fromEntries(inputs.map((i) => [identityKey(i.address, i.chainId), identity(i.address, i.chainId)])),
    useAddressIdentity: (address: string | undefined, chainId: number | undefined) =>
      address && chainId ? identity(address, chainId) : null,
  };
});

import { TransactionDialog } from './index';
import { BridgeDetails } from './CallSections';

const OTHER = '0x1111111111111111111111111111111111111111';
const SPOKE_POOL = '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64';
const PERIPHERY = '0x97CCDBea4632140639aD5eA9b944aa034eb15fD4';
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const ARB_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const RELAY_HIDDEN =
  'Relay keeps the destination chain and the recipient in an order outside this transaction. This screen cannot show them. Confirm only if you started this transfer yourself.';
const RAW = 'Check the raw details before you confirm.';
const UNREADABLE = `This screen cannot confirm where the deposit in step 2 sends the funds. ${RAW}`;
// The red explanation, which the header icon carries and no text line may show.
const RED = /This screen cannot (confirm where|read th)/;
const cut = (call: BridgeCall): BridgeCall => ({ ...call, data: call.data?.slice(0, 300) });

const word = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const approve = (spender: string, amount = '989680'): BridgeCall => ({
  ...RELAY_USDC_APPROVE,
  data: '0x095ea7b3' + word(spender) + word(amount),
});

const depositAbi = parseAbi([
  'function deposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
]);
// usdcNofee is a plain SpokePool deposit to this account, so any argument can change and still read.
function nofeeWith(edit: (args: unknown[]) => void): BridgeCall {
  const call = ACROSS_CALLS.usdcNofee;
  const decoded = decodeFunctionData({ abi: depositAbi, data: call.data as Hex });
  const tail = call.data.slice(encodeFunctionData({ abi: depositAbi, ...decoded }).length);
  const args = [...decoded.args];
  edit(args);
  return { ...call, data: encodeFunctionData({ abi: depositAbi, functionName: 'deposit', args } as never) + tail };
}

type Extra = Partial<Parameters<typeof TransactionDialog>[0]>;
const dialog = (transactions: BridgeCall[], extra: Extra = {}) => (
  <TransactionDialog
    open
    onOpenChange={() => undefined}
    transactions={transactions}
    walletAddress={SIGNER}
    gasFee="0"
    gasFeeLoading={false}
    gasEstimationError=""
    sponsored
    onConfirm={async () => undefined}
    onCancel={() => undefined}
    isProcessing={false}
    networkName="Base"
    mainnetRpcUrl=""
    {...extra}
  />
);
const render = (transactions: BridgeCall[], extra: Extra = {}) => {
  const root = document.createElement('div');
  root.innerHTML = renderToStaticMarkup(dialog(transactions, extra));
  return root;
};

// Unmounted after each test, so no pending render outlives the jsdom environment.
const live: Root[] = [];
afterEach(() => act(() => live.splice(0).forEach((root) => root.unmount())));

// Prices arrive in an effect, which static markup never runs.
const renderLive = async (transactions: BridgeCall[], extra: Extra = {}) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = document.createElement('div');
  const react = createRoot(root);
  live.push(react);
  await act(async () => react.render(dialog(transactions, extra)));
  return root;
};

const title = (root: HTMLElement) => root.querySelector('h2')?.textContent;
const red = (root: HTMLElement) => [...root.querySelectorAll('p.text-destructive')].map((e) => e.textContent);
const yellow = (root: HTMLElement) =>
  [...root.querySelectorAll('[role="alert"].bg-warning\\/10 p, [role="alert"] > p')].map((e) => e.textContent);
const notice = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll('[role="alert"] > p')].find((e) => e.textContent === text);
// Throws without a header, so a "no icon" assertion cannot pass on a missing one.
const headerIcons = (root: HTMLElement) => {
  const header = root.querySelector('h2')?.parentElement;
  if (!header) throw new Error('no dialog header');
  return [...header.querySelectorAll('button')].filter((b) => RED.test(b.getAttribute('aria-label') ?? ''));
};
// Page text a sighted reader sees: the screen reader line is cut out.
const visibleText = (root: HTMLElement) => {
  const copy = root.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('.sr-only').forEach((e) => e.remove());
  return copy.textContent ?? '';
};
const before = (first?: Element | null, second?: Element | null) =>
  !!first && !!second && !!(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
// A transfer to another chain heads its receive side with the chain, as in "You get on Arbitrum".
const isHeading = (text: string | null, heading: string) => text === heading || !!text?.startsWith(`${heading} on `);
const headings = (root: HTMLElement) => [...root.querySelectorAll('.text-heading')].map((e) => e.textContent);
const box = (root: HTMLElement, heading: string) =>
  [...root.querySelectorAll('.text-heading')].find((e) => isHeading(e.textContent, heading))?.closest('.rounded-box');
// The column's text without its heading, so a check for "on Arbitrum" reads the chain badge.
const column = (root: HTMLElement, heading: string) => {
  const head = [...root.querySelectorAll('.text-heading')].find((e) => isHeading(e.textContent, heading));
  return head?.closest('.rounded-box')?.textContent?.replace(head.textContent ?? '', '') ?? '';
};

describe('TransactionDialog with a bridge deposit', () => {
  it('shows the Across deposit in You send and You get, each asset on its chain, with the terms folded away', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod]);
    expect(title(root)).toBe('Swap');
    expect(column(root, 'You send')).toContain('USDC');
    expect(column(root, 'You send')).toContain('on Base');
    expect(column(root, 'You get')).toContain('≥ 9.9609');
    expect(column(root, 'You get')).toContain('on Arbitrum');
    expect(headings(root)).toContain('You get on Arbitrum');
    expect(root.textContent).toContain('Details');
    expect(root.textContent).not.toContain('to JAW');
    expect(red(root)).toEqual([]);
    expect(yellow(root)).toEqual([]);
    const stepTitles = [...root.querySelectorAll('button .text-value')].map((e) => e.textContent);
    expect(stepTitles).toEqual(['approve()', 'deposit()']);
  });

  it('lays You get out like You send: token address, amount, chain and a USD value', async () => {
    const root = await renderLive([approve(SPOKE_POOL), ACROSS_CALLS.prod]);
    const get = column(root, 'You get');
    expect(get).toContain('0xaf88...5831');
    expect(get).toContain('≥ 9.9609');
    expect(get).toContain('$9.96');
    expect(column(root, 'You send')).toContain('$10.00');
  });

  it('prices the token bought on the other chain by its own symbol', async () => {
    const root = await renderLive([approve(PERIPHERY), ACROSS_CALLS.usdcToWeth]);
    expect(column(root, 'You get')).toMatch(/≥ 0\.0041.*\$1\d\.\d\d/);
  });

  it('keeps simulated incoming tokens out of the receive column', () => {
    const usdt: AssetDelta = {
      address: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9',
      symbol: 'USDT',
      decimals: 6,
      diff: 5_000_000n,
      direction: 'in',
      amountFormatted: '5',
      isNative: false,
    };
    const own = render([approve(SPOKE_POOL), ACROSS_CALLS.prod], { assetsIn: [usdt] });
    expect(column(own, 'You get')).not.toContain('USDT');
    expect(column(own, 'You get')).toContain('≥ 9.9609');
    const other = render([approve(SPOKE_POOL), ACROSS_CALLS.usdcOtherRecipient], { assetsIn: [usdt] });
    expect(other.textContent).not.toContain('USDT');
  });

  it('prefers the simulated send over the decoded one when the simulation has it', () => {
    const simulated: AssetDelta = {
      address: BASE_USDC,
      symbol: 'USDC.sim',
      decimals: 6,
      diff: 10_000_000n,
      direction: 'out',
      amountFormatted: '10',
      isNative: false,
    };
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod], { assetsOut: [simulated] });
    expect(column(root, 'You send')).toContain('USDC.sim');
  });

  it('reads a swap on the origin as the token sent and the token bought on the other chain', () => {
    const root = render([approve(PERIPHERY), ACROSS_CALLS.usdcToWeth]);
    expect(column(root, 'You send')).toContain('USDC');
    expect(column(root, 'You get')).toContain('WETH');
    expect(column(root, 'You get')).toContain('≥ 0.0041');
  });

  it('cuts the minimum rather than rounding it up, so it never reads more than the deposit promises', () => {
    const root = render([ACROSS_CALLS.nativeEth]);
    expect(column(root, 'You get')).toContain('≥ 0.0099');
    expect(column(root, 'You get')).not.toContain('0.01');
  });

  it('names the token of a swap on the destination and the least of it the router floor promises', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.usdcToArb]);
    expect(column(root, 'You get')).toContain('0x912C...6548');
    expect(column(root, 'You get')).toContain('≥ 52534325335448453260 base units');
    expect(red(root)).toEqual([]);
  });

  it('flags a recipient that is not this account in yellow, never red', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.usdcOtherRecipient]);
    expect(yellow(root)).toEqual([`The recipient is not this account: ${OTHER}.`]);
    expect(red(root)).toEqual([]);
  });

  it('heads what arrives with the recipient when it is not this account, not "You get"', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.usdcOtherRecipient]);
    expect(root.textContent).not.toContain('You get');
    expect(headings(root)).toContain('They get on Arbitrum');
    expect(column(root, 'They get')).toContain('≥ 9.9902');
  });

  it('shows a minimum below 0.0001 with its first significant digits, never as 0', () => {
    const root = render([approve(SPOKE_POOL), nofeeWith((a) => (a[5] = 98_765n))]);
    expect(column(root, 'You get')).toContain('≥ 0.0987');
    const dust = render([approve(SPOKE_POOL), nofeeWith((a) => (a[5] = 9n))]);
    // The row writes 0.000009 as 0.0₅9, the subscript counting the zeros, as every other screen does.
    expect(column(dust, 'You get')).toContain('≥ 0.059');
    expect(column(dust, 'You get')).not.toContain('≥ 0 ');
  });

  it('shows an unknown token sent in base units, since its decimals are unknown', () => {
    const unknown = `0x${'00'.repeat(12)}${'ab'.repeat(20)}`;
    const root = render([nofeeWith((a) => (a[2] = unknown))]);
    expect(column(root, 'You send')).toContain('−10000000 base units');
    expect(column(root, 'You send')).toContain('0xABaB...ABaB');
  });

  it('waits for the granter before reading the batch, so no notice is judged against the signer', () => {
    for (const extra of [{ onBehalfOfLoading: true }, { permissionProblem: 'lookup-failed' as const }]) {
      const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod], extra);
      expect(title(root)).not.toContain('Bridge');
      expect(root.textContent).not.toContain('You get');
    }
  });

  it('reads the batch as the account whose funds move under a permission', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod], { onBehalfOf: OTHER });
    expect(yellow(root)).toContain(`The recipient is not this account: ${SIGNER}.`);
  });

  it('shows a plain deposit to a chain the table lacks by its id, with a notice and no red', () => {
    const root = render([approve(SPOKE_POOL), nofeeWith((a) => (a[6] = 999n))]);
    expect(title(root)).toBe('Swap');
    expect(box(root, 'They get')).toBeDefined();
    expect(yellow(root)).toContain(
      'This screen does not know chain 999 and cannot confirm that the recipient there is this account. Check it before you confirm.'
    );
    expect(headerIcons(root)).toHaveLength(0);
  });

  it('marks a bridge call it cannot read with a header icon and a mark on its step, and no text line', () => {
    const broken = cut(ACROSS_CALLS.prod);
    const root = render([approve(SPOKE_POOL), broken]);
    expect(red(root)).toEqual([]);
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(headerIcons(root).map((e) => e.getAttribute('aria-label'))).toEqual([UNREADABLE]);
    const steps = [...root.querySelectorAll('[data-slot="accordion-item"]')];
    expect(steps).toHaveLength(2);
    expect(steps.some((step) => RED.test(step.textContent ?? ''))).toBe(false);
    expect(steps[1].querySelector('[aria-label="Unreadable call"]')).not.toBeNull();
    expect(steps[0].querySelector('[aria-label="Unreadable call"]')).toBeNull();
    expect(title(root)).not.toContain('Bridge');
    expect(root.textContent).not.toContain('You get');
  });

  it('shows a Relay deposit without its order as You send only, with the reason in yellow', () => {
    const root = render([RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT]);
    expect(title(root)).toBe('Swap');
    expect(column(root, 'You send')).toContain('USDC');
    expect(root.textContent).not.toContain('You get');
    expect(yellow(root)).toEqual([RELAY_HIDDEN]);
  });

  it('shows an Across v1 deposit as You send only, with the reason in yellow', () => {
    const store = '0xC3C54DEB984E847949CB0400e0baDA8103e1F069';
    const orderId = '0x1732e19275968d23d44fc2e93f2b92ad6322a61fa1143fea32407016886a299c';
    const deposit: BridgeCall = {
      chainId: 8453,
      to: store,
      value: '0',
      data: `0x1e04ce08${word(orderId)}${word(BASE_USDC)}${word('989680')}`,
    };
    const root = render([approve(store), deposit]);
    expect(title(root)).toBe('Swap');
    expect(column(root, 'You send')).toMatch(/USDC.*−10/);
    expect(root.textContent).not.toContain('You get');
    expect(yellow(root)).toEqual([
      'Across keeps the destination chain and the recipient in an order outside this transaction. This screen cannot show them. Confirm only if you started this transfer yourself.',
    ]);
    expect(headerIcons(root)).toEqual([]);
  });

  it('shows a Relay deposit with its order like an Across one: the minimum via Relay on the other chain', () => {
    const capabilities = { jawRelayOrder: { optional: true, orderData: RELAY_USDC_ORDER } };
    const root = render([RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT], { capabilities });
    expect(title(root)).toBe('Swap');
    expect(column(root, 'You get')).toContain('≥ 9.7764');
    expect(column(root, 'You get')).toContain('on Arbitrum');
    expect(yellow(root)).toEqual([]);
    expect(red(root)).toEqual([]);
  });

  it('shows a Relay order to another address with its chain, recipient and minimum', () => {
    const recipient = '0x93AdDED9e7F06380A007D91830C59a45309c7806';
    const root = render([RELAY_OTHER_RECIPIENT_APPROVE, RELAY_OTHER_RECIPIENT_DEPOSIT], {
      walletAddress: RELAY_OTHER_RECIPIENT_DEPOSITOR,
      capabilities: { jawRelayOrder: { optional: true, orderData: RELAY_OTHER_RECIPIENT_ORDER } },
    });
    expect(title(root)).toBe('Swap');
    expect(column(root, 'They get')).toContain('≥ 1.9108');
    expect(column(root, 'They get')).toContain('on Arbitrum');
    expect(yellow(root)).toEqual([`The recipient is not this account: ${recipient}.`]);
    expect(red(root)).toEqual([]);
  });

  it('says why a Relay order is not shown when it does not match the deposit, in yellow', () => {
    const orderData = { ...RELAY_USDC_ORDER, salt: '0x1' };
    const root = render([RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT], {
      capabilities: { jawRelayOrder: { optional: true, orderData } },
    });
    expect(yellow(root)).toEqual([
      'The Relay order details do not match this deposit, so this screen does not show them.',
      RELAY_HIDDEN,
    ]);
    expect(root.textContent).not.toContain('You get');
  });

  it('leaves a native Relay deposit without chain badges, since only one chain is known', () => {
    const root = render([PROD_RELAY_DEPOSIT]);
    expect(column(root, 'You send')).toContain('ETH');
    expect(column(root, 'You send')).not.toContain('on Base');
  });

  it('keeps the bridge view with no simulation notice when the simulation fails', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod], { assetPreviewError: true });
    expect(root.textContent).not.toContain('Could not simulate');
    expect(column(root, 'You get')).toContain('≥ 9.9609');
  });
});

describe('TransactionDialog notices around a bridge deposit', () => {
  const ATTACKER = '0x2222222222222222222222222222222222222222';
  const USDBC = '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA';
  const OUTSIDE = `Step 3 calls ${ATTACKER} outside the bridge. Check it before you confirm.`;
  const extraCall: BridgeCall = { chainId: 8453, to: ATTACKER, data: '0x12345678' };

  it('shows a notice at once, with no click, in a small alert line with a warning icon', () => {
    const root = render([RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT]);
    const line = notice(root, RELAY_HIDDEN);
    expect(line?.closest('[role="alert"]')).not.toBeNull();
    expect(line?.className).toContain('text-body-sm');
    expect(line?.className).toContain('border-warning');
    expect(line?.querySelector('svg')).not.toBeNull();
    expect(root.querySelector('[data-slot="accordion-item"].bg-warning\\/10')).toBeNull();
    expect(root.querySelector('[role="alert"].bg-warning\\/10')).toBeNull();
  });

  it('shows only RELAY_HIDDEN for an approve to another bridge contract', () => {
    const root = render([approve(SPOKE_POOL), RELAY_USDC_DEPOSIT]);
    expect(yellow(root)).toEqual([RELAY_HIDDEN]);
  });

  it('names a call outside the bridge next to a clean looking deposit', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod, extraCall]);
    expect(title(root)).toBe('Swap');
    expect(yellow(root)).toEqual([OUTSIDE]);
    expect(red(root)).toEqual([]);
  });

  it.each([
    ['empty', ''],
    ['0x', '0x'],
    ['too short', '0x1234'],
  ])('says a step with a `to` that is %s cannot be read, without breaking the dialog', (_, to) => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod, { chainId: 8453, to, data: '0x12345678' }]);
    expect(yellow(root)).toEqual([
      'Step 3 does not call an address this screen can read. Check it before you confirm.',
    ]);
  });

  it('puts the send and receive columns before the notices', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod, extraCall]);
    const line = notice(root, OUTSIDE);
    expect(before(box(root, 'You send'), line)).toBe(true);
    expect(before(box(root, 'You get'), line)).toBe(true);
  });

  it('keeps the header icon above You send', () => {
    const broken = cut(ACROSS_CALLS.prod);
    const root = render([approve(SPOKE_POOL), broken, RELAY_USDC_DEPOSIT]);
    expect(before(headerIcons(root)[0], box(root, 'You send'))).toBe(true);
  });

  it('keeps the header icon when a readable deposit sits beside an approve it cannot read', () => {
    const odd = { ...RELAY_USDC_APPROVE, data: RELAY_USDC_APPROVE.data + '00' };
    const root = render([odd, RELAY_USDC_DEPOSIT]);
    expect(title(root)).toBe('Swap');
    expect(headerIcons(root).map((e) => e.getAttribute('aria-label'))).toEqual([
      `This screen cannot read the approval in step 1. ${RAW}`,
    ]);
    expect(red(root)).toEqual([]);
  });

  it('shows no deposit count when there is no single transfer to show, since each step renders', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod, ACROSS_CALLS.prod]);
    expect(root.textContent).not.toContain('You get');
    expect(yellow(root)).toEqual([]);
  });

  it('shows no notice for an approve of an unknown token with no deposit', () => {
    const root = render([{ ...approve(SPOKE_POOL), to: USDBC }]);
    expect(yellow(root)).toEqual([]);
  });

  it('shows no notice for an approve that no deposit uses', () => {
    const root = render([ACROSS_CALLS.prod, approve(SPOKE_POOL)]);
    expect(yellow(root)).toEqual([]);
  });

  it('leaves a transaction that is not a bridge call without bridge notices', () => {
    const root = render([approve(OTHER)], { assetPreviewError: true });
    expect(root.querySelector('[role="alert"] > p')).toBeNull();
    expect(yellow(root)).toEqual([]);
  });
});

// A deposit that can leave relayers less than ten minutes to fill it does not read. On a direct Across
// call that keeps Confirm open, as for any Across call this screen cannot read.
describe('TransactionDialog with an Across deposit that leaves relayers too little time to fill it', () => {
  const confirmOf = (root: HTMLElement) =>
    [...root.querySelectorAll('button')].find((button) => button.textContent === 'Confirm');
  // The terms sit folded under Details.
  const unfolded = async (calls: BridgeCall[]) => {
    const root = await renderLive(calls);
    const details = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Details');
    if (details) await act(async () => details.click());
    return root;
  };
  const withDeadline = (seconds: number) =>
    nofeeWith((a) => {
      a[9] = (a[8] as number) + seconds;
      a[10] = 0;
    });

  it('shows the header icon and no Fill by row, and leaves Confirm open', async () => {
    const root = await unfolded([approve(SPOKE_POOL), withDeadline(4199)]);
    expect(headerIcons(root).map((e) => e.getAttribute('aria-label'))).toEqual([UNREADABLE]);
    expect(root.textContent).not.toContain('Fill by');
    expect(root.textContent).not.toContain('You get');
    expect(confirmOf(root)?.disabled).toBe(false);
  });

  it('reads the same deposit with ten minutes more, with its Fill by row', async () => {
    const root = await unfolded([approve(SPOKE_POOL), withDeadline(4200)]);
    expect(headerIcons(root)).toHaveLength(0);
    expect(root.textContent).toContain('Fill by');
    expect(confirmOf(root)?.disabled).toBe(false);
  });
});

describe('TransactionDialog with a destination swap that pays the JAW fee', () => {
  it.each([
    ['Uniswap', ACROSS_CALLS.usdcToNvdaFee, '≥ 12801829359864708 base units'],
    ['LiFi', ACROSS_CALLS.usdcToNvdaLifiFee, '≥ 431045955026407396 base units'],
  ])('reads as a bridge to Robinhood Chain through %s', (_, call, receive) => {
    const root = render([approve(SPOKE_POOL), call]);
    expect(title(root)).toBe('Swap');
    expect(column(root, 'They get')).toContain(receive);
    expect(root.textContent).not.toContain(UNREADABLE);
    expect(red(root)).toEqual([]);
  });
});

describe('TransactionDialog with two bridge deposits', () => {
  const feeTo = (payee: string): BridgeCall => ({
    ...ACROSS_CALLS.prod,
    data: ACROSS_CALLS.prod.data.toLowerCase().replaceAll(JAW_FEE_RECIPIENT.slice(2).toLowerCase(), payee.slice(2)),
  });
  const detailsButton = (root: HTMLElement) =>
    [...root.querySelectorAll('button')].find((button) => button.textContent === 'Details');

  it('lists the fee each pays to an address other than JAW under Details, with no notice', async () => {
    const root = await renderLive([approve(SPOKE_POOL), feeTo(OTHER), feeTo(OTHER)]);
    await act(async () => detailsButton(root)?.click());
    expect([...root.querySelectorAll('dt')].map((e) => e.textContent)).toEqual(['Fee in step 2', 'Fee in step 3']);
    expect([...root.querySelectorAll('dd')].map((e) => e.textContent)).toEqual([
      `0.024964 USDC on Arbitrum to ${OTHER}`,
      `0.024964 USDC on Arbitrum to ${OTHER}`,
    ]);
    expect(root.querySelector('[aria-label="Copy fee in step 2"]')).not.toBeNull();
    expect(yellow(root)).toEqual([]);
  });

  it('says a fee token that calls itself USDC is unverified', async () => {
    const token = '0x3333333333333333333333333333333333333333';
    chain.tokens = { [token]: { symbol: 'USDC', decimals: 6n } };
    const deposit = feeTo(OTHER);
    const unpinned = { ...deposit, data: deposit.data?.replaceAll(ARB_USDC.slice(2).toLowerCase(), token.slice(2)) };
    const root = await renderLive([unpinned, ACROSS_CALLS.prod]);
    await act(async () => detailsButton(root)?.click());
    expect([...root.querySelectorAll('dd')].map((e) => e.textContent)).toEqual([
      `0.024964 USDC (${token}) on Arbitrum to ${OTHER}Unverified token.`,
    ]);
    expect(yellow(root)).toEqual([]);
  });

  it('has no Details when every fee goes to JAW', () => {
    expect(detailsButton(render([ACROSS_CALLS.prod, ACROSS_CALLS.prod]))).toBeUndefined();
  });
});

describe('BridgeDetails', () => {
  it('lists each term with a copy button for addresses', () => {
    const html = renderToStaticMarkup(
      <Accordion type="single" defaultValue="details">
        <BridgeDetails
          details={[
            { label: 'Recipient', value: 'This account', copy: SIGNER },
            { label: 'Fee', value: '0.024964 USDC to JAW' },
          ]}
        />
      </Accordion>
    );
    const root = document.createElement('div');
    root.innerHTML = html;
    expect([...root.querySelectorAll('dt')].map((e) => e.textContent)).toEqual(['Recipient', 'Fee']);
    expect(root.querySelector('[aria-label="Copy recipient"]')).not.toBeNull();
    expect(root.querySelector('[aria-label="Copy fee"]')).toBeNull();
  });

  it('puts a note on its own line under the value, and adds no line without one', () => {
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(
      <Accordion type="single" defaultValue="details">
        <BridgeDetails
          details={[
            { label: 'Fee', value: '1 FOO', note: 'Unverified token.' },
            { label: 'Fee', value: '1 USDC' },
          ]}
        />
      </Accordion>
    );
    const noteLines = [...root.querySelectorAll('dd')].map((row) =>
      [...row.querySelectorAll('.block')].map((line) => line.textContent)
    );
    expect(noteLines).toEqual([['Unverified token.'], []]);
  });
});

describe('TransactionDialog names the provider of a swap it read, small, below the amounts', () => {
  const providerLine = (root: HTMLElement) => root.querySelector('[data-bridge-provider]');
  const headings = (root: HTMLElement) => [...root.querySelectorAll('.text-heading')].map((e) => e.textContent);

  it.each([
    ['an Across deposit', 'Across', () => render([approve(SPOKE_POOL), ACROSS_CALLS.prod])],
    [
      'a Relay deposit with its order',
      'Relay',
      () =>
        render([RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT], {
          capabilities: { jawRelayOrder: { optional: true, orderData: RELAY_USDC_ORDER } },
        }),
    ],
    ['a Relay deposit without its order', 'Relay', () => render([RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT])],
    [
      'a same-chain Relay swap',
      'Relay',
      () => render([RELAY_SWAP_APPROVE, RELAY_SWAP], { walletAddress: RELAY_SWAP_ACCOUNT }),
    ],
  ])(
    'for %s: title "Swap", one line "via %s" with its logo after You send, and no heading names it',
    (_, name, show) => {
      const root = show();
      expect(title(root)).toBe('Swap');
      const line = providerLine(root);
      expect(line?.textContent).toBe(`via ${name}`);
      const logo = line?.querySelector('img');
      expect(logo?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
      expect(logo?.getAttribute('alt')).toBe('');
      expect(before(box(root, 'You send'), line)).toBe(true);
      expect(headings(root).some((h) => h?.includes('via'))).toBe(false);
      expect(root.querySelectorAll('[data-bridge-provider]')).toHaveLength(1);
    }
  );

  it('gives a lone call to the pinned Relay approval proxy the contract call title in a shape it does not read', () => {
    const root = render([{ ...RELAY_SWAP, value: '0x1' }], { walletAddress: RELAY_SWAP_ACCOUNT });
    // The mocked decoder names every call other than approve "deposit".
    expect(title(root)).toBe('Deposit');
    expect(providerLine(root)).toBeNull();
  });

  it('shows no provider when the bridge call could not be read', () => {
    const root = render([approve(SPOKE_POOL), cut(ACROSS_CALLS.prod)]);
    expect(providerLine(root)).toBeNull();
  });

  it('shows no provider on a call outside the bridges', () => {
    const root = render([{ chainId: 8453, to: OTHER, value: '0x0', data: '0x12345678' }]);
    expect(providerLine(root)).toBeNull();
  });
});

describe('TransactionDialog with a same-chain Relay swap', () => {
  const NOTHING_ARRIVES = 'The simulation sees no verified asset arriving.';
  const SIMULATED_ONLY = 'Simulated, not guaranteed.';
  const PROXY = '0x5567954cD026CEbFE486062cb75848e0f1c12E58';
  const proxyAbi = parseAbi([
    'function transferAndMulticall(address[] tokens, uint256[] amounts, (address target, bool allowFailure, uint256 value, bytes callData)[] calls, address refundTo, address nftRecipient, bytes metadata)',
  ]);
  const usdcOut: AssetDelta = {
    address: BASE_USDC.toLowerCase(),
    symbol: 'USDC',
    decimals: 6,
    diff: -10_000_000n,
    direction: 'out',
    amountFormatted: '10',
    isNative: false,
  };
  const ethIn: AssetDelta = {
    address: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    symbol: 'ETH',
    decimals: 18,
    diff: 3_000_000_000_000_000n,
    direction: 'in',
    amountFormatted: '0.003',
    isNative: true,
  };
  // A proxy call whose only inner call hands the pulled USDC to someone else.
  const payOut: BridgeCall = {
    chainId: 8453,
    to: PROXY,
    value: '0x0',
    data: encodeFunctionData({
      abi: proxyAbi,
      functionName: 'transferAndMulticall',
      args: [
        [BASE_USDC],
        [10_000_000n],
        [
          {
            target: BASE_USDC,
            allowFailure: false,
            value: 0n,
            callData: ('0xa9059cbb' + word(OTHER) + word('989680')) as Hex,
          },
        ],
        RELAY_SWAP_ACCOUNT,
        RELAY_SWAP_ACCOUNT,
        '0x',
      ],
    }),
  };

  it('shows the swap with no Details section, since it has no terms to list', () => {
    const root = render([RELAY_SWAP_APPROVE, RELAY_SWAP], { walletAddress: RELAY_SWAP_ACCOUNT });
    expect(title(root)).toBe('Swap');
    expect([...root.querySelectorAll('button')].map((b) => b.textContent)).not.toContain('Details');
  });

  it('shows what the simulation sees arrive, marked as not guaranteed', () => {
    const root = render([RELAY_SWAP_APPROVE, RELAY_SWAP], {
      walletAddress: RELAY_SWAP_ACCOUNT,
      assetsOut: [usdcOut],
      assetsIn: [ethIn],
      assetPreviewSimulated: true,
    });
    expect(column(root, 'You get')).toContain('+0.003');
    expect(column(root, 'You get')).toContain(SIMULATED_ONLY);
    expect(root.textContent).not.toContain(NOTHING_ARRIVES);
  });

  it('does not show a swap whose last inner call does not pay the account', () => {
    const root = render([approve(PROXY), payOut], {
      walletAddress: RELAY_SWAP_ACCOUNT,
      assetsOut: [usdcOut],
      assetsIn: [],
      assetPreviewSimulated: true,
    });
    expect(title(root)).not.toBe('Swap');
    expect(root.textContent).not.toContain('via Relay');
  });

  it('titles a lone native-coin swap through the router "Swap", with ETH under You send and "via Relay"', () => {
    const root = render([RELAY_NATIVE_SWAP], { walletAddress: RELAY_NATIVE_SWAP_ACCOUNT });
    expect(title(root)).toBe('Swap');
    expect(column(root, 'You send')).toMatch(/ETH.*−0\.003/);
    expect(root.querySelector('[data-bridge-provider]')?.textContent).toContain('via Relay');
  });

  it('gives a lone router call that pays another account the contract call title', () => {
    const root = render([RELAY_NATIVE_SWAP], { walletAddress: OTHER });
    expect(title(root)).toBe('Deposit');
    expect(root.textContent).not.toContain('via Relay');
  });

  it('gives a lone proxy call whose inner call pays another address the contract call title', () => {
    const root = render([payOut], { walletAddress: RELAY_SWAP_ACCOUNT });
    expect(title(root)).toBe('Deposit');
    expect(root.textContent).not.toContain('via Relay');
  });

  it('shows no receive side and no warning when the simulation sees nothing paid back to the account', () => {
    const root = render([RELAY_SWAP_APPROVE, RELAY_SWAP], {
      walletAddress: RELAY_SWAP_ACCOUNT,
      assetsOut: [usdcOut],
      assetsIn: [],
      assetPreviewSimulated: true,
    });
    expect(title(root)).toBe('Swap');
    expect(root.textContent).not.toContain('You get');
    expect(root.textContent).not.toContain(NOTHING_ARRIVES);
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it('shows an unpinned token and native dust that a clean simulation sees arrive, with no nothing-arrives note', () => {
    const nvdaxIn: AssetDelta = {
      address: '0x2222222222222222222222222222222222222222',
      symbol: 'NVDAx',
      decimals: 18,
      diff: 5_000_000_000_000_000n,
      direction: 'in',
      amountFormatted: '0.005',
      isNative: false,
    };
    const dustIn: AssetDelta = { ...ethIn, diff: 1n, amountFormatted: '0.000000000000000001' };
    const root = render([RELAY_SWAP_APPROVE, RELAY_SWAP], {
      walletAddress: RELAY_SWAP_ACCOUNT,
      assetsOut: [usdcOut],
      assetsIn: [nvdaxIn, dustIn],
      assetPreviewSimulated: true,
    });
    expect(column(root, 'You get')).toContain('NVDAx');
    expect(root.textContent).not.toContain(NOTHING_ARRIVES);
  });

  it('says nothing about what arrives while the simulation runs', () => {
    const root = render([RELAY_SWAP_APPROVE, RELAY_SWAP], { walletAddress: RELAY_SWAP_ACCOUNT });
    expect(root.textContent).not.toContain('You get');
  });

  it('says nothing about what arrives when the simulation failed', () => {
    const root = render([RELAY_SWAP_APPROVE, RELAY_SWAP], {
      walletAddress: RELAY_SWAP_ACCOUNT,
      assetsOut: [],
      assetsIn: [],
      assetPreviewSimulated: true,
      assetPreviewError: true,
    });
    expect(root.textContent).not.toContain('Could not simulate');
    expect(root.textContent).not.toContain('You get');
  });

  it('says nothing about what arrives when the simulation sees the batch revert', () => {
    const root = render([RELAY_SWAP_APPROVE, RELAY_SWAP], {
      walletAddress: RELAY_SWAP_ACCOUNT,
      assetsOut: [],
      assetsIn: [],
      assetPreviewSimulated: true,
      assetPreviewWillRevert: true,
    });
    expect(root.textContent).not.toContain('likely to fail');
    expect(root.textContent).not.toContain(NOTHING_ARRIVES);
  });
});

describe('TransactionDialog prices on the generic screen', () => {
  const CHAIN_SOL = '0x000000000000000000000000000000000000ad01';
  const tokenIn = (address: string, symbol: string): AssetDelta => ({
    address,
    symbol,
    decimals: 6,
    diff: 10_000_000n,
    direction: 'in',
    amountFormatted: '10',
    isNative: false,
  });
  const plainCall: BridgeCall = { chainId: 8453, to: OTHER, value: '0x0', data: '0x12345678' };

  it('prices a token pinned at its address on the chain of the request', async () => {
    const root = await renderLive([plainCall], { assetsIn: [tokenIn(BASE_USDC.toLowerCase(), 'USDC')] });
    expect(column(root, 'You get')).toContain('$10.00');
  });

  it('does not price a token outside the table by the symbol it reports, and adds no note', async () => {
    const root = await renderLive([plainCall], { assetsIn: [tokenIn(CHAIN_SOL, 'USDC')] });
    expect(column(root, 'You get')).toContain('USDC');
    expect(column(root, 'You get')).not.toContain('$');
    expect(column(root, 'You get')).not.toContain('Unverified token, so no USD value.');
  });
});

describe('TransactionDialog while the bridge table settles', () => {
  const confirm = (root: HTMLElement) =>
    [...root.querySelectorAll('button')].find((button) => button.textContent === 'Confirm');

  it.each([
    [false, true],
    [true, false],
  ])('when the table settled is %s, then Confirm disabled is %s', async (settled, disabled) => {
    table.settled = settled;
    const root = await renderLive([approve(SPOKE_POOL), ACROSS_CALLS.prod]);
    table.settled = true;
    expect(confirm(root)?.disabled).toBe(disabled);
  });
});

describe('TransactionDialog with a bridge into a token outside the table', () => {
  const BOUGHT = '0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec';
  const confirm = (root: HTMLElement) =>
    [...root.querySelectorAll('button')].find((b) => b.textContent === 'Confirm') as HTMLButtonElement;
  const batch = [approve(SPOKE_POOL), ACROSS_CALLS.usdcToNvdaFee];

  afterEach(() => {
    chain.tokens = {};
    chain.hang = false;
  });

  it('shows the amount in the token units, with no notice about the token, and leaves Confirm enabled', async () => {
    chain.tokens[BOUGHT] = { symbol: 'AAPL', decimals: 18n };
    const root = await renderLive(batch);
    const get = column(root, 'They get');
    expect(get).toContain('AAPL');
    expect(get).not.toContain('unverified');
    expect(get).toMatch(/≥ 0\.0128/);
    expect(root.textContent).not.toContain('base units');
    await open(root);
    expect(root.textContent).not.toContain('has not verified the token');
    const notices = root.querySelector('[role="alert"]');
    expect(notices).not.toBeNull();
    expect(notices?.textContent).not.toContain('AAPL');
    expect(confirm(root).disabled).toBe(false);
  });

  it('leaves Confirm enabled while the token has not answered, showing base units', async () => {
    chain.hang = true;
    const root = await renderLive(batch);
    expect(confirm(root).disabled).toBe(false);
    expect(column(root, 'They get')).toContain('base units');
  });

  it('when the token cannot be read, then it reads in base units and Confirm is enabled', async () => {
    const root = await renderLive(batch);
    expect(column(root, 'They get')).toContain('≥ 12801829359864708 base units');
    expect(root.textContent).not.toContain('unverified');
    expect(root.textContent).not.toContain('does not know the token');
    expect(confirm(root).disabled).toBe(false);
  });
});

describe('TransactionDialog with bridge calls it cannot read', () => {
  const ATTACKER = '0x2222222222222222222222222222222222222222';
  const APPROVAL_1 = `This screen cannot read the approval in step 1. ${RAW}`;
  const DEPOSIT_2 = `This screen cannot confirm where the deposit in step 2 sends the funds. ${RAW}`;
  const DEPOSIT_3 = `This screen cannot confirm where the deposit in step 3 sends the funds. ${RAW}`;
  const APPROVALS_1_3 = `This screen cannot read the approvals in steps 1 and 3. ${RAW}`;
  const DEPOSITS_2_4 = `This screen cannot confirm where the deposits in steps 2 and 4 send the funds. ${RAW}`;
  const DEPOSITS_ALL = `This screen cannot confirm where the deposits in steps 1, 2, 3, 4, 5, 6, 7 and 8 send the funds. ${RAW}`;
  const DEPOSIT_ONLY = `This screen cannot confirm where this deposit sends the funds. ${RAW}`;
  // Relay reads its calldata exactly, so a trailing byte makes a Relay call unreadable.
  const tail = (call: BridgeCall): BridgeCall => ({ ...call, data: call.data + '00' });
  const paid = (call: BridgeCall): BridgeCall => ({ ...call, value: '1' });

  const steps = (root: HTMLElement) =>
    [...root.querySelectorAll('[data-slot="accordion-item"]')].filter(
      (item) => item.querySelector('button')?.textContent !== 'Details'
    );
  const labels = (root: HTMLElement) => headerIcons(root).map((e) => e.getAttribute('aria-label'));
  const marked = (step: Element) => step.querySelector('[aria-label="Unreadable call"]') !== null;

  it('given a readable deposit and an approve that sends USDC to an attacker, then it is a yellow outside-call notice and no red line', () => {
    const root = render([{ ...approve(ATTACKER), to: BASE_USDC }, ACROSS_CALLS.prod]);
    expect(yellow(root)).toContain(`Step 1 approves ${ATTACKER} to spend USDC. Check it before you confirm.`);
    expect(headerIcons(root)).toHaveLength(0);
  });

  it('given a readable deposit and an Across approve it cannot read, then a header icon and only that step is marked', () => {
    const root = render([paid(approve(SPOKE_POOL)), ACROSS_CALLS.prod]);
    expect(labels(root)).toEqual([APPROVAL_1]);
    expect(steps(root).map(marked)).toEqual([true, false]);
  });

  it('given a readable approve and a deposit it cannot read, then the deposit step carries the mark', () => {
    const root = render([approve(SPOKE_POOL), cut(ACROSS_CALLS.prod)]);
    expect(labels(root)).toEqual([DEPOSIT_2]);
    expect(steps(root).map(marked)).toEqual([false, true]);
  });

  it('given approvals and deposits unreadable on two steps each, then one header icon explaining both', () => {
    const root = render([
      paid(approve(SPOKE_POOL)),
      cut(ACROSS_CALLS.prod),
      paid(RELAY_USDC_APPROVE),
      tail(RELAY_USDC_DEPOSIT),
    ]);
    expect(labels(root)).toEqual([`${APPROVALS_1_3} ${DEPOSITS_2_4}`]);
    expect(steps(root).map(marked)).toEqual([true, true, true, true]);
  });

  it('given eight unreadable Across steps, then still one header icon', () => {
    const root = render(Array.from({ length: 8 }, () => cut(ACROSS_CALLS.prod)));
    expect(labels(root)).toEqual([DEPOSITS_ALL]);
    expect(steps(root).filter(marked)).toHaveLength(8);
  });

  it('given a readable transfer and a later step it cannot read, then the summary shows with the icon above it', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod, cut(ACROSS_CALLS.prod)]);
    expect(labels(root)).toEqual([DEPOSIT_3]);
    expect(before(headerIcons(root)[0], box(root, 'You send'))).toBe(true);
    expect(steps(root).map(marked)).toEqual([false, false, true]);
  });

  it('given an unreadable call beside notices, then both show and no text line carries the unreadable call', () => {
    const extra: BridgeCall = { chainId: 8453, to: ATTACKER, data: '0x12345678' };
    const root = render([approve(SPOKE_POOL), cut(ACROSS_CALLS.prod), RELAY_USDC_DEPOSIT, extra]);
    expect(notice(root, `Step 4 calls ${ATTACKER} outside the bridge. Check it before you confirm.`)).toBeDefined();
    expect(labels(root)).toHaveLength(1);
    expect(visibleText(root)).not.toMatch(RED);
  });

  it('given a single call it cannot read, then the header icon and its calldata card mark show', () => {
    const root = render([cut(ACROSS_CALLS.prod)]);
    expect(labels(root)).toEqual([DEPOSIT_ONLY]);
    expect(steps(root).map(marked)).toEqual([true]);
  });

  it('given a single readable call, then there is no icon and no alert', () => {
    const root = render([approve(SPOKE_POOL)]);
    expect(steps(root).map(marked)).toEqual([false]);
    expect(headerIcons(root)).toHaveLength(0);
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it('given a readable bridge batch, then no icon renders', () => {
    const root = render([approve(SPOKE_POOL), ACROSS_CALLS.prod]);
    expect(headerIcons(root)).toHaveLength(0);
    expect(root.querySelector('[role="alert"]')).toBeNull();
  });

  it('renders no red text line, and the header icon is a labelled button', () => {
    const root = render([approve(SPOKE_POOL), cut(ACROSS_CALLS.prod)]);
    expect(root.querySelector('p.text-destructive')).toBeNull();
    expect(visibleText(root)).not.toMatch(RED);
    const [icon] = headerIcons(root);
    expect(icon.tagName.toLowerCase()).toBe('button');
    expect(icon.querySelector('svg')).not.toBeNull();
    expect(icon.getAttribute('aria-label')).toBe(DEPOSIT_2);
    const mark = steps(root)[1].querySelector('[aria-label="Unreadable call"]');
    expect(mark?.tagName.toLowerCase()).toBe('svg');
    expect(mark?.getAttribute('role')).toBe('img');
    expect(mark?.closest('button')).not.toBeNull();
  });

  it('opens a popover with the explanation when the header icon is clicked', async () => {
    const root = await renderLive([approve(SPOKE_POOL), cut(ACROSS_CALLS.prod)]);
    const [icon] = headerIcons(root);
    await act(async () => {
      icon.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const popover = document.querySelector('[data-slot="popover-content"]');
    expect(popover?.textContent).toBe(icon.getAttribute('aria-label'));
    expect(popover?.textContent).toContain('step 2');
    expect(popover?.closest('[role="dialog"]')).not.toBeNull();
  });

  it('announces the unreadable state to screen readers without showing it', () => {
    const root = render([
      paid(approve(SPOKE_POOL)),
      cut(ACROSS_CALLS.prod),
      paid(RELAY_USDC_APPROVE),
      tail(RELAY_USDC_DEPOSIT),
    ]);
    const status = root.querySelector('[role="status"]');
    expect(status?.classList.contains('sr-only')).toBe(true);
    expect(status?.textContent).toBe(`${APPROVALS_1_3} ${DEPOSITS_2_4}`);
    expect(render([approve(SPOKE_POOL), ACROSS_CALLS.prod]).querySelector('[role="status"]')).toBeNull();
  });

  type Kind = { call: BridgeCall; unreadable?: 'across' | 'relay' };
  const KINDS: Kind[] = [
    { call: approve(SPOKE_POOL) },
    { call: paid(approve(SPOKE_POOL)), unreadable: 'across' },
    { call: ACROSS_CALLS.prod },
    { call: cut(ACROSS_CALLS.prod), unreadable: 'across' },
    { call: RELAY_USDC_APPROVE },
    { call: paid(RELAY_USDC_APPROVE), unreadable: 'relay' },
    { call: RELAY_USDC_DEPOSIT },
    { call: tail(RELAY_USDC_DEPOSIT), unreadable: 'relay' },
    { call: { chainId: 8453, to: ATTACKER, data: '0x12345678' } },
  ];

  it('for any batch, one header icon when any step is unreadable, and a mark on exactly the unreadable steps', () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...KINDS), { minLength: 1, maxLength: 6 }), (batch) => {
        const root = render(batch.map((kind) => kind.call));
        expect(headerIcons(root)).toHaveLength(batch.some((kind) => kind.unreadable) ? 1 : 0);
        expect(steps(root).map(marked)).toEqual(batch.map((kind) => !!kind.unreadable));
      }),
      { numRuns: 60 }
    );
  }, 30_000);
});

describe('TransactionDialog with an Across deposit and the quote Across signed for it', () => {
  const { erc20, native, robinhood } = ACROSS_ATTESTED_QUOTES;
  const signed = (quote: typeof erc20) => ({ jawAcrossOrder: { optional: true, attestation: quote.attestation } });
  const ACROSS_HIDDEN =
    'Across keeps the destination chain and the recipient in an order outside this transaction. This screen cannot show them. Confirm only if you started this transfer yourself.';
  const confirm = (root: HTMLElement) =>
    [...root.querySelectorAll('button')].find((b) => b.textContent === 'Confirm') as HTMLButtonElement;
  const details = async (root: HTMLElement) => {
    const trigger = [...root.querySelectorAll('button')].find((b) => b.textContent === 'Details');
    await act(async () => trigger?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    return [...root.querySelectorAll('dt')].map((dt) => `${dt.textContent}: ${dt.nextElementSibling?.textContent}`);
  };
  const checked = async (
    quote: typeof erc20,
    { calls = quote.calls, walletAddress = ACROSS_QUOTE_DEPOSITOR as string } = {}
  ) => {
    const root = await renderLive(calls, { walletAddress, capabilities: signed(quote) });
    await vi.waitFor(() => expect(confirm(root).disabled).toBe(false));
    return root;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ACROSS_QUOTES_LIVE_AT);
  });

  afterEach(() => {
    chain.tokens = {};
    vi.useRealTimers();
  });

  it('reads like a verified Relay order: the chain, at least the signed minimum, and no stated refund', async () => {
    const root = await checked(erc20);
    expect(title(root)).toBe('Swap');
    expect(column(root, 'You send')).toMatch(/USDC.*−10/);
    expect(column(root, 'You get')).toContain('≥ 9.89');
    expect(column(root, 'You get')).toContain('on Arbitrum');
    expect(yellow(root)).toEqual([]);
    expect(red(root)).toEqual([]);
    expect(await details(root)).toEqual(['Recipient: This account', 'Refund: Not stated', 'Order: 0xaba4…aec5']);
  });

  it('names the chain a signed refund pays out on', async () => {
    const root = await checked(native);
    expect(column(root, 'You get')).toContain('≥ 0.0049');
    expect(await details(root)).toEqual([
      'Recipient: This account',
      'Refund on Base: This account',
      'Order: 0x86d2…0ae3',
    ]);
  });

  it('reads the same when the batch resets the allowance to zero before the signed approve', async () => {
    const [signedApprove] = erc20.calls;
    const reset = { ...signedApprove, data: `0x095ea7b3${word(signedApprove.data.slice(34, 74))}${word('0')}` };
    const root = await checked(erc20, { calls: [reset, ...erc20.calls] });
    expect(title(root)).toBe('Swap');
    expect(yellow(root)).toEqual([]);
    expect(red(root)).toEqual([]);
  });

  it('reads a native deposit whose value arrives as a hex quantity', async () => {
    const [store] = native.calls;
    const root = await checked(native, { calls: [{ ...store, value: `0x${BigInt(store.value).toString(16)}` }] });
    expect(title(root)).toBe('Swap');
    expect(column(root, 'You get')).toContain('≥ 0.0049');
  });

  it('reads a token outside the table from its chain once the quote is verified', async () => {
    chain.tokens['0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec'] = { symbol: 'AAPL', decimals: 18n };
    const root = await checked(robinhood);
    expect(title(root)).toBe('Swap');
    expect(column(root, 'You get')).toMatch(/AAPL.*≥ 0\.3348/);
    expect(yellow(root)).toEqual([]);
  });

  it('shows the terms with the amount in base units and no notice when the token they pay out in cannot be read', async () => {
    const root = await checked(robinhood);
    expect(title(root)).toBe('Swap');
    expect(yellow(root)).toEqual([]);
    expect(column(root, 'You get on Robinhood Chain')).toContain('≥ 334811360978098553 base units');
    expect(column(root, 'You get on Robinhood Chain')).not.toContain('Could not read this token.');
  });

  it('falls back to the hidden-terms notice once the quote expires', async () => {
    vi.setSystemTime(Number(erc20.attestation.typedData.message.expiresAt) * 1000);
    const root = await checked(erc20);
    expect(title(root)).toBe('Swap');
    expect(yellow(root)).toEqual([ACROSS_HIDDEN]);
    expect(root.textContent).not.toContain('You get');
  });

  it('falls back to the hidden-terms notice when the dialog stays open until the quote expires', async () => {
    // useFakeTimers does nothing while the Date-only fake from beforeEach is installed.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(ACROSS_QUOTES_LIVE_AT);
    const root = await checked(erc20);
    expect(title(root)).toBe('Swap');
    expect(column(root, 'You get')).toContain('on Arbitrum');

    const expiry = Number(erc20.attestation.typedData.message.expiresAt) * 1000;
    await act(async () => vi.advanceTimersByTime(expiry - 1000 - Date.now()));
    expect(column(root, 'You get')).toContain('on Arbitrum');
    expect(yellow(root)).toEqual([]);
    await act(async () => vi.advanceTimersByTime(1000));
    expect(title(root)).toBe('Swap');
    expect(yellow(root)).toEqual([ACROSS_HIDDEN]);
    expect(root.textContent).not.toContain('You get');
    expect(confirm(root).disabled).toBe(false);
  });

  it('shows the check of the request on screen, not a late answer for the one it replaced', async () => {
    let release: () => void = () => undefined;
    quoteCheck.hold = new Promise((resolve) => (release = resolve));
    const props = { walletAddress: ACROSS_QUOTE_DEPOSITOR };
    const root = await renderLive(erc20.calls, { ...props, capabilities: signed(erc20) });
    const stale = quoteCheck.held;
    await act(async () => live.at(-1)?.render(dialog(erc20.calls, { ...props, capabilities: signed(native) })));
    await vi.waitFor(() => expect(confirm(root).disabled).toBe(false));

    await act(async () => {
      release();
      expect(await stale).toMatchObject({ orderId: erc20.attestation.typedData.message.orderId });
    });
    expect(title(root)).toBe('Swap');
    expect(yellow(root)).toEqual([ACROSS_HIDDEN]);
  });

  it('keeps the hidden-terms notice when the quote was not signed for this account', async () => {
    const root = await checked(erc20, { walletAddress: SIGNER });
    expect(title(root)).toBe('Swap');
    expect(yellow(root)).toEqual([ACROSS_HIDDEN]);
    expect(root.textContent).not.toContain('You get');
  });

  it('keeps Confirm disabled until the signature is checked', () => {
    const props = { walletAddress: ACROSS_QUOTE_DEPOSITOR };
    expect(confirm(render(erc20.calls, { ...props, capabilities: signed(erc20) })).disabled).toBe(true);
    expect(confirm(render(erc20.calls, props)).disabled).toBe(false);
  });
});
