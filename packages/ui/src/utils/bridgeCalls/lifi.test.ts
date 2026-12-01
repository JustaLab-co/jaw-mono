import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeFunctionData, getAddress, parseAbi, zeroAddress, type Hex } from 'viem';
import { BRIDGE_CHAINS } from './contracts';
import { lifiBlocks, readLifiCall } from './lifi';
import { baseUsdcWethMcp, LIFI_BRIDGE_CALLS, LIFI_SWAP_QUOTES, type LifiQuoteFixture } from './lifi.fixtures';
import { overlay } from './overlay';
import { parse } from './parse';
import { BridgeContracts } from './table';
import type { BridgeCall } from './view';

const contracts = new BridgeContracts({ version: 1, chains: BRIDGE_CHAINS });
const OTHER = getAddress('0x4444444444444444444444444444444444444444');
const UNREADABLE = { kind: 'unreadable', what: 'LI.FI call' };

const SWAP_DATA =
  '(address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit)';
const ABI = parseAbi([
  `function swapTokensSingleV3ERC20ToERC20(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, ${SWAP_DATA} swapData)`,
  `function swapTokensMultipleV3ERC20ToERC20(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, ${SWAP_DATA}[] swapData)`,
  `function swapTokensSingleV3ERC20ToNative(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, ${SWAP_DATA} swapData)`,
]);

type Step = {
  callTo: Hex;
  approveTo: Hex;
  sendingAssetId: Hex;
  receivingAssetId: Hex;
  fromAmount: bigint;
  callData: Hex;
  requiresDeposit: boolean;
};

const callOf = (fixture: LifiQuoteFixture, data: Hex = fixture.data): BridgeCall => ({
  chainId: fixture.chainId,
  to: fixture.to,
  data,
  value: fixture.value,
});

// The Base route from the MCP's fixture, re-encoded with its steps or floor changed.
function route(change: (steps: Step[], minOut: bigint) => { steps: Step[]; minOut?: bigint }): Hex {
  const { args } = decodeFunctionData({ abi: ABI, data: baseUsdcWethMcp.data });
  const [id, integrator, referrer, receiver, minOut, steps] = args;
  const next = change([...(steps as readonly Step[])], minOut);
  return encodeFunctionData({
    abi: ABI,
    functionName: 'swapTokensMultipleV3ERC20ToERC20',
    args: [id, integrator, referrer, receiver, next.minOut ?? minOut, next.steps],
  });
}

function single(functionName: 'swapTokensSingleV3ERC20ToERC20' | 'swapTokensSingleV3ERC20ToNative'): Hex {
  const { args } = decodeFunctionData({ abi: ABI, data: baseUsdcWethMcp.data });
  const [id, integrator, referrer, receiver, minOut, steps] = args;
  const step = { ...(steps as readonly Step[])[1], fromAmount: 10_000_000n, requiresDeposit: false };
  return encodeFunctionData({ abi: ABI, functionName, args: [id, integrator, referrer, receiver, minOut, step] });
}

describe('readLifiCall, on calls LI.FI returned for a swap', () => {
  it.each(LIFI_SWAP_QUOTES.map((f) => [f.source, f] as const))(
    'given %s, then it reads what the quote states the swap pulls, pays and to whom',
    (_, fixture) => {
      const amount = (token: string, value: bigint) => ({
        chainId: fixture.chainId,
        amount: value,
        token: expect.objectContaining({ address: getAddress(token) }),
      });

      expect(readLifiCall(contracts, callOf(fixture))).toEqual({
        kind: 'swap',
        provider: 'lifi',
        send: amount(fixture.fromToken, fixture.fromAmount),
        receive: { kind: 'minimum', amount: amount(fixture.toToken, fixture.toAmountMin) },
        receiver: getAddress(fixture.receiver),
      });
    }
  );

  it('given the single swap, then it reads the step it pulls even though the step is not marked', () => {
    const read = readLifiCall(contracts, callOf(baseUsdcWethMcp, single('swapTokensSingleV3ERC20ToERC20')));

    expect(read).toMatchObject({
      kind: 'swap',
      send: { amount: 10_000_000n, token: { address: getAddress(baseUsdcWethMcp.fromToken) } },
      receive: { amount: { amount: baseUsdcWethMcp.toAmountMin } },
    });
  });

  it('given a pinned token, then the amounts carry the symbol and decimals of the table', () => {
    const read = readLifiCall(contracts, callOf(baseUsdcWethMcp));

    expect(read).toMatchObject({
      send: { token: { known: true, symbol: 'USDC', decimals: 6 } },
      receive: { amount: { token: { known: true, symbol: 'WETH', decimals: 18 } } },
    });
  });
});

