// @vitest-environment jsdom
// A Safe transaction shown from the Safe's point of view: which Safe, what it does,
// what it changes, and the warnings an owner must see before approving. The Safe reads, the
// simulation and token reads are the network edges, so they are mocked here.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import type { SafeTx } from '@jaw.id/core/internal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.stubGlobal('fetch', async () => {
  throw new Error('offline');
});

const safeState = vi.hoisted(() => ({
  read: { status: 'loading' } as import('../../hooks/useSafeRead').SafeRead,
  asked: [] as (string | undefined)[],
}));
vi.mock('../../hooks/useSafeRead', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/useSafeRead')>()),
  useSafeRead: (safe: string | undefined) => {
    safeState.asked.push(safe);
    return safeState.read;
  },
}));

// Whether the receiver of a value-only call has code: the one read made for it.
const receiver = vi.hoisted(() => ({
  code: 'loading' as import('../../hooks/useHasCode').HasCode,
  asked: [] as (string | undefined)[],
}));
vi.mock('../../hooks/useHasCode', () => ({
  useHasCode: (address: string | undefined) => {
    receiver.asked.push(address);
    return address ? receiver.code : 'loading';
  },
}));

// The run of a single call held to safeTxGas: what it answers, and what it was asked.
const gasCheck = vi.hoisted(() => ({
  result: 'fits' as import('../../hooks/useSafeCallGasCheck').SafeCallGasCheck,
  asked: [] as { enabled: boolean; gas: bigint | null }[],
}));
vi.mock('../../hooks/useSafeCallGasCheck', () => ({
  useSafeCallGasCheck: ({ enabled, gas }: { enabled: boolean; gas: bigint | null }) => {
    gasCheck.asked.push({ enabled, gas });
    return enabled ? gasCheck.result : 'idle';
  },
}));

// A balance change the preview reports, shown as "\u22125" when the preview is on screen.
const SENT = {
  address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e',
  symbol: 'USDC',
  decimals: 6,
  diff: -5_000_000n,
  direction: 'out',
  amountFormatted: '5',
  isNative: false,
};

const SENT_ROW = '\u22125';

const preview = vi.hoisted(() => ({ calls: [] as unknown[], result: {} as Record<string, unknown> }));
vi.mock('../../hooks/useAssetPreview', () => ({
  useAssetPreview: (config: unknown) => {
    preview.calls.push(config);
    return {
      assetsOut: [],
      assetsIn: [],
      error: false,
      loading: false,
      simulated: true,
      willRevert: false,
      ...preview.result,
    };
  },
}));
// What the calldata decodes to: nothing by default, as for an unknown ABI.
const decoding = vi.hoisted(() => ({ decoded: null as unknown }));
vi.mock('../../hooks/useDecodedCalldata', () => ({
  useDecodedCalldata: () => ({ clearSigned: null, decoded: decoding.decoded, isLoading: false }),
}));
vi.mock('../../hooks/useAddressIdentities', async (original) => ({
  ...(await original<typeof import('../../hooks/useAddressIdentities')>()),
  useAddressIdentity: () => null,
  useAddressIdentities: () => ({}),
}));
const tokens = vi.hoisted(() => new Map<string, { decimals: number; symbol: string }>());
vi.mock('../../utils/clearSigning', async (original) => ({
  ...(await original<typeof import('../../utils/clearSigning')>()),
  createTokenResolver: () => async (address: string) => {
    const info = tokens.get(address.toLowerCase());
    return info ? { address, ...info } : null;
  },
}));

import { SafeRequestCall, SafeTxView, safeCallTarget } from './index';
import { intrinsicGas } from '../../utils/safeGas';
import type { SafeRead } from '../../hooks/useSafeRead';

