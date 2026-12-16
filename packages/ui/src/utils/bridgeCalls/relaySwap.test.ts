import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeFunctionData, parseAbi, type Address } from 'viem';
import { readBridgeBatch } from './batch';
import { readRelaySwap } from './relay';
import { BRIDGE_CHAINS } from './contracts';
import { overlay } from './overlay';
import {
  RELAY_BRIDGE_SWAP,
  RELAY_NATIVE_SWAP,
  RELAY_NATIVE_SWAP_ACCOUNT,
  RELAY_BRIDGE_SWAP_APPROVE,
  RELAY_SWAP,
  RELAY_SWAP_ACCOUNT,
  RELAY_SWAP_APPROVE,
  RELAY_SWAP_TO_WETH,
  RELAY_USDC_DEPOSIT,
  RELAY_USDC_ORDER,
} from './fixtures';
import { BridgeContracts } from './table';
import type { BridgeCall } from './view';

const contracts = new BridgeContracts({ version: 1, chains: BRIDGE_CHAINS });
const account = RELAY_SWAP_ACCOUNT as Address;

const PROXY = '0x5567954cD026CEbFE486062cb75848e0f1c12E58';
const OLD_PROXY = '0xCcC88a9d1B4ED6b0EABA998850414b24f1c315bE';
const OLD_ROUTER = '0xb92fe925DC43a0ECdE6c8b1a2709c170Ec4fFf4f';
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const BASE_WETH = '0x4200000000000000000000000000000000000006';
const OTHER = '0x1111111111111111111111111111111111111111';
const SOLVER = '0xf70da97812CB96acDF810712Aa562db8dfA3dbEF';

const CHECK = 'Check it before you confirm.';
const OUTSIDE = `Step 2 calls ${PROXY} outside the bridge. ${CHECK}`;

// The signature Relay's RelayApprovalProxy publishes for selector 0xf9e4bab4.
const PROXY_ABI = parseAbi([
  'function transferAndMulticall(address[] tokens, uint256[] amounts, (address target, bool allowFailure, uint256 value, bytes callData)[] calls, address refundTo, address nftRecipient, bytes metadata)',
]);
const REQUEST_ID = RELAY_SWAP.data!.slice(-64);
const quoted = decodeFunctionData({ abi: PROXY_ABI, data: RELAY_SWAP.data as `0x${string}` }).args;

type InnerCall = (typeof quoted)[2][number];
type Change = Partial<{
  tokens: Address[];
  amounts: bigint[];
  calls: readonly InnerCall[];
  refundTo: Address;
  nftRecipient: Address;
}>;
function swapWith(change: Change): BridgeCall {
  const [tokens, amounts, calls, refundTo, nftRecipient, metadata] = quoted;
  const args = [
    change.tokens ?? tokens,
    change.amounts ?? amounts,
    change.calls ?? calls,
    change.refundTo ?? refundTo,
    change.nftRecipient ?? nftRecipient,
    metadata,
  ] as const;
  return { ...RELAY_SWAP, data: encodeFunctionData({ abi: PROXY_ABI, args }) + REQUEST_ID };
}

const word = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const approve = (spender: string, amount: bigint): BridgeCall => ({
  ...RELAY_SWAP_APPROVE,
  data: '0x095ea7b3' + word(spender) + word(amount.toString(16)),
});

const tenUsdc = {
  chainId: 8453,
  amount: 10_000_000n,
  token: { address: BASE_USDC, known: true, symbol: 'USDC', decimals: 6 },
};

// A proxy call this screen does not read stays a plain call, as it was before the proxy was pinned.
function expectNotRead(calls: BridgeCall[]) {
  const batch = readBridgeBatch(contracts, calls, account);
  expect(batch?.transfer).toBeUndefined();
  expect(batch?.steps).toEqual([null, null]);
  expect(batch?.alerts).toEqual([]);
  expect(batch?.notices).toContain(OUTSIDE);
}