describe('readLifiCall, on a call to the pinned diamond it does not read', () => {
  it.each(LIFI_BRIDGE_CALLS.map((c) => [c.source, c] as const))(
    'given the bridge call from %s, then it is unreadable',
    (_, call) => {
      expect(readLifiCall(contracts, call)).toEqual(UNREADABLE);
    }
  );

  it.each([
    ['a swap that pays out the native coin', () => single('swapTokensSingleV3ERC20ToNative')],
    [
      'pulled steps in two tokens',
      () => route(([fee, swap]) => ({ steps: [fee, { ...swap, sendingAssetId: OTHER, requiresDeposit: true }] })),
    ],
    ['no step it pulls', () => route((steps) => ({ steps: steps.map((s) => ({ ...s, requiresDeposit: false })) }))],
    ['no steps', () => route(() => ({ steps: [] }))],
    ['a zero floor', () => route((steps) => ({ steps, minOut: 0n }))],
    [
      'the native coin as the output',
      () =>
        route((steps) => ({
          steps: steps.map((s, i) => (i === steps.length - 1 ? { ...s, receivingAssetId: zeroAddress } : s)),
        })),
    ],
    [
      'the native coin as the input',
      () =>
        route((steps) => ({
          steps: steps.map((s) => ({ ...s, sendingAssetId: s.requiresDeposit ? zeroAddress : s.sendingAssetId })),
        })),
    ],
    ['a byte after the arguments', () => `${baseUsdcWethMcp.data}00` as Hex],
    ['a dirty high byte in the receiver word', () => dirtyReceiver(baseUsdcWethMcp.data)],
    ['only a selector', () => baseUsdcWethMcp.data.slice(0, 10) as Hex],
  ])('given %s, then it is unreadable', (_, data) => {
    expect(readLifiCall(contracts, callOf(baseUsdcWethMcp, data()))).toEqual(UNREADABLE);
  });

  it('given value sent with the swap, then it is unreadable', () => {
    expect(readLifiCall(contracts, { ...callOf(baseUsdcWethMcp), value: '1' })).toEqual(UNREADABLE);
  });

  it('given no calldata, then it is unreadable', () => {
    expect(readLifiCall(contracts, { ...callOf(baseUsdcWethMcp), data: undefined })).toEqual(UNREADABLE);
  });

  // Read as the diamond, so a broken checksum cannot take a call out of the LI.FI read.
  it('given the diamond address with a broken checksum, then it is still the pinned diamond', () => {
    const flipped = baseUsdcWethMcp.to.replace('DEB', 'deb');
    expect(flipped).not.toBe(baseUsdcWethMcp.to);

    expect(readLifiCall(contracts, { ...callOf(baseUsdcWethMcp), to: flipped })).toMatchObject({ kind: 'swap' });
  });

  it('given the diamond address in lowercase, then it is still the pinned diamond', () => {
    const call = { ...callOf(baseUsdcWethMcp), to: baseUsdcWethMcp.to.toLowerCase() };

    expect(readLifiCall(contracts, call)).toMatchObject({ kind: 'swap' });
  });
});

