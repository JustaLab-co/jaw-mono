// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { privateKeyToAccount } from 'viem/accounts';
import { identityKey } from '../../utils';
import { ACROSS_CALLS, RELAY_USDC_APPROVE, SIGNER } from '../../utils/bridgeCalls/fixtures';
import { baseArbitrumPolymerMcp } from '../../utils/bridgeCalls/lifi.fixtures';
import {
  ACROSS_ATTESTED_QUOTES,
  ACROSS_QUOTES_LIVE_AT,
  ACROSS_QUOTE_DEPOSITOR,
} from '../../utils/bridgeCalls/acrossAttestation.fixtures';
import { snapshotContracts, type BridgeContracts } from '../../utils/bridgeCalls/table';
import type { BridgeCall } from '../../utils/bridgeCalls/view';

const anvilFirstKey = vi.hoisted(() => '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as const);
vi.mock('../../utils/bridgeCalls/contracts', async (original) => {
  const { privateKeyToAccount } = await import('viem/accounts');
  return {
    ...(await original<typeof import('../../utils/bridgeCalls/contracts')>()),
    PINNED_ACROSS_QUOTE_SIGNER: privateKeyToAccount(anvilFirstKey).address,
  };
});
const table = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../../hooks/useBridgeContracts', () => ({
  useBridgeContracts: () => ({ contracts: table.current as BridgeContracts, settled: true }),
}));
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
// The close button and a click outside go through the shell, so the stand-in keeps both.
vi.mock('../ShellDialog', () => ({
  ShellDialog: (props: { children: ReactNode; onClose?: () => void; onOpenChange?: (open: boolean) => void }) => (
    <div>
      <button onClick={props.onClose}>X</button>
      <button onClick={() => props.onOpenChange?.(false)}>Outside</button>
      {props.children}
    </div>
  ),
}));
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

const word = (id: number) => id.toString(16).padStart(64, '0');
const VALID = ACROSS_CALLS.usdcNofee;
const MIXED: BridgeCall = {
  ...VALID,
  data: VALID.data
    ?.toLowerCase()
    .replaceAll(word(42161), word(11155111))
    .replaceAll('af88d065e77c8cc2239327c5edb3a432268e5831', '1c7d4b196cb0c7b01d743fbc6116a902379c7238'),
};
const REASON = 'This bridge mixes a real network and a test network: Base and Sepolia. Use networks of the same kind.';

type Props = Parameters<typeof TransactionDialog>[0];
const onCancel = vi.fn();
const onOpenChange = vi.fn();
const live: Root[] = [];

const dialog = (transactions: BridgeCall[], extra: Partial<Props> = {}) => (
  <TransactionDialog
    open
    onOpenChange={onOpenChange}
    transactions={transactions}
    walletAddress={SIGNER}
    gasFee="0"
    gasFeeLoading={false}
    gasEstimationError=""
    sponsored
    onConfirm={async () => undefined}
    onCancel={onCancel}
    isProcessing={false}
    networkName="Base"
    mainnetRpcUrl=""
    {...extra}
  />
);
async function render(transactions: BridgeCall[], extra?: Partial<Props>) {
  const root = document.createElement('div');
  const react = createRoot(root);
  live.push(react);
  const show = (calls: BridgeCall[], next?: Partial<Props>) => act(async () => react.render(dialog(calls, next)));
  await show(transactions, extra);
  return { root, show };
}
const button = (root: HTMLElement, ...names: string[]) =>
  [...root.querySelectorAll('button')].find((b) => names.includes(b.textContent ?? '')) as HTMLButtonElement;