const SAFE: Address = '0xCebA5C17E9E57ac4DCbbc14d1304F4d98876bEF0';
const USDC: Address = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const RECIPIENT: Address = '0x65Dca2A2E86e9a02A4169dCb0D6dE0a8a2D921e0';
const OWNER: Address = '0xaf75c93ec87616FcF06C13baE41DFF436C49740A';
const ZERO: Address = '0x0000000000000000000000000000000000000000';
const SAFE_L2_1_5_0: Address = '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e';
const MULTI_SEND: Address = '0xA83c336B20401Af773B6219BA5027174338D1836';
const TRANSFER: Hex =
  '0xa9059cbb00000000000000000000000065dca2a2e86e9a02a4169dcb0d6de0a8a2d921e000000000000000000000000000000000000000000000000000000000000186a0';

const tx = (overrides: Partial<SafeTx> = {}): Omit<SafeTx, 'nonce'> => ({
  to: USDC,
  value: 0n,
  data: TRANSFER,
  operation: 0,
  safeTxGas: 0n,
  baseGas: 0n,
  gasPrice: 0n,
  gasToken: ZERO,
  refundReceiver: ZERO,
  ...overrides,
});

const readSafe = (nonce = 0n) =>
  (safeState.read = {
    status: 'read',
    version: '1.5.0',
    owners: [OWNER, RECIPIENT, USDC] as Address[],
    threshold: 2n,
    nonce,
    implementation: SAFE_L2_1_5_0,
  });
// What the chain says when the address is not a Safe 1.5.0: not a Safe proxy at all (null), or a
// Safe proxy running another implementation.
const notSafe = (implementation: Address | null = null, answersLikeSafe = true) =>
  (safeState.read = { status: 'notSafe', implementation, answersLikeSafe });
// A MultiSend batch, packed as MultiSendCallOnly reads it.
const packed = (op: number, to: string, value: bigint, data: string) =>
  op.toString(16).padStart(2, '0') +
  to.slice(2).toLowerCase() +
  value.toString(16).padStart(64, '0') +
  ((data.length - 2) / 2).toString(16).padStart(64, '0') +
  data.slice(2);
const multiSend = (...calls: string[]) =>
  encodeFunctionData({ abi: parseAbi(['function multiSend(bytes transactions)']), args: [`0x${calls.join('')}`] });

let root: Root | null = null;
afterEach(() => {
  const mounted = root;
  if (mounted) act(() => mounted.unmount());
  document.body.innerHTML = '';
  root = null;
  preview.calls = [];
  preview.result = {};
  decoding.decoded = null;
  tokens.clear();
  safeState.read = { status: 'loading' };
  receiver.code = 'loading';
  receiver.asked = [];
  gasCheck.result = 'fits';
  gasCheck.asked = [];
});

async function render(element: ReturnType<typeof createElement>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const created = createRoot(container);
  root = created;
  await act(async () => created.render(element));
}

const view = (props: Partial<Parameters<typeof SafeTxView>[0]> = {}) =>
  createElement(SafeTxView, {
    chainId: 84532,
    safe: SAFE,
    tx: tx(),
    nonce: 0n,
    mainnetRpcUrl: 'https://rpc.example',
    nativeSymbol: 'ETH',
    ...props,
  });
const text = () => document.body.textContent ?? '';
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map((a) => a.textContent ?? '');