describe('readLifiCall, on a call that does not go to the pinned diamond', () => {
  it('given another address, then it reads nothing', () => {
    expect(readLifiCall(contracts, { ...callOf(baseUsdcWethMcp), to: OTHER })).toBeUndefined();
  });

  it("given Base's diamond on Base Sepolia, where another address is pinned, then it reads nothing", () => {
    expect(readLifiCall(contracts, { ...callOf(baseUsdcWethMcp), chainId: 84532 })).toBeUndefined();
  });

  it('given a chain with no pinned diamond, then it reads nothing', () => {
    expect(readLifiCall(contracts, { ...callOf(baseUsdcWethMcp), chainId: 11155111 })).toBeUndefined();
  });

  it('given a chain outside the table, then it reads nothing', () => {
    expect(readLifiCall(contracts, { ...callOf(baseUsdcWethMcp), chainId: 999 })).toBeUndefined();
  });

  it('given a target that is not an address, then it reads nothing', () => {
    expect(readLifiCall(contracts, { ...callOf(baseUsdcWethMcp), to: 'lifi' })).toBeUndefined();
  });
});

describe('lifiBlocks', () => {
  const approve: BridgeCall = { chainId: 8453, to: baseUsdcWethMcp.fromToken, data: '0x095ea7b3', value: '0' };

  it('given a batch whose diamond call is read, then it does not block', () => {
    expect(lifiBlocks(contracts, [approve, callOf(baseUsdcWethMcp)])).toBe(false);
  });

  it('given a batch with a diamond call it cannot read in any step, then it blocks', () => {
    expect(lifiBlocks(contracts, [approve, callOf(baseUsdcWethMcp), LIFI_BRIDGE_CALLS[0]])).toBe(true);
  });

  it('given a call it cannot read to the diamond an Across route names on any chain, then it blocks', () => {
    const named = Object.entries(BRIDGE_CHAINS).flatMap(([id, chain]) =>
      chain.across?.lifiDiamond ? [{ chainId: Number(id), to: chain.across.lifiDiamond }] : []
    );
    expect(named.length).toBeGreaterThan(0);
    for (const call of named) expect(lifiBlocks(contracts, [{ ...call, data: '0x', value: '0' }])).toBe(true);
  });

  it('given a batch with no call to a pinned diamond, then it does not block', () => {
    expect(lifiBlocks(contracts, [approve, { ...LIFI_BRIDGE_CALLS[0], to: OTHER }])).toBe(false);
    expect(lifiBlocks(contracts, [])).toBe(false);
  });
});

describe('given a live bridge table', () => {
  const live = (diamond: string) => ({
    version: 9,
    chains: { 8453: { ...BRIDGE_CHAINS[8453], lifi: { diamond } } },
  });

  it('when it names another diamond, then the screen keeps the one in the build', () => {
    const parsed = parse(live(OTHER));
    if (!parsed.ok) throw new Error(parsed.reason);
    const merged = new BridgeContracts({ version: 9, chains: overlay(BRIDGE_CHAINS, parsed.contracts.chains) });

    expect(merged.chain(8453)?.lifi).toEqual(BRIDGE_CHAINS[8453].lifi);
    expect(readLifiCall(merged, { ...callOf(baseUsdcWethMcp), to: OTHER })).toBeUndefined();
    expect(readLifiCall(merged, callOf(baseUsdcWethMcp))).toMatchObject({ kind: 'swap' });
  });

  it('when it names no diamond, then the one in the build stays', () => {
    const base = { ...BRIDGE_CHAINS[8453] };
    delete base.lifi;
    const parsed = parse({ version: 9, chains: { 8453: base } });
    if (!parsed.ok) throw new Error(parsed.reason);

    expect(overlay(BRIDGE_CHAINS, parsed.contracts.chains)[8453].lifi).toEqual(BRIDGE_CHAINS[8453].lifi);
  });
});

// Sets the top byte of the receiver's 32-byte word (the fourth argument), which the ABI decoder ignores.
function dirtyReceiver(data: Hex): Hex {
  const at = 10 + 3 * 64;
  return `${data.slice(0, at)}ff${data.slice(at + 2)}` as Hex;
}