describe('given the Relay quote for a same-chain swap on Base, 10 USDC to ETH', () => {
  it('when it is read, then it is a Relay swap that sends exactly 10 USDC and lists no terms', () => {
    const batch = readBridgeBatch(contracts, [RELAY_SWAP_APPROVE, RELAY_SWAP], account);
    expect(batch?.transfer).toEqual({
      provider: 'relay',
      send: tenUsdc,
      origin: { name: 'Base', nativeSymbol: 'ETH' },
      sameChain: true,
      details: [],
    });
    expect(batch?.steps).toEqual([null, null]);
    expect(batch?.alerts).toEqual([]);
  });

  it('when it is read, then nothing claims what arrives, and no notice repeats the simulated note', () => {
    const batch = readBridgeBatch(contracts, [RELAY_SWAP_APPROVE, RELAY_SWAP], account);
    expect(batch?.transfer?.receive).toBeUndefined();
    expect(batch?.transfer?.destination).toBeUndefined();
    expect(batch?.notices).toEqual([]);
  });

  it('when a Relay order rides along with it, then the order is not used for the swap', () => {
    const batch = readBridgeBatch(contracts, [RELAY_SWAP_APPROVE, RELAY_SWAP], account, {
      orderData: RELAY_USDC_ORDER,
    });
    expect(batch?.transfer?.receive).toBeUndefined();
    expect(batch?.notices).toEqual([]);
  });

  it('when the previous proxy version is the target and the spender, and its own router pays, then it reads the same', () => {
    const [, , calls] = quoted;
    const paidByOldRouter = { ...calls.at(-1)!, target: OLD_ROUTER };
    const batch = readBridgeBatch(
      contracts,
      [
        approve(OLD_PROXY, 10_000_000n),
        { ...swapWith({ calls: [...calls.slice(0, -1), paidByOldRouter] }), to: OLD_PROXY },
      ],
      account
    );
    expect(batch?.transfer).toMatchObject({ provider: 'relay', sameChain: true, send: tenUsdc });
    expect(batch?.notices).toEqual([]);
  });

  it('when the call alone is read, then it is a Relay swap of exactly 10 USDC', () => {
    expect(readRelaySwap(contracts, RELAY_SWAP, account)).toEqual({ kind: 'swap', provider: 'relay', send: tenUsdc });
  });

  it('when no approve comes before it, then it is a Relay swap that sends exactly 10 USDC', () => {
    const batch = readBridgeBatch(contracts, [RELAY_SWAP], account);
    expect(batch?.transfer).toMatchObject({ provider: 'relay', sameChain: true, send: tenUsdc });
    expect(batch?.steps).toEqual([null]);
    expect(batch?.alerts).toEqual([]);
    expect(batch?.notices).toEqual([]);
  });
});

describe('given a call to the Relay approval proxy in a shape this screen does not read', () => {
  it('when leftovers refund to another address, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, swapWith({ refundTo: OTHER })]);
  });

  it('when mints go to another address, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, swapWith({ nftRecipient: OTHER })]);
  });

  it('when both go to a pinned solver, as on a same-chain swap, then it is not read as a bridge', () => {
    expectNotRead([RELAY_SWAP_APPROVE, swapWith({ refundTo: SOLVER, nftRecipient: SOLVER })]);
  });

  it('when it names one token and two amounts, or two tokens and one amount, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, swapWith({ tokens: [BASE_USDC], amounts: [10_000_000n, 1n] })]);
    expectNotRead([RELAY_SWAP_APPROVE, swapWith({ tokens: [BASE_USDC, BASE_WETH], amounts: [10_000_000n] })]);
  });

  it('when the swap pulls a second token, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, swapWith({ tokens: [BASE_USDC, BASE_WETH], amounts: [10_000_000n, 1n] })]);
  });

  it('when the call carries a value, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, { ...RELAY_SWAP, value: '1' }]);
  });

  it('when the calldata stops short, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, { ...RELAY_SWAP, data: RELAY_SWAP.data!.slice(0, 600) }]);
  });

  it('when it is the only call, then the batch is not a bridge batch', () => {
    expect(readBridgeBatch(contracts, [{ ...RELAY_SWAP, value: '1' }], account)).toBeNull();
  });
});

