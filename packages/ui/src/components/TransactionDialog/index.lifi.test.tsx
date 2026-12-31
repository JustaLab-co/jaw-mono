// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { decodeFunctionData, encodeFunctionData, parseAbi, type Hex } from 'viem';
import type { ReactNode } from 'react';
import { identityKey } from '../../utils';
import { BRIDGE_CHAINS } from '../../utils/bridgeCalls/contracts';
import {
  baseSepoliaUsdcWeth,
  baseSepoliaSepoliaAcross,
  baseUsdcWeth,
  LIFI_UNREAD_CALLS,
  robinhoodUsdgWeth,
  type LifiQuoteFixture,
} from '../../utils/bridgeCalls/lifi.fixtures';
import { overlay } from '../../utils/bridgeCalls/overlay';
import { parse } from '../../utils/bridgeCalls/parse';
import { BridgeContracts } from '../../utils/bridgeCalls/table';
import type { BridgeCall } from '../../utils/bridgeCalls/view';

// `live` swaps in a table as load.ts builds it from what the proxy serves.
const table = vi.hoisted(() => ({ live: undefined as unknown }));
vi.mock('../../hooks/useBridgeContracts', async (original) => {
  const real = await original<typeof import('../../hooks/useBridgeContracts')>();
  return {
    ...real,
    useBridgeContracts: (apiKey?: string) => ({
      ...real.useBridgeContracts(apiKey),
      ...(table.live ? { contracts: table.live } : {}),
      settled: true,
    }),
  };
});
vi.mock('../../utils/publicClient', async (original) => {
  const real = await original<typeof import('../../utils/publicClient')>();
  const { createPublicClient, custom } = await import('viem');
  const client = createPublicClient({ transport: custom({ request: async () => '0x' }, { retryCount: 0 }) });
  return { ...real, getJawPublicClient: () => client };
});
vi.mock('../../hooks', () => ({ useChainIconURI: () => undefined, useFeeTokenPrice: () => undefined }));
vi.mock('../../utils/tokenPrice', () => ({ fetchTokenPrice: async (s: string) => ({ USDC: 1, WETH: 3000 })[s] ?? 0 }));
vi.mock('../../hooks/useChainIcons', () => ({ useChainIcons: () => ({}) }));
vi.mock('../../hooks/useDecodedCalldata', () => ({
  useDecodedCalldata: () => ({ clearSigned: null, decoded: null, isLoading: false }),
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

const BLOCKED = 'This screen cannot read this LI.FI call, so it cannot be confirmed.';
const OTHER = '0x2222222222222222222222222222222222222222';

const word = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const approve = (f: LifiQuoteFixture, amount = f.fromAmount): BridgeCall => ({
  chainId: f.chainId,
  to: f.fromToken,
  data: '0x095ea7b3' + word(f.to) + word(amount.toString(16)),
  value: '0x0',
});
const swap = (f: LifiQuoteFixture): BridgeCall => ({ chainId: f.chainId, to: f.to, data: f.data, value: f.value });
// LI.FI's own Base Sepolia diamond, called with a swap to the native coin, which the screen does not read.
const unread = { ...LIFI_UNREAD_CALLS[1] };

type Extra = Partial<Parameters<typeof TransactionDialog>[0]>;
const live: Root[] = [];
afterEach(() =>
  act(() => {
    live.splice(0).forEach((root) => root.unmount());
    table.live = undefined;
  })
);

async function render(transactions: BridgeCall[], extra: Extra = {}) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = document.createElement('div');
  const react = createRoot(root);
  live.push(react);
  await act(async () =>
    react.render(
      <TransactionDialog
        open
        onOpenChange={() => undefined}
        transactions={transactions}
        walletAddress={baseUsdcWeth.receiver}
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
    )
  );
  return root;
}

const title = (root: HTMLElement) => root.querySelector('h2')?.textContent;
const confirm = (root: HTMLElement) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent === 'Confirm' || b.textContent === 'Execute') as
    | HTMLButtonElement
    | undefined;
const visible = (root: HTMLElement) => {
  const copy = root.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('.sr-only').forEach((e) => e.remove());
  return copy.textContent ?? '';
};
// A transfer to another chain heads its receive side with the chain, as in "You get on Arbitrum".
const isHeading = (text: string | null, heading: string) => text === heading || !!text?.startsWith(`${heading} on `);
// The column's text without its heading, so a check for "on Arbitrum" reads the chain badge.
const column = (root: HTMLElement, heading: string) => {
  const head = [...root.querySelectorAll('.text-heading')].find((e) => isHeading(e.textContent, heading));
  return head?.closest('.rounded-box')?.textContent?.replace(head.textContent ?? '', '') ?? '';
};
const notices = (root: HTMLElement) => [...root.querySelectorAll('[role="alert"] > p')].map((e) => e.textContent);

describe('TransactionDialog with a LI.FI swap LI.FI quoted', () => {
  it.each([
    ['Base Sepolia', baseSepoliaUsdcWeth],
    ['Base', baseUsdcWeth],
  ])('on %s, shows what the swap takes and the least it pays, and lets the account confirm', async (_, f) => {
    const root = await render([approve(f), swap(f)]);

    expect(title(root)).toBe('Swap');
    expect(root.querySelector('[data-bridge-provider]')?.textContent).toBe('via LI.FI');
    expect(column(root, 'You send')).toMatch(/USDC.*−1\$/);
    expect(column(root, 'You get')).toMatch(/WETH.*≥ 0\.0006\$/);
    expect(visible(root)).not.toContain(BLOCKED);
    expect(notices(root)).toEqual([]);
    expect(confirm(root)?.disabled).toBe(false);
  });

  it('on Robinhood Chain, reads the swap through its own diamond and lets the account confirm', async () => {
    const f = robinhoodUsdgWeth;
    const root = await render([approve(f), swap(f)], { networkName: 'Robinhood Chain' });

    expect(title(root)).toBe('Swap');
    expect(column(root, 'You send')).toMatch(/USDG.*−1/);
    expect(column(root, 'You get')).toMatch(/WETH.*≥ 0\.0006/);
    expect(visible(root)).not.toContain(BLOCKED);
    expect(notices(root)).toEqual([]);
    expect(confirm(root)?.disabled).toBe(false);
  });

  it('on Base Sepolia, shows a bridge to Sepolia through LI.FI and lets the account confirm', async () => {
    const f = baseSepoliaSepoliaAcross;
    const root = await render([approve(f), swap(f)], { walletAddress: f.receiver });

    expect(title(root)).toBe('Swap');
    expect(column(root, 'You send')).toMatch(/USDC.*−1\$/);
    expect(column(root, 'You get')).toMatch(/USDC.*≥ 0\.997/);
    expect(visible(root)).not.toContain(BLOCKED);
    expect(confirm(root)?.disabled).toBe(false);
  });

  it('names the recipient when the swap pays another address', async () => {
    const root = await render([approve(baseUsdcWeth), swap(baseUsdcWeth)], { walletAddress: OTHER });

    expect(notices(root)).toContain(`The recipient is not this account: ${baseUsdcWeth.receiver}.`);
    expect(confirm(root)?.disabled).toBe(false);
  });

  it('warns when the approve lets LI.FI spend more than the swap takes', async () => {
    const root = await render([approve(baseUsdcWeth, 2n ** 256n - 1n), swap(baseUsdcWeth)]);

    expect(notices(root)).toContain(
      'Step 1 lets LI.FI spend more USDC than this batch takes. Check it before you confirm.'
    );
  });
});

describe('TransactionDialog with a LI.FI call it cannot read', () => {
  const calls = [approve(baseSepoliaUsdcWeth), unread];

  it('keeps Confirm disabled and says why next to it', async () => {
    const root = await render(calls);

    expect(confirm(root)?.disabled).toBe(true);
    expect(visible(root)).toContain(BLOCKED);
    expect(title(root)).toBe('Review Transaction');
    expect(root.querySelector('[data-bridge-provider]')).toBeNull();
  });

  it('does not title a lone call it cannot read "Swap", though it goes to the pinned diamond, and keeps Confirm disabled', async () => {
    const root = await render([unread]);

    expect(title(root)).toBe('Review Transaction');
    expect(confirm(root)?.disabled).toBe(true);
    expect(visible(root)).toContain(BLOCKED);
    expect(root.querySelector('[data-bridge-provider]')).toBeNull();
  });

  it('keeps "Review Transaction" for a batch whose first call goes to the pinned diamond', async () => {
    const root = await render([unread, approve(baseSepoliaUsdcWeth)]);

    expect(title(root)).toBe('Review Transaction');
  });

  it('titles a lone value transfer to the pinned diamond as a send, not "Swap"', async () => {
    const root = await render([{ ...unread, data: '0x', value: '0x1' }]);

    expect(title(root)).toBe("You're Sending");
  });

  it('does not title a lone call to the pinned diamond "Swap" while the account it runs as is not known yet', async () => {
    const root = await render([unread], { onBehalfOfLoading: true });

    expect(title(root)).toBe('Review Transaction');
  });

  it('keeps Confirm disabled when the granter of a permission could not be looked up', async () => {
    const root = await render(calls, { permissionProblem: 'lookup-failed', onBehalfOf: undefined });

    expect(confirm(root)?.disabled).toBe(true);
    expect(visible(root)).toContain(BLOCKED);
  });

  it('keeps Confirm disabled while the granter of a permission is loading', async () => {
    const root = await render(calls, { onBehalfOfLoading: true });

    expect(confirm(root)?.disabled).toBe(true);
    expect(visible(root)).toContain(BLOCKED);
  });

  it('keeps Confirm disabled after a live table that names no diamond is loaded', async () => {
    const { lifi, ...chain } = BRIDGE_CHAINS[84532];
    expect(lifi).toBeDefined();
    const parsed = parse({ version: 9, chains: { 84532: chain } });
    if (!parsed.ok) throw new Error(parsed.reason);
    table.live = new BridgeContracts({ version: 9, chains: overlay(BRIDGE_CHAINS, parsed.contracts.chains) });

    const root = await render(calls);

    expect(confirm(root)?.disabled).toBe(true);
    expect(visible(root)).toContain(BLOCKED);
  });

  it('closes Confirm when the batch changes to one with an unread call, and opens it when it changes back', async () => {
    const read = [approve(baseSepoliaUsdcWeth), swap(baseSepoliaUsdcWeth)];
    const root = await render(read);
    const rerender = (transactions: BridgeCall[]) =>
      act(async () =>
        live
          .at(-1)
          ?.render(
            <TransactionDialog
              open
              onOpenChange={() => undefined}
              transactions={transactions}
              walletAddress={baseUsdcWeth.receiver}
              gasFee="0"
              gasFeeLoading={false}
              gasEstimationError=""
              sponsored
              onConfirm={async () => undefined}
              onCancel={() => undefined}
              isProcessing={false}
              networkName="Base"
              mainnetRpcUrl=""
            />
          )
      );
    expect(confirm(root)?.disabled).toBe(false);

    await rerender(calls);
    expect(confirm(root)?.disabled).toBe(true);

    await rerender(read);
    expect(confirm(root)?.disabled).toBe(false);
  });

  it('keeps Confirm disabled when the call to the diamond is the only one', async () => {
    const root = await render([unread]);

    expect(confirm(root)?.disabled).toBe(true);
  });
});

// A deposit that can leave relayers less than ten minutes to fill it does not read, so Confirm stays closed.
describe('TransactionDialog with a LI.FI Across bridge that leaves relayers too little time to fill it', () => {
  const abi = parseAbi([
    'struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }',
    'struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }',
    'struct AcrossV4Data { bytes32 receiverAddress; bytes32 refundAddress; bytes32 sendingAssetId; bytes32 receivingAssetId; uint256 outputAmount; uint128 outputAmountMultiplier; bytes32 exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityParameter; bytes message; }',
    'function swapAndStartBridgeTokensViaAcrossV4(BridgeData bridgeData, SwapData[] swapData, AcrossV4Data acrossData)',
  ]);
  const f = baseSepoliaSepoliaAcross;
  const withDeadline = (seconds: number): BridgeCall => {
    const { args } = decodeFunctionData({ abi, data: f.data as Hex });
    const [bridge, steps, terms] = args;
    const data = encodeFunctionData({
      abi,
      functionName: 'swapAndStartBridgeTokensViaAcrossV4',
      args: [bridge, steps, { ...terms, fillDeadline: terms.quoteTimestamp + seconds, exclusivityParameter: 0 }],
    });
    return { ...swap(f), data };
  };

  it('keeps Confirm disabled and says why next to it', async () => {
    const root = await render([approve(f), withDeadline(4199)], { walletAddress: f.receiver });
    expect(confirm(root)?.disabled).toBe(true);
    expect(visible(root)).toContain(BLOCKED);
    expect(visible(root)).not.toContain('Fill by');
  });

  it('lets the account confirm the same bridge with ten minutes more', async () => {
    const root = await render([approve(f), withDeadline(4200)], { walletAddress: f.receiver });
    expect(confirm(root)?.disabled).toBe(false);
    expect(visible(root)).not.toContain(BLOCKED);
  });
});

describe('TransactionDialog with a LI.FI swap in which one step calls a bridge contract', () => {
  const abi = parseAbi([
    'struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }',
    'function swapTokensMultipleV3ERC20ToERC20(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, SwapData[] swapData)',
  ]);

  it('names nothing to receive, says why and keeps Confirm disabled', async () => {
    const f = baseUsdcWeth;
    const [id, integrator, referrer, receiver, minimum, steps] = decodeFunctionData({ abi, data: f.data as Hex }).args;
    const callTo = BRIDGE_CHAINS[f.chainId].across!.spokePool;
    const data = encodeFunctionData({
      abi,
      functionName: 'swapTokensMultipleV3ERC20ToERC20',
      args: [id, integrator, referrer, receiver, minimum, [steps[0], { ...steps[1], callTo }]],
    });
    const root = await render([approve(f), { ...swap(f), data }]);

    expect(title(root)).toBe('Review Transaction');
    expect(column(root, 'You get')).toBe('');
    expect(visible(root)).not.toContain('≥');
    expect(visible(root)).toContain(BLOCKED);
    expect(confirm(root)?.disabled).toBe(true);
  });
});

// The swap LI.FI quoted on Base, sent through LI.FI's Permit2Proxy, which pulls the USDC and forwards the swap.
describe('TransactionDialog with a LI.FI swap sent through the Permit2Proxy', () => {
  const abi = parseAbi([
    'function callDiamondWithEIP2612Signature(address tokenAddress, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s, bytes diamondCalldata)',
  ]);
  const word = `0x${'cd'.repeat(32)}` as Hex;
  const through = (f: LifiQuoteFixture, amount = f.fromAmount): LifiQuoteFixture => ({
    ...f,
    to: '0x8eEd5E28216C0Bc6F817df40Ae6CA11C2294CC1c',
    data: encodeFunctionData({
      abi,
      functionName: 'callDiamondWithEIP2612Signature',
      args: [f.fromToken, amount, 1_900_000_000n, 27, word, word, f.data],
    }),
  });

  it('shows what the swap takes and the least it pays, and lets the account confirm', async () => {
    const f = through(baseUsdcWeth);
    const root = await render([approve(f), swap(f)]);

    expect(title(root)).toBe('Swap');
    expect(column(root, 'You send')).toMatch(/USDC.*−1\$/);
    expect(column(root, 'You get')).toMatch(/WETH.*≥ 0\.0006\$/);
    expect(visible(root)).not.toContain(BLOCKED);
    expect(notices(root)).toEqual([]);
    expect(confirm(root)?.disabled).toBe(false);
  });

  it('keeps Confirm disabled and says why when the proxy pulls more than the swap takes', async () => {
    const f = through(baseUsdcWeth, baseUsdcWeth.fromAmount + 1n);
    const root = await render([approve(f), swap(f)]);

    expect(confirm(root)?.disabled).toBe(true);
    expect(visible(root)).toContain(BLOCKED);
  });
});