const confirm = (root: HTMLElement) => button(root, 'Confirm', 'Execute');

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  table.current = snapshotContracts();
});
afterEach(() => {
  act(() => live.splice(0).forEach((root) => root.unmount()));
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('given a request with a bridge that mixes a real and a test network', () => {
  it.each<[string, BridgeCall[], Partial<Props>]>([
    ['alone', [MIXED], {}],
    ['after an approve and a valid bridge', [RELAY_USDC_APPROVE, VALID, MIXED], {}],
    ['before a valid bridge', [MIXED, VALID], {}],
    ['through a permission whose granter is not known', [MIXED], { onBehalfOfLoading: true }],
    ['with no account loaded', [MIXED], { walletAddress: '' }],
  ])('when it comes %s, then Confirm is off and the reason is on screen', async (_, calls, extra) => {
    const { root } = await render(calls, extra);
    expect(confirm(root).disabled).toBe(true);
    expect(root.textContent).toContain(REASON);
  });

  it.each(['Cancel', 'X', 'Outside'])(
    'when the person closes it with %s, then the host gets the reason once',
    async (name) => {
      const { root } = await render([MIXED]);
      act(() => button(root, name).click());
      expect(onCancel.mock.calls).toEqual([[REASON]]);
      expect(onOpenChange).not.toHaveBeenCalled();
    }
  );

  it('when it is a LI.FI call the screen cannot read, then the person and the host still get the reason', async () => {
    const { chainId, to, data, value } = baseArbitrumPolymerMcp;
    const mixed = { chainId, to, value, data: data.toLowerCase().replaceAll(word(42161), word(11155111)) };
    const { root } = await render([mixed]);
    expect(root.textContent).toContain(REASON);
    act(() => button(root, 'Cancel').click());
    expect(onCancel.mock.calls).toEqual([[REASON]]);
  });

  it('when the account, the order and the calls change under it, then Confirm stays off', async () => {
    const { root, show } = await render([MIXED]);
    for (const next of [
      { walletAddress: '' },
      { onBehalfOfLoading: true },
      { capabilities: { jawAcrossOrder: {} } },
      {},
    ]) {
      await show([VALID], next);
      expect(confirm(root).disabled).toBe(true);
    }
  });

  it('when a later table no longer reads the bridge, then it stays refused until the dialog closes', async () => {
    const { root, show } = await render([MIXED]);
    const { version, chains } = snapshotContracts();
    const { BridgeContracts } = await import('../../utils/bridgeCalls/table');
    table.current = new BridgeContracts({
      version,
      chains: { ...chains, 8453: { ...chains[8453], across: undefined } },
    });
    await show([MIXED]);
    expect(confirm(root).disabled).toBe(true);
    expect(root.textContent).toContain(REASON);

    await show([VALID], { open: false });
    await show([VALID]);
    expect(confirm(root).disabled).toBe(false);
    expect(root.textContent).not.toContain(REASON);
  });
});

describe('given a request with a bridge between networks of the same kind', () => {
  it('when it shows, then it can be confirmed and closing it is a plain cancel', async () => {
    const { root } = await render([VALID]);
    expect(confirm(root).disabled).toBe(false);
    act(() => button(root, 'Cancel').click());
    expect(onCancel.mock.calls).toEqual([[undefined]]);
    act(() => button(root, 'Outside').click());
    expect(onOpenChange.mock.calls).toEqual([[false]]);
  });
});

describe('given an Across order signed to a test network', () => {
  const { erc20 } = ACROSS_ATTESTED_QUOTES;
  const expiry = Number(erc20.attestation.typedData.message.expiresAt) * 1000;
  type Message = typeof erc20.attestation.typedData.message;
  const mixedOrder = async (edit: (message: Message) => void = () => undefined) => {
    const attestation = structuredClone(erc20.attestation);
    attestation.typedData.message.destination.token.chainId = '11155111';
    edit(attestation.typedData.message);
    attestation.signature = await privateKeyToAccount(anvilFirstKey).signTypedData(attestation.typedData as never);
    return { capabilities: { jawAcrossOrder: { optional: true, attestation } } };
  };
  const refused = (root: HTMLElement) => vi.waitFor(() => expect(root.textContent).toContain(REASON));

  const other = { chainId: 8453, to: SIGNER, value: '1', data: '0x' };
  it.each<[string, BridgeCall[]]>([
    ['one more call after it', [...erc20.calls, other]],
    ['one more call before it', [other, ...erc20.calls]],
    ['a valid bridge before it', [VALID, ...erc20.calls]],
  ])('when the batch has %s, then it is refused too', async (_, calls) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ACROSS_QUOTES_LIVE_AT);
    const { root } = await render(calls, { walletAddress: ACROSS_QUOTE_DEPOSITOR, ...(await mixedOrder()) });
    await act(async () => refused(root));
    expect(confirm(root).disabled).toBe(true);
  });

  it.each<[string, (message: Message) => void]>([
    [
      'an action at the destination',
      (m) =>
        (m.destination.actions = [
          { target: SIGNER, functionSignature: 'f()', args: '0x', value: '0', allowFailure: false, substitutions: [] },
        ] as never),
    ],
    [
      'a signed message',
      (m) => (m.funding.messages = [{ chainId: '8453', digest: `0x${'ab'.repeat(32)}`, index: '2' }] as never),
    ],
  ])('when it has %s, then it is refused too', async (_, edit) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(ACROSS_QUOTES_LIVE_AT);
    const { root } = await render(erc20.calls, { walletAddress: ACROSS_QUOTE_DEPOSITOR, ...(await mixedOrder(edit)) });
    await act(async () => refused(root));
    expect(confirm(root).disabled).toBe(true);
  });

  it('when the order expires with the dialog open, then the reason stays', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(ACROSS_QUOTES_LIVE_AT);
    const { root } = await render(erc20.calls, { walletAddress: ACROSS_QUOTE_DEPOSITOR, ...(await mixedOrder()) });
    await act(async () => refused(root));
    await act(async () => vi.advanceTimersByTime(expiry - Date.now() + 1000));
    expect(root.textContent).toContain(REASON);
    expect(confirm(root).disabled).toBe(true);
  });

  it.each([
    ['no account is loaded', '', ACROSS_QUOTES_LIVE_AT],
    ['it was signed for another account', SIGNER, ACROSS_QUOTES_LIVE_AT],
    ['it had already expired', ACROSS_QUOTE_DEPOSITOR, expiry],
  ])('when %s, then it is refused too, with Confirm off from the start', async (_, walletAddress, now) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const { root } = await render(erc20.calls, { walletAddress, ...(await mixedOrder()) });
    expect(confirm(root).disabled).toBe(true);
    await act(async () => refused(root));
    expect(confirm(root).disabled).toBe(true);
  });
});