describe('given the Relay quote for a same-chain swap on Base, 10 USDC to WETH', () => {
  it('when its last call pays the WETH to the account through cleanupErc20s, then it is a Relay swap', () => {
    const batch = readBridgeBatch(contracts, [RELAY_SWAP_APPROVE, RELAY_SWAP_TO_WETH], account);
    expect(batch?.transfer).toMatchObject({ provider: 'relay', sameChain: true, send: tenUsdc });
    expect(batch?.notices).toEqual([]);
  });
});

describe('given a call to the Relay approval proxy whose last inner call does not pay this account', () => {
  const ROUTER = '0x0729E2a4716d9f7dD17858d5d504426D228697f7';
  const ROUTER_ABI = parseAbi([
    'function cleanupNative(uint256 amount, address recipient, bytes metadata)',
    'function cleanupErc20s(address[] tokens, address[] recipients, uint256[] amounts, bytes metadata)',
  ]);
  const quotedCalls = quoted[2];
  const quotedPayout = quotedCalls.at(-1)!;
  const native = (recipient: Address): InnerCall => ({
    ...quotedPayout,
    callData: encodeFunctionData({ abi: ROUTER_ABI, functionName: 'cleanupNative', args: [0n, recipient, '0x'] }),
  });
  const erc20s = (recipients: Address[]): InnerCall => ({
    ...quotedPayout,
    callData: encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'cleanupErc20s',
      args: [recipients.map(() => BASE_WETH), recipients, recipients.map(() => 0n), '0x'],
    }),
  });
  const lastCall = (last: InnerCall) => swapWith({ calls: [...quotedCalls.slice(0, -1), last] });

  it('when its only inner call transfers the pulled USDC to another address, then it stays a plain call', () => {
    const transfer: InnerCall = {
      target: BASE_USDC,
      allowFailure: false,
      value: 0n,
      callData: `0xa9059cbb${word(OTHER)}${word('989680')}`,
    };
    expectNotRead([RELAY_SWAP_APPROVE, swapWith({ calls: [transfer] })]);
  });

  it('when it has no inner calls, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, swapWith({ calls: [] })]);
  });

  it('when the router pays the native coin to another address, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, lastCall(native(OTHER))]);
  });

  it('when the router pays tokens to the account and to another address, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, lastCall(erc20s([account, OTHER]))]);
  });

  it('when the router pays tokens to no one, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, lastCall(erc20s([]))]);
  });

  it('when the payout targets an address that is not a pinned router, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, lastCall({ ...quotedPayout, target: OTHER })]);
  });

  it('when the payout may fail without reverting the swap, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, lastCall({ ...quotedPayout, allowFailure: true })]);
  });

  it('when the payout carries a value, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, lastCall({ ...quotedPayout, value: 1n })]);
  });

  it('when the payout has bytes after its arguments, then it stays a plain call', () => {
    expectNotRead([RELAY_SWAP_APPROVE, lastCall({ ...quotedPayout, callData: `${quotedPayout.callData}00` })]);
  });

  it('when the router pays the account and another call follows it, then it stays a plain call', () => {
    const transfer: InnerCall = { ...quotedCalls[0] };
    expectNotRead([RELAY_SWAP_APPROVE, swapWith({ calls: [...quotedCalls, transfer] })]);
  });

  it("when a pinned router other than the proxy's own pays the account, then it stays a plain call", () => {
    expectNotRead([RELAY_SWAP_APPROVE, lastCall({ ...quotedPayout, target: OLD_ROUTER })]);
  });

  it("when the real WETH quote's payout names the other pinned router, then it stays a plain call", () => {
    const weth = decodeFunctionData({ abi: PROXY_ABI, data: RELAY_SWAP_TO_WETH.data as `0x${string}` }).args;
    const calls = [...weth[2].slice(0, -1), { ...weth[2].at(-1)!, target: OLD_ROUTER }];
    expectNotRead([RELAY_SWAP_APPROVE, swapWith({ calls })]);
  });

  it("when the previous proxy version's call is paid by the current router, then it stays a plain call", () => {
    const batch = readBridgeBatch(
      contracts,
      [approve(OLD_PROXY, 10_000_000n), { ...RELAY_SWAP, to: OLD_PROXY }],
      account
    );
    expect(batch?.transfer).toBeUndefined();
    expect(batch?.notices).toContain(`Step 2 calls ${OLD_PROXY} outside the bridge. ${CHECK}`);
  });

  it('when the router pays every token to the account, then it is a Relay swap', () => {
    const batch = readBridgeBatch(contracts, [RELAY_SWAP_APPROVE, lastCall(erc20s([account, account]))], account);
    expect(batch?.transfer).toMatchObject({ provider: 'relay', sameChain: true, send: tenUsdc });
  });
});