describe('SafeTxView', () => {
  it('names the Safe and how many owners must approve, without its version', async () => {
    readSafe();
    await render(view());
    expect(text()).toContain('Safe');
    expect(text()).toContain('Safe Action Proposal');
    expect(text()).toContain('2 of 3 owners must approve');
    expect(text()).not.toContain('1.5.0');
  });

  it("simulates the Safe's call from the Safe's address and shows the Safe's balances", async () => {
    readSafe();
    await render(view());
    expect(preview.calls.at(-1)).toMatchObject({
      account: SAFE,
      chainId: 84532,
      enabled: true,
      calls: [{ to: USDC, value: 0n, data: TRANSFER }],
    });
  });

  it('says when the transaction number is already used, and shows no balance changes for it', async () => {
    readSafe(3n);
    await render(view({ nonce: 1n }));
    expect(alerts().join(' ')).toContain('already used transaction number 1, so this transaction can never run');
    // It can never run, so what it would move is not shown beside that.
    expect(preview.calls.at(-1)).toMatchObject({ enabled: false });
  });

  it('still shows balance changes for a transaction that waits on earlier ones', async () => {
    readSafe(3n);
    await render(view({ nonce: 5n }));
    expect(alerts().join(' ')).toContain('This runs only after 2 earlier Safe transactions.');
    expect(preview.calls.at(-1)).toMatchObject({ enabled: true });
  });

  it('shows no balance changes for an address that is not a Safe 1.5.0', async () => {
    notSafe();
    await render(view());
    expect(preview.calls.at(-1)).toMatchObject({ enabled: false });
  });

  it.each([
    ['is a contract', 'code'],
    ["couldn't be read", 'unavailable'],
    ['is still being read', 'loading'],
  ] as const)(
    'warns that a value-only call with no gas fails when the receiver %s, and shows no balance changes',
    async (_, code) => {
      receiver.code = code;
      readSafe();
      await render(view({ tx: tx({ to: RECIPIENT, value: 10n ** 15n, data: '0x', gasPrice: 1n, safeTxGas: 0n }) }));
      expect(receiver.asked.at(-1)).toBe(RECIPIENT);
      expect(alerts().join(' ')).toContain('fails if the receiver is a contract');
      expect(preview.calls.at(-1)).toMatchObject({ enabled: false });
    }
  );

  it('lets a value-only call with no gas to a plain account run: no warning, and its balance changes shown', async () => {
    // The 2300 stipend is enough for an account with no code.
    receiver.code = 'none';
    readSafe();
    await render(view({ tx: tx({ to: RECIPIENT, value: 10n ** 15n, data: '0x', gasPrice: 1n, safeTxGas: 0n }) }));
    expect(alerts().join(' ')).not.toContain('no gas');
    expect(preview.calls.at(-1)).toMatchObject({ enabled: true });
  });

  it('reads no receiver code for a call that gets gas', async () => {
    readSafe();
    await render(view({ tx: tx({ to: RECIPIENT, value: 1n, data: '0x' }) }));
    expect(receiver.asked.every((a) => a === undefined)).toBe(true);
  });

  it('warns that a call with no gas will fail, and shows no balance changes for it', async () => {
    readSafe();
    await render(view({ tx: tx({ gasPrice: 1n, safeTxGas: 0n }) }));
    expect(alerts().join(' ')).toContain('gives its call no gas');
    expect(preview.calls.at(-1)).toMatchObject({ enabled: false });
  });

  it('runs a single call held to safeTxGas, and warns when it runs out there, showing no balance changes', async () => {
    // With gasPrice above 0 Safe gives the call safeTxGas and no more. A shown preview reads
    // its amount here, so its absence says it isn't on screen.
    readSafe();
    gasCheck.result = 'outOfGas';
    preview.result = { gasUsed: [60_000n], assetsOut: [SENT] };
    await render(view({ tx: tx({ gasPrice: 1n, safeTxGas: 20_000n }) }));
    // Held to what the transaction pays before running, plus safeTxGas.
    expect(gasCheck.asked.at(-1)).toEqual({ enabled: true, gas: intrinsicGas(TRANSFER) + 20_000n });
    expect(alerts().join(' ')).toContain(
      'This transaction gives its call 20,000 gas (safeTxGas), which is not enough for it, so what it shows the Safe doing will fail.'
    );
    expect(text()).not.toContain(SENT_ROW);
  });

  it('says nothing about gas when the held run fits, and shows its balance changes', async () => {
    // A call that clears no storage: (gasUsed - 21,000) x 5/4 would have warned at 23,680.
    readSafe();
    preview.result = { gasUsed: [45_047n], assetsOut: [SENT] };
    await render(view({ tx: tx({ gasPrice: 1n, safeTxGas: 23_680n }) }));
    expect(alerts().join(' ')).not.toContain('safeTxGas');
    expect(text()).toContain(SENT_ROW);
  });

  it('shows no balance changes while the held run is still answering', async () => {
    readSafe();
    gasCheck.result = 'checking';
    preview.result = { gasUsed: [60_000n], assetsOut: [SENT] };
    await render(view({ tx: tx({ gasPrice: 1n, safeTxGas: 20_000n }) }));
    expect(text()).not.toContain(SENT_ROW);
  });

  it('falls back to the bounds when the held run could not be simulated', async () => {
    readSafe();
    gasCheck.result = 'unknown';
    const ran = 60_000n - intrinsicGas(TRANSFER);
    preview.result = { gasUsed: [60_000n], assetsOut: [SENT] };
    // Below what the call ran on after its refund: fails for certain.
    await render(view({ tx: tx({ gasPrice: 1n, safeTxGas: ran - 1n }) }));
    expect(alerts().join(' ')).toContain(`but its calls need at least ${ran.toLocaleString('en-US')}`);
    expect(text()).not.toContain(SENT_ROW);
  });

  it('warns that a batch may run out when safeTxGas falls where a refund decides, and keeps its balance changes', async () => {
    readSafe();
    const data = multiSend(packed(0, USDC, 0n, TRANSFER), packed(0, RECIPIENT, 10n ** 15n, '0x'));
    preview.result = { gasUsed: [45_047n, 21_000n], assetsOut: [SENT] };
    const atLeast = 45_047n - intrinsicGas(TRANSFER);
    await render(view({ tx: tx({ to: MULTI_SEND, operation: 1, data, gasPrice: 1n, safeTxGas: atLeast + 1_000n }) }));
    // A batch shares safeTxGas inside MultiSend, so no call is run on its own held to it.
    expect(gasCheck.asked.every((a) => !a.enabled)).toBe(true);
    expect(alerts().join(' ')).toContain('which may not be enough: they need between about');
    expect(text()).toContain(SENT_ROW);
  });

  it('warns that a batch will fail when safeTxGas is below the least its calls can need', async () => {
    readSafe();
    const data = multiSend(packed(0, USDC, 0n, TRANSFER), packed(0, RECIPIENT, 10n ** 15n, '0x'));
    preview.result = { gasUsed: [45_047n, 21_000n], assetsOut: [SENT] };
    await render(view({ tx: tx({ to: MULTI_SEND, operation: 1, data, gasPrice: 1n, safeTxGas: 1_000n }) }));
    expect(alerts().join(' ')).toContain('but its calls need at least');
    expect(text()).not.toContain(SENT_ROW);
  });

  it('says nothing about gas when gasPrice is 0, where Safe gives the call all the gas left', async () => {
    readSafe();
    preview.result = { gasUsed: [60_000n], assetsOut: [SENT] };
    await render(view({ tx: tx({ gasPrice: 0n, safeTxGas: 1n }) }));
    expect(gasCheck.asked.every((a) => !a.enabled)).toBe(true);
    expect(alerts().join(' ')).not.toContain('safeTxGas');
    expect(text()).toContain(SENT_ROW);
  });

  it('shows no balance changes before the Safe is read', async () => {
    await render(view());
    expect(preview.calls.at(-1)).toMatchObject({ enabled: false });
  });

  it("names an address that answers like a Safe, but hasn't a Safe's code, as a contract, and warns", async () => {
    notSafe();
    await render(view());
    expect(text()).toContain('Contract0xCebA...bEF0');
    expect(document.body.innerHTML).not.toContain('%2312FF80');
    expect(alerts().join(' ')).toContain(`${SAFE} answers like a Safe, but its code isn't a Safe 1.5.0's`);
  });

  it("says plainly when the address couldn't be read, with no warning and no claim either way", async () => {
    // A failed request says nothing about the address: a real Safe must not look suspect.
    safeState.read = { status: 'unavailable' };
    await render(view());
    // Labelled a plain address: neither a Safe nor a contract.
    expect(text()).toContain('Address0xCebA...bEF0');
    // A failed add-on read shows nothing extra.
    expect(text()).not.toContain("Couldn't check");
    expect(text()).not.toContain('Contract0x');
    expect(document.body.innerHTML).not.toContain('%2312FF80');
    expect(alerts()).toEqual([]);
    expect(preview.calls.at(-1)).toMatchObject({ enabled: false });
  });

  it("warns about an address whose code isn't a Safe's, even when it doesn't answer the Safe calls", async () => {
    notSafe(null, false);
    await render(view());
    expect(text()).toContain('Contract0xCebA...bEF0');
    expect(alerts().join(' ')).toContain(`${SAFE} isn't a Safe: its code isn't a Safe 1.5.0's`);
  });

  it('names a contract running anything but Safe 1.5.0 as a contract, and warns', async () => {
    notSafe(USDC);
    await render(view());
    expect(text()).toContain('Contract0xCebA...bEF0');
    // Its reads aren't a Safe's to rely on, so no approvals line.
    expect(text()).not.toContain('owners must approve');
    expect(document.body.innerHTML).not.toContain('%2312FF80');
    expect(alerts().join(' ')).toContain(
      `${SAFE} takes Safe calls but runs ${USDC}, which isn't Safe 1.5.0, the only version supported`
    );
  });

  it('shows the Safe with its logo when it runs Safe 1.5.0', async () => {
    readSafe();
    await render(view());
    expect(text()).toContain('Safe');
    // Safe's green, in the logo's data URI.
    expect(document.body.innerHTML).toContain('%2312FF80');
    expect(alerts()).toEqual([]);
  });

  it('warns about a delegatecall to an unknown contract and does not simulate it', async () => {
    readSafe();
    await render(view({ tx: tx({ to: RECIPIENT, operation: 1, data: '0x12345678' }) }));
    expect(alerts().join(' ')).toContain(`lets ${RECIPIENT} run its own code as the Safe`);
    expect(preview.calls.at(-1)).toMatchObject({ enabled: false });
  });

  it('lists each call of a MultiSend batch, numbered, and simulates them in order from the Safe', async () => {
    readSafe();
    const batch = multiSend(packed(0, USDC, 0n, TRANSFER), packed(0, RECIPIENT, 10n ** 15n, '0x'));
    await render(view({ tx: tx({ to: MULTI_SEND, operation: 1, data: batch }) }));
    expect(text()).toContain('Safe Action Proposal · 2 calls');
    expect(text()).toContain('1.Contract call');
    expect(text()).toContain('2.Send 0.001 ETH');
    // The batch's calls, not the delegatecall to MultiSend, made by the Safe.
    expect(preview.calls.at(-1)).toMatchObject({
      account: SAFE,
      enabled: true,
      calls: [
        { to: USDC, value: 0n, data: TRANSFER },
        { to: RECIPIENT, value: 10n ** 15n, data: '0x' },
      ],
    });
  });

  it('shows an empty call to the Safe inside a batch as doing nothing, not as a cancel or a settings change', async () => {
    readSafe();
    await render(
      view({
        tx: tx({
          to: MULTI_SEND,
          operation: 1,
          data: multiSend(packed(0, SAFE, 0n, '0x'), packed(0, USDC, 0n, TRANSFER)),
        }),
      })
    );
    expect(text()).toContain('Calls the Safe itself with nothing: it changes nothing');
    expect(text()).not.toContain('Cancels');
    expect(alerts().join(' ')).not.toContain("changes the Safe's settings");
  });

  it('shows a batch call to the zero address as a call to the Safe, and warns about the owner it adds', async () => {
    readSafe();
    const addOwner = encodeFunctionData({
      abi: parseAbi(['function addOwnerWithThreshold(address owner, uint256 _threshold)']),
      args: [RECIPIENT, 1n],
    });
    await render(view({ tx: tx({ to: MULTI_SEND, operation: 1, data: multiSend(packed(0, ZERO, 0n, addOwner)) }) }));
    expect(text()).toContain('Adds 0x65Dc...21e0 as an owner');
    expect(text()).toContain('Approvals threshold becomes 1');
    expect(alerts()).toContain("This transaction changes the Safe's settings.");
  });

  it('warns about a plain unlimited approve the Safe makes, in the alerts and on the call', async () => {
    readSafe();
    const approveMax = encodeFunctionData({
      abi: parseAbi(['function approve(address spender, uint256 amount)']),
      args: [RECIPIENT, 2n ** 256n - 1n],
    });
    decoding.decoded = {
      functionName: 'approve',
      signature: 'approve(address, uint256)',
      params: [
        { name: 'spender', type: 'address', value: RECIPIENT, rawValue: RECIPIENT },
        {
          name: 'amount',
          type: 'uint256',
          value: (2n ** 256n - 1n).toString(),
          rawValue: (2n ** 256n - 1n).toString(),
        },
      ],
    };
    await render(view({ tx: tx({ to: USDC, data: approveMax }) }));
    expect(alerts().join(' ')).toContain(
      `This transaction lets ${RECIPIENT} spend all of the Safe's ${USDC} tokens, with no limit (an unlimited allowance).`
    );
    expect(text()).toContain('Unlimited');
  });

  it('does not take a delegatecall to a token for an allowance the Safe grants', async () => {
    // It runs the token's code in the Safe's own storage, so no allowance on the token is granted.
    readSafe();
    const approveMax = encodeFunctionData({
      abi: parseAbi(['function approve(address spender, uint256 amount)']),
      args: [RECIPIENT, 2n ** 256n - 1n],
    });
    // Decoded as the plain approve is, so the call's flag would show if the delegatecall weren't excluded.
    decoding.decoded = {
      functionName: 'approve',
      signature: 'approve(address, uint256)',
      params: [
        { name: 'spender', type: 'address', value: RECIPIENT, rawValue: RECIPIENT },
        {
          name: 'amount',
          type: 'uint256',
          value: (2n ** 256n - 1n).toString(),
          rawValue: (2n ** 256n - 1n).toString(),
        },
      ],
    };
    await render(view({ tx: tx({ to: USDC, operation: 1, data: approveMax }) }));
    expect(alerts().join(' ')).toContain(`lets ${USDC} run its own code as the Safe`);
    expect(alerts().join(' ')).not.toContain('unlimited allowance');
    expect(text()).not.toContain('Unlimited');
  });

  it("describes a change to the Safe's own settings and warns about it", async () => {
    readSafe();
    const removeOwner = encodeFunctionData({
      abi: parseAbi(['function removeOwner(address prevOwner, address owner, uint256 _threshold)']),
      args: [OWNER, RECIPIENT, 1n],
    });
    await render(view({ tx: tx({ to: SAFE, data: removeOwner }) }));
    // The change is shown once, in the call, with the address short and copyable.
    expect(text()).toContain('Removes owner 0x65Dc...21e0');
    expect(text()).toContain('Approvals threshold becomes 1');
    expect(document.querySelector(`[title="${RECIPIENT}"]`)).not.toBeNull();
    expect(alerts()).toContain("This transaction changes the Safe's settings.");
  });

  it('shows a refund in the token, read from the token, paid to whoever submits it', async () => {
    readSafe();
    tokens.set(USDC.toLowerCase(), { decimals: 6, symbol: 'USDC' });
    await render(view({ tx: tx({ safeTxGas: 50000n, baseGas: 21000n, gasPrice: 1_000_000_000n, gasToken: USDC }) }));
    await vi.waitFor(() =>
      expect(alerts().join(' ')).toContain(
        'pays whoever submits it on chain (for a JAW wallet, the bundler, not you) a gas refund from the Safe: 1,000 USDC for each unit of gas it uses, plus 21,000 units more. The total has no fixed limit.'
      )
    );
  });
});