describe('given a same-chain Relay swap and an approve before it that does not match', () => {
  const read = (calls: BridgeCall[]) => readBridgeBatch(contracts, calls, account);

  it('when the approve is for another amount, then the swap shows exactly what it pulls', () => {
    const batch = read([RELAY_SWAP_APPROVE, swapWith({ amounts: [9_999_999n] })]);
    expect(batch?.transfer?.send.amount).toBe(9_999_999n);
    expect(batch?.alerts).toEqual([]);
  });

  it('when the approve is for another token, then the approve adds no notice', () => {
    const batch = read([RELAY_SWAP_APPROVE, swapWith({ tokens: [BASE_WETH] })]);
    expect(batch?.alerts).toEqual([]);
    expect(batch?.notices).toEqual([]);
  });

  it('when the approve goes to the other proxy version, then the approve adds no notice', () => {
    const batch = read([approve(OLD_PROXY, 10_000_000n), RELAY_SWAP]);
    expect(batch?.alerts).toEqual([]);
    expect(batch?.notices).toEqual([]);
  });

  it('when the approve goes to the depository, then the approve adds no notice', () => {
    const depository = BRIDGE_CHAINS[8453].relay!.depository;
    const batch = read([approve(depository, 10_000_000n), RELAY_SWAP]);
    expect(batch?.alerts).toEqual([]);
    expect(batch?.notices).toEqual([]);
  });

  it('when the approve runs on another chain, then nothing pairs with it and no notice shows', () => {
    const batch = read([{ ...RELAY_SWAP_APPROVE, chainId: 10 }, RELAY_SWAP]);
    expect(batch?.transfer).toMatchObject({ provider: 'relay', sameChain: true, send: tenUsdc });
    expect(batch?.notices).toEqual([]);
  });
});

describe('given a transferAndMulticall to an address that is not a pinned proxy of its chain', () => {
  it('when the target and the spender are another address, then the batch is not a bridge batch', () => {
    const batch = readBridgeBatch(contracts, [approve(OTHER, 10_000_000n), { ...RELAY_SWAP, to: OTHER }], account);
    expect(batch).toBeNull();
  });

  it('when only the target is another address, then the call is named as outside the bridge and nothing is summed up', () => {
    const batch = readBridgeBatch(contracts, [RELAY_SWAP_APPROVE, { ...RELAY_SWAP, to: OTHER }], account);
    expect(batch?.transfer).toBeUndefined();
    expect(batch?.notices).toEqual([`Step 2 calls ${OTHER} outside the bridge. ${CHECK}`]);
  });

  it('when the whole batch runs on Linea, whose proxy is another address, then it is not a bridge batch', () => {
    const onLinea = (call: BridgeCall) => ({ ...call, chainId: 59144 });
    expect(readBridgeBatch(contracts, [onLinea(RELAY_SWAP_APPROVE), onLinea(RELAY_SWAP)], account)).toBeNull();
  });

  it('when the whole batch runs on a chain the table lacks, then it is not a bridge batch', () => {
    const elsewhere = (call: BridgeCall) => ({ ...call, chainId: 7777777 });
    expect(readBridgeBatch(contracts, [elsewhere(RELAY_SWAP_APPROVE), elsewhere(RELAY_SWAP)], account)).toBeNull();
  });
});

describe('given an approve to the Relay approval proxy', () => {
  it('when nothing uses it, then it reads as a bridge batch with no summary and no alert', () => {
    const batch = readBridgeBatch(contracts, [RELAY_SWAP_APPROVE], account);
    expect(batch?.transfer).toBeUndefined();
    expect(batch?.alerts).toEqual([]);
  });

  it('when a Relay depository deposit follows it, then the approve adds no notice', () => {
    const batch = readBridgeBatch(contracts, [RELAY_SWAP_APPROVE, RELAY_USDC_DEPOSIT], account);
    const alone = readBridgeBatch(contracts, [RELAY_USDC_DEPOSIT], account);
    expect(batch?.notices).toEqual(alone?.notices);
  });
});

describe('given the Relay quote for a cross-chain swap, 100 AERO on Base to ETH on Arbitrum', () => {
  it('when it is read, then nothing on the other chain is claimed and the proxy call stays a plain call', () => {
    const batch = readBridgeBatch(contracts, [RELAY_BRIDGE_SWAP_APPROVE, RELAY_BRIDGE_SWAP], account);
    expect(batch?.transfer).toBeUndefined();
    expect(batch?.alerts).toEqual([]);
    expect(batch?.notices).toContain(OUTSIDE);
  });
});

describe('given a call read directly as a Relay swap', () => {
  it('when its target is not an address, then it is not a swap', () => {
    expect(readRelaySwap(contracts, { ...RELAY_SWAP, to: 'not an address' }, account)).toBeUndefined();
  });

  it('when its target is the proxy in mixed letter case that is not the checksum, then it is still a swap', () => {
    const to = '0x5567954cD026CEbFE486062cb75848e0f1c12e58';
    expect(readRelaySwap(contracts, { ...RELAY_SWAP, to }, account)).toMatchObject({ kind: 'swap', send: tenUsdc });
  });
});

describe('given the Relay quote for a same-chain swap on Base out of the native coin, 0.003 ETH to USDC', () => {
  const ROUTER_ABI = parseAbi([
    'function multicall((address target, bool allowFailure, uint256 value, bytes callData)[] calls, address refundTo, address nftRecipient, bytes metadata)',
    'function cleanupErc20s(address[] tokens, address[] recipients, uint256[] amounts, bytes metadata)',
  ]);
  const payTokens = (recipients: Address[]) =>
    encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'cleanupErc20s',
      args: [recipients.map(() => BASE_USDC), recipients, recipients.map(() => 0n), '0x'],
    });
  const swapper = RELAY_NATIVE_SWAP_ACCOUNT as Address;
  const requestId = RELAY_NATIVE_SWAP.data!.slice(-64);
  const native = decodeFunctionData({ abi: ROUTER_ABI, data: RELAY_NATIVE_SWAP.data as `0x${string}` }).args;
  const [nativeCalls] = native;
  const routerWith = (change: Change): BridgeCall => {
    const [calls, refundTo, nftRecipient, metadata] = native;
    const args = [
      change.calls ?? calls,
      change.refundTo ?? refundTo,
      change.nftRecipient ?? nftRecipient,
      metadata,
    ] as const;
    return { ...RELAY_NATIVE_SWAP, data: encodeFunctionData({ abi: ROUTER_ABI, args }) + requestId };
  };
  const notRead = (call: BridgeCall) => expect(readRelaySwap(contracts, call, swapper)).toBeUndefined();
  const threeMilliEth = {
    chainId: 8453,
    amount: 3_000_000_000_000_000n,
    token: { address: '0x0000000000000000000000000000000000000000', known: true, symbol: 'ETH', decimals: 18 },
  };

  it('when it is read, then it is a Relay swap that sends exactly the value of the call', () => {
    const batch = readBridgeBatch(contracts, [RELAY_NATIVE_SWAP], swapper);
    expect(batch?.transfer).toEqual({
      provider: 'relay',
      send: threeMilliEth,
      origin: { name: 'Base', nativeSymbol: 'ETH' },
      sameChain: true,
      details: [],
    });
    expect(batch?.alerts).toEqual([]);
    expect(batch?.notices).toEqual([]);
  });

  it('when leftovers and mints go to the account itself, then it reads the same', () => {
    expect(readRelaySwap(contracts, routerWith({ refundTo: swapper, nftRecipient: swapper }), swapper)).toMatchObject({
      kind: 'swap',
      provider: 'relay',
    });
  });

  it('when the previous pinned router is called and pays, then it reads the same', () => {
    const paid = { ...nativeCalls.at(-1)!, target: OLD_ROUTER as Address };
    const call = { ...routerWith({ calls: [...nativeCalls.slice(0, -1), paid] }), to: OLD_ROUTER };
    expect(readRelaySwap(contracts, call, swapper)).toMatchObject({ kind: 'swap', provider: 'relay' });
  });

  it('when the router pays the swap out to another address, then it is not read', () => {
    notRead(
      routerWith({ calls: [...nativeCalls.slice(0, -1), { ...nativeCalls.at(-1)!, callData: payTokens([OTHER]) }] })
    );
  });

  it('when another pinned router pays, not the one called, then it is not read', () => {
    notRead(
      routerWith({ calls: [...nativeCalls.slice(0, -1), { ...nativeCalls.at(-1)!, target: OLD_ROUTER as Address }] })
    );
  });

  it('when leftovers refund to another address, then it is not read', () => {
    notRead(routerWith({ refundTo: OTHER }));
  });

  it('when mints go to another address, then it is not read', () => {
    notRead(routerWith({ nftRecipient: OTHER }));
  });

  it('when the call carries no value, then it is not read', () => {
    notRead({ ...RELAY_NATIVE_SWAP, value: '0' });
  });

  it('when it has no inner calls, then it is not read', () => {
    notRead(routerWith({ calls: [] }));
  });

  it('when the calldata stops short, then it is not read', () => {
    notRead({ ...RELAY_NATIVE_SWAP, data: RELAY_NATIVE_SWAP.data!.slice(0, 600) });
  });

  it('when only a live table lists the router, then it is not read, since that contract decides where the coin goes', () => {
    const base = BRIDGE_CHAINS[8453];
    const live = new BridgeContracts({
      version: 2,
      chains: overlay(BRIDGE_CHAINS, { 8453: { ...base, relay: { ...base.relay!, erc20Routers: [OTHER] } } }),
    });
    const paid = { ...nativeCalls.at(-1)!, target: OTHER as Address };
    const call = { ...routerWith({ calls: [...nativeCalls.slice(0, -1), paid] }), to: OTHER };
    expect(readRelaySwap(live, call, swapper)).toBeUndefined();
    expect(readRelaySwap(live, RELAY_NATIVE_SWAP, swapper)).toMatchObject({ kind: 'swap', provider: 'relay' });
  });

  it('when the router is not pinned on that chain, then it is not read', () => {
    notRead({ ...RELAY_NATIVE_SWAP, to: OTHER });
    notRead({ ...RELAY_NATIVE_SWAP, chainId: 999_999 });
  });

  it('when the call has no calldata, then it is not read', () => {
    notRead({ ...RELAY_NATIVE_SWAP, data: undefined });
  });

  it('when half a byte follows the request id, then it is not read', () => {
    notRead({ ...RELAY_NATIVE_SWAP, data: `${RELAY_NATIVE_SWAP.data}0` });
  });

  it('when the arguments decode but are not encoded the canonical way, then it is not read', () => {
    // One spare word after the head, with both offsets moved past it: the same values, other bytes.
    const hex = RELAY_NATIVE_SWAP.data!.slice(10);
    const words = hex.slice(0, 256).match(/.{64}/g)!;
    const bump = (w: string) => (BigInt(`0x${w}`) + 32n).toString(16).padStart(64, '0');
    const head = [bump(words[0]), words[1], words[2], bump(words[3])].join('');
    const data = `${RELAY_NATIVE_SWAP.data!.slice(0, 10)}${head}${'0'.repeat(64)}${hex.slice(256)}`;
    expect(decodeFunctionData({ abi: ROUTER_ABI, data: data as `0x${string}` }).args).toEqual(native);
    notRead({ ...RELAY_NATIVE_SWAP, data });
  });

  it('when the chain has no Relay contracts pinned, then it is not read', () => {
    expect(BRIDGE_CHAINS[421614].relay).toBeUndefined();
    notRead({ ...RELAY_NATIVE_SWAP, chainId: 421614 });
  });

  it('when the account is another one, then it is not read', () => {
    expect(readRelaySwap(contracts, routerWith({ refundTo: swapper }), OTHER as Address)).toBeUndefined();
  });
});