describe('SafeRequestCall', () => {
  const EXEC: Hex = encodeFunctionData({
    abi: parseAbi([
      'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)',
    ]),
    args: [USDC, 0n, TRANSFER, 0, 0n, 0n, 0n, ZERO, ZERO, '0x'],
  });
  const call = (data: string) =>
    createElement(SafeRequestCall, {
      to: SAFE,
      data,
      chainId: 84532,
      mainnetRpcUrl: 'https://rpc.example',
      nativeSymbol: 'ETH',
    });

  it('shows the Safe transaction an execTransaction runs, with no number warning at the next number', async () => {
    readSafe(0n);
    await render(call(EXEC));
    expect(text()).toContain('2 of 3 owners must approve');
    expect(text()).toContain('Safe Action');
    expect(text()).not.toContain('Safe Action Proposal');
    expect(alerts()).toEqual([]);
    // The Safe's call, simulated from the Safe, not from the wallet that executes it.
    expect(preview.calls.at(-1)).toMatchObject({
      account: SAFE,
      enabled: true,
      calls: [{ to: USDC, value: 0n, data: TRANSFER }],
    });
  });

  it('uses the read the host already made, and leaves the Safe to the host\'s "To" row', async () => {
    readSafe(0n);
    safeState.asked.length = 0;
    await render(
      createElement(SafeRequestCall, {
        to: SAFE,
        data: EXEC,
        chainId: 84532,
        mainnetRpcUrl: 'https://rpc.example',
        nativeSymbol: 'ETH',
        safeInfo: safeState.read as SafeRead,
      })
    );
    expect(safeState.asked.every((safe) => safe === undefined)).toBe(true);
    expect(text()).not.toContain('2 of 3 owners must approve');
    expect(text()).toContain('Safe Action');
  });

  it('says an approveHash only carries a hash it cannot show', async () => {
    const hash = '0x4c3bf8ad4efa4993bc4db69cd00ea4fb2b3b2a57a58af15f7b2937904342df5e';
    readSafe();
    await render(call(`0xd4d9bdcd${hash.slice(2)}`));
    expect(alerts().join(' ')).toContain(`This approves Safe transaction ${hash} on Safe ${SAFE}`);
    expect(alerts().join(' ')).toContain("can't show what that transaction does");
  });

  it('checks the address of an approveHash the host did not read, as in a batch, and warns when it is no Safe', async () => {
    const hash = '0x4c3bf8ad4efa4993bc4db69cd00ea4fb2b3b2a57a58af15f7b2937904342df5e';
    notSafe();
    safeState.asked.length = 0;
    await render(call(`0xd4d9bdcd${hash.slice(2)}`));
    expect(safeState.asked).toContain(SAFE);
    expect(alerts().join(' ')).toContain(`${SAFE} answers like a Safe, but its code isn't a Safe 1.5.0's`);
    // It isn't called a Safe in the same notice that says it isn't one.
    expect(alerts().join(' ')).toContain(`This approves transaction ${hash} on ${SAFE}.`);
    expect(alerts().join(' ')).not.toContain('on Safe');
  });

  it('says it is reading the address while it checks an approveHash target, and calls nothing a Safe yet', async () => {
    const hash = '0x4c3bf8ad4efa4993bc4db69cd00ea4fb2b3b2a57a58af15f7b2937904342df5e';
    await render(call(`0xd4d9bdcd${hash.slice(2)}`));
    expect(alerts().join(' ')).toContain('Reading the Safe…');
    expect(alerts().join(' ')).not.toContain('on Safe');
  });

  it('adds no warning to an approveHash whose target could not be read', async () => {
    const hash = '0x4c3bf8ad4efa4993bc4db69cd00ea4fb2b3b2a57a58af15f7b2937904342df5e';
    safeState.read = { status: 'unavailable' };
    await render(call(`0xd4d9bdcd${hash.slice(2)}`));
    expect(alerts()).toEqual([
      `This approves transaction ${hash} on ${SAFE}. The request carries only its hash, so this screen can't show what that transaction does. Check it in the Safe app or with the owner who proposed it before you approve.`,
    ]);
  });

  it('renders nothing for any other call', async () => {
    await render(call(TRANSFER));
    expect(text()).toBe('');
  });
});

// What the factory says this exact call would create: the new Safe's address, or a revert.
const factoryCall = vi.hoisted(() => ({ result: null as `0x${string}` | null }));
vi.mock('../../utils/publicClient', async (original) => ({
  ...(await original<typeof import('../../utils/publicClient')>()),
  getJawPublicClient: () => ({
    call: async () => {
      if (!factoryCall.result) throw new Error('Create2 call failed');
      return { data: factoryCall.result };
    },
  }),
}));

describe('SafeRequestCall, creating a Safe', () => {
  const FACTORY_1_5_0 = '0x14F2982D601c9458F93bd70B218933A6f8165e7b';
  const NEW_SAFE = '0x96f4AC6D600805B1a0A4E627da20Ff4664b746de';
  const create = (setup: { to?: Address; payment?: bigint; threshold?: bigint } = {}) =>
    encodeFunctionData({
      abi: parseAbi(['function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce)']),
      args: [
        '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e',
        encodeFunctionData({
          abi: parseAbi([
            'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
          ]),
          args: [
            [OWNER, RECIPIENT],
            setup.threshold ?? 2n,
            setup.to ?? ZERO,
            setup.to ? '0x1234' : '0x',
            '0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4',
            ZERO,
            setup.payment ?? 0n,
            ZERO,
          ],
        }),
        1n,
      ],
    });
  const creating = (data: string) =>
    createElement(SafeRequestCall, {
      to: FACTORY_1_5_0,
      data,
      chainId: 84532,
      mainnetRpcUrl: 'https://rpc.example',
      nativeSymbol: 'ETH',
      account: OWNER,
    });

  afterEach(() => {
    factoryCall.result = null;
  });

  it('shows the new address, every owner with you marked, and the threshold', async () => {
    factoryCall.result = `0x${NEW_SAFE.slice(2).toLowerCase().padStart(64, '0')}`;
    await render(creating(create()));
    expect(text()).toContain('Creates a Safe');
    expect(text()).toContain('Threshold2 of 2 owners');
    expect(text()).not.toContain('1.5.0');
    expect(text()).toContain('(you)');
    await vi.waitFor(() => expect(text()).toContain('0x96f4...46de'));
    expect(document.querySelector(`[title="${NEW_SAFE}"]`)).not.toBeNull();
    expect(alerts()).toEqual([]);
  });

  it('shows no address and no line when the address cannot be worked out, as when the Safe exists already', async () => {
    await render(creating(create()));
    await vi.waitFor(() => expect(text()).not.toContain('Working out the address'));
    expect(text()).toContain('Creates a Safe');
    expect(text()).not.toContain("Couldn't work out the address.");
    expect(document.querySelector(`[title="${NEW_SAFE}"]`)).toBeNull();
  });

  it('warns about a delegatecall during setup and a payment to whoever submits it', async () => {
    await render(creating(create({ to: USDC, payment: 10n ** 15n })));
    expect(alerts().join(' ')).toContain(`lets ${USDC} run its own code as the Safe`);
    await vi.waitFor(() =>
      expect(alerts().join(' ')).toContain(
        'pays 0.001 ETH from the new Safe to whoever submits it on chain (for a JAW wallet, the bundler, not you)'
      )
    );
  });

  it('warns that an impossible threshold makes creation fail', async () => {
    await render(creating(create({ threshold: 3n })));
    expect(alerts().join(' ')).toContain('so creating this Safe will fail');
  });
});

describe('safeCallTarget', () => {
  it('names the target of an execTransaction or approveHash, checksummed', () => {
    const exec = encodeFunctionData({
      abi: parseAbi([
        'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures)',
      ]),
      args: [USDC, 0n, TRANSFER, 0, 0n, 0n, 0n, ZERO, ZERO, '0x'],
    });
    expect(safeCallTarget(SAFE.toLowerCase(), exec)).toBe(SAFE);
    expect(safeCallTarget(SAFE, `0xd4d9bdcd${'11'.repeat(32)}`)).toBe(SAFE);
  });

  it('is undefined for any other call, so nothing is read for it', () => {
    expect(safeCallTarget(USDC, TRANSFER)).toBeUndefined();
    expect(safeCallTarget(SAFE, '0x')).toBeUndefined();
    expect(safeCallTarget(SAFE, undefined)).toBeUndefined();
    expect(safeCallTarget(undefined, TRANSFER)).toBeUndefined();
  });
});
