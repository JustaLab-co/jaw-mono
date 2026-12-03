import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeFunctionData, getAddress, parseAbi, zeroAddress, type Hex } from 'viem';
import { MAX_RELATIVE_TIME_SECONDS } from './across';
import { BRIDGE_CHAINS } from './contracts';
import { lifiBlocks, readLifiCall } from './lifi';
import {
  baseArbitrumAcrossMcp,
  baseArbitrumPolymerMcp,
  baseUsdcWethMcp,
  LIFI_BRIDGE_QUOTES,
  LIFI_SWAP_QUOTES,
  LIFI_UNREAD_CALLS,
  type LifiQuoteFixture,
} from './lifi.fixtures';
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
  it.each(LIFI_UNREAD_CALLS.map((c) => [c.source, c] as const))(
    'given the call from %s, then it is unreadable',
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
    expect(lifiBlocks(contracts, [approve, callOf(baseUsdcWethMcp), LIFI_UNREAD_CALLS[0]])).toBe(true);
  });

  it('given a call it cannot read to the diamond an Across route names on any chain, then it blocks', () => {
    const named = Object.entries(BRIDGE_CHAINS).flatMap(([id, chain]) =>
      chain.across?.lifiDiamond ? [{ chainId: Number(id), to: chain.across.lifiDiamond }] : []
    );
    expect(named.length).toBeGreaterThan(0);
    for (const call of named) expect(lifiBlocks(contracts, [{ ...call, data: '0x', value: '0' }])).toBe(true);
  });

  it('given a batch with no call to a pinned diamond, then it does not block', () => {
    expect(lifiBlocks(contracts, [approve, { ...LIFI_UNREAD_CALLS[0], to: OTHER }])).toBe(false);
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

const BRIDGE_ABI = parseAbi([
  'struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }',
  'struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }',
  'struct AcrossV4Data { bytes32 receiverAddress; bytes32 refundAddress; bytes32 sendingAssetId; bytes32 receivingAssetId; uint256 outputAmount; uint128 outputAmountMultiplier; bytes32 exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityParameter; bytes message; }',
  'struct PolymerCCTPData { uint256 polymerTokenFee; uint256 maxCCTPFee; bytes32 nonEVMReceiver; bytes32 solanaReceiverATA; uint32 minFinalityThreshold; address refundRecipient; bytes hookData; }',
  'function swapAndStartBridgeTokensViaAcrossV4(BridgeData bridgeData, SwapData[] swapData, AcrossV4Data acrossData)',
  'function swapAndStartBridgeTokensViaPolymerCCTP(BridgeData bridgeData, SwapData[] swapData, PolymerCCTPData polymerData)',
]);
type Args = { bridge: Record<string, unknown>; steps: Record<string, unknown>[]; terms: Record<string, unknown> };
const NON_EVM = '0x11f111f111f111F111f111f111F111f111f111F1';
const word = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;

// A fixture's bridge call re-encoded with its arguments changed.
function rebridge(f: LifiQuoteFixture, change: (args: Args) => Partial<Args>): BridgeCall {
  const { functionName, args } = decodeFunctionData({ abi: BRIDGE_ABI, data: f.data });
  const [bridge, steps, terms] = args as unknown as [Args['bridge'], Args['steps'], Args['terms']];
  const next = { bridge, steps: [...steps], terms, ...change({ bridge, steps: [...steps], terms }) };
  const data = encodeFunctionData({
    abi: BRIDGE_ABI,
    functionName,
    args: [next.bridge, next.steps, next.terms],
  } as never);
  return { ...callOf(f), data };
}

describe('readLifiCall, on bridge calls LI.FI returned', () => {
  it.each(LIFI_BRIDGE_QUOTES.map((f) => [f.source, f] as const))(
    'given %s, then it reads what leaves, the destination, the recipient and the floor the call enforces',
    (_, f) => {
      const read = readLifiCall(contracts, callOf(f));

      expect(read).toMatchObject({
        kind: 'deposit',
        provider: 'lifi',
        via: f.tool === 'across' ? 'Across V4' : 'Polymer CCTP',
        send: { chainId: f.chainId, amount: f.fromAmount, token: { address: getAddress(f.fromToken) } },
        destinationChainId: f.toChainId,
        recipient: getAddress(f.receiver),
        refundTo: getAddress(f.receiver),
        receive: { kind: 'minimum', amount: { chainId: f.toChainId, token: { address: getAddress(f.toToken) } } },
      });
      const floor = read?.kind === 'deposit' ? read.receive.amount.amount : 0n;
      // Across pays LI.FI's own minimum to the unit; Polymer's quote nets an estimated CCTP fee, the call the most.
      if (f.tool === 'across') expect(floor).toBe(f.toAmountMin);
      else expect(floor <= f.toAmountMin && floor * 1000n >= f.toAmountMin * 999n).toBe(true);
    }
  );

  it('given an Across fill deadline one second past the relative range, an hour and ten minutes past the quote, then it shows it', () => {
    const fillDeadline = MAX_RELATIVE_TIME_SECONDS + 1;
    const quoteTimestamp = fillDeadline - 4200;
    const call = rebridge(baseArbitrumAcrossMcp, (a) => ({
      terms: { ...a.terms, quoteTimestamp, fillDeadline, exclusivityParameter: 0 },
    }));
    expect(readLifiCall(contracts, call)).toMatchObject({ kind: 'deposit', fillDeadline });
  });

  // The SpokePool takes the deposit up to an hour after the quote, and only the exclusive relayer
  // fills before the exclusivity deadline. Any relayer must keep ten minutes.
  describe('given the time an Across deposit leaves relayers to fill it', () => {
    const q = 1_800_000_000;
    const R = MAX_RELATIVE_TIME_SECONDS;
    const read = (fillDeadline: number, exclusivityParameter: number) =>
      readLifiCall(
        contracts,
        rebridge(baseArbitrumAcrossMcp, (a) => ({
          terms: { ...a.terms, quoteTimestamp: q, fillDeadline, exclusivityParameter },
        }))
      );

    it('then a deadline one second short of an hour and ten minutes past the quote is unreadable, and one at it reads', () => {
      for (const seconds of [3600, 3601, 4199]) expect(read(q + seconds, 0)).toEqual(UNREADABLE);
      expect(read(q + 4200, 0)).toMatchObject({ kind: 'deposit', fillDeadline: q + 4200 });
    });

    it('then an exclusivity offset that ends one second inside the last ten minutes is unreadable', () => {
      expect(read(q + 7200, 3000)).toMatchObject({ kind: 'deposit' });
      expect(read(q + 7200, 3001)).toEqual(UNREADABLE);
    });

    it('then an exclusivity date that ends one second inside the last ten minutes is unreadable', () => {
      expect(read(q + 7200, q + 6600)).toMatchObject({ kind: 'deposit' });
      expect(read(q + 7200, q + 6601)).toEqual(UNREADABLE);
      expect(read(q + 4199, R + 1)).toEqual(UNREADABLE);
      expect(read(q + 4200, R + 1)).toMatchObject({ kind: 'deposit' });
    });

    it('then a year of exclusivity is an offset and one second more is a date', () => {
      expect(read(q + 7200, R)).toEqual(UNREADABLE);
      expect(read(q + 7200, R + 1)).toMatchObject({ kind: 'deposit' });
    });

    it('then a refused call keeps Confirm closed', () => {
      const call = rebridge(baseArbitrumAcrossMcp, (a) => ({
        terms: { ...a.terms, quoteTimestamp: q, fillDeadline: q + 4199 },
      }));
      expect(lifiBlocks(contracts, [call])).toBe(true);
      expect(lifiBlocks(contracts, [callOf(baseArbitrumAcrossMcp)])).toBe(false);
    });
  });

  it('given the Across call, then it carries the fill deadline and Polymer none', () => {
    expect(readLifiCall(contracts, callOf(baseArbitrumAcrossMcp))).toMatchObject({ fillDeadline: 1795724146 });
    expect(readLifiCall(contracts, callOf(baseArbitrumPolymerMcp))).not.toHaveProperty('fillDeadline');
  });

  it("given the MCP server's Polymer call, then the floor is the bridged amount less both fees", () => {
    // 99 750 000 less a Polymer fee of 9 975 and a CCTP fee of up to 13 098.
    expect(readLifiCall(contracts, callOf(baseArbitrumPolymerMcp))).toMatchObject({
      receive: { amount: { amount: 99_726_927n } },
    });
  });
});

describe('readLifiCall, on a bridge call it does not read', () => {
  const across = baseArbitrumAcrossMcp;
  const polymer = baseArbitrumPolymerMcp;
  const HANDLER = contracts.chain(across.toChainId)!.across!.multicallHandler;
  const swappedTo = (token: string) => (a: Args) => ({
    steps: a.steps.map((s, i) => (i === a.steps.length - 1 ? { ...s, receivingAssetId: token } : s)),
  });

  it.each([
    ['a destination call', across, (a: Args) => ({ bridge: { ...a.bridge, hasDestinationCall: true } })],
    [
      'an Across receiver other than the bridge receiver',
      across,
      (a: Args) => ({ terms: { ...a.terms, receiverAddress: word(OTHER) } }),
    ],
    [
      'an Across deposit of another token than the bridged one',
      across,
      (a: Args) => ({ terms: { ...a.terms, sendingAssetId: word(OTHER) } }),
    ],
    ['an Across message', across, (a: Args) => ({ terms: { ...a.terms, message: '0x01' } })],
    [
      'an Across output token with dirty high bytes',
      across,
      (a: Args) => ({
        terms: { ...a.terms, receivingAssetId: `0x01${(a.terms.receivingAssetId as string).slice(4)}` },
      }),
    ],
    [
      'the zero address as the Across output token',
      across,
      (a: Args) => ({ terms: { ...a.terms, receivingAssetId: word(zeroAddress) } }),
    ],
    ['no Across refund address', across, (a: Args) => ({ terms: { ...a.terms, refundAddress: word(zeroAddress) } })],
    ['a zero Across multiplier', across, (a: Args) => ({ terms: { ...a.terms, outputAmountMultiplier: 0n } })],
    [
      'an Across fill deadline at the top of the relative range',
      across,
      (a: Args) => ({
        terms: {
          ...a.terms,
          quoteTimestamp: MAX_RELATIVE_TIME_SECONDS - 4200,
          fillDeadline: MAX_RELATIVE_TIME_SECONDS,
        },
      }),
    ],
    [
      'an Across fill deadline of six hours, which would show as 1970',
      across,
      (a: Args) => ({ terms: { ...a.terms, quoteTimestamp: 18_000, fillDeadline: 21_600 } }),
    ],
    ['an Across fill deadline in 1971', across, (a: Args) => ({ terms: { ...a.terms, fillDeadline: 40_000_000 } })],
    ['an Across fill deadline in 2001', across, (a: Args) => ({ terms: { ...a.terms, fillDeadline: 1_000_000_000 } })],
    [
      'an Across fill deadline a day before the quote',
      across,
      (a: Args) => ({ terms: { ...a.terms, fillDeadline: (a.terms.quoteTimestamp as number) - 86_400 } }),
    ],
    [
      'an Across fill deadline at the quote',
      across,
      (a: Args) => ({ terms: { ...a.terms, fillDeadline: a.terms.quoteTimestamp } }),
    ],
    [
      'an Across fill deadline one second past the quote',
      across,
      (a: Args) => ({ terms: { ...a.terms, fillDeadline: (a.terms.quoteTimestamp as number) + 1 } }),
    ],
    [
      'an Across fill deadline one second short of an hour past the quote',
      across,
      (a: Args) => ({ terms: { ...a.terms, fillDeadline: (a.terms.quoteTimestamp as number) + 3599 } }),
    ],
    [
      'an Across fill deadline an hour past the quote, which can leave no time to fill',
      across,
      (a: Args) => ({ terms: { ...a.terms, fillDeadline: (a.terms.quoteTimestamp as number) + 3600 } }),
    ],
    ['a swap that ends in another token than the bridged one', across, swappedTo(OTHER)],
    ['no step it pulls', across, (a: Args) => ({ steps: a.steps.map((s) => ({ ...s, requiresDeposit: false })) })],
    ['no swap steps', across, () => ({ steps: [] })],
    [
      'Polymer fees that equal the amount',
      polymer,
      (a: Args) => ({
        terms: { ...a.terms, polymerTokenFee: (a.bridge.minAmount as bigint) - (a.terms.maxCCTPFee as bigint) },
      }),
    ],
    [
      'a chain id past what the screen can hold',
      across,
      (a: Args) => ({ bridge: { ...a.bridge, destinationChainId: 2n ** 64n } }),
    ],
    [
      "LI.FI's id for Solana",
      across,
      (a: Args) => ({ bridge: { ...a.bridge, destinationChainId: 1151111081099710n } }),
    ],
    [
      'a destination chain outside the table',
      across,
      (a: Args) => ({ bridge: { ...a.bridge, destinationChainId: 999n } }),
    ],
    [
      "LI.FI's non-EVM receiver",
      across,
      (a: Args) => ({
        bridge: { ...a.bridge, receiver: NON_EVM },
        terms: { ...a.terms, receiverAddress: word(NON_EVM) },
      }),
    ],
    ["LI.FI's non-EVM receiver over Polymer", polymer, (a: Args) => ({ bridge: { ...a.bridge, receiver: NON_EVM } })],
    [
      'a pinned Across handler as the receiver',
      across,
      (a: Args) => ({
        bridge: { ...a.bridge, receiver: HANDLER },
        terms: { ...a.terms, receiverAddress: word(HANDLER) },
      }),
    ],
    [
      'a pinned Across handler as the receiver over Polymer',
      polymer,
      (a: Args) => ({ bridge: { ...a.bridge, receiver: HANDLER } }),
    ],
    [
      'a Polymer bridge of another token than USDC',
      polymer,
      (a: Args) => ({ ...swappedTo(OTHER)(a), bridge: { ...a.bridge, sendingAssetId: OTHER } }),
    ],
    ['no Polymer refund recipient', polymer, (a: Args) => ({ terms: { ...a.terms, refundRecipient: zeroAddress } })],
    ['a Polymer hook', polymer, (a: Args) => ({ terms: { ...a.terms, hookData: '0x01' } })],
    ['a Polymer non-EVM receiver', polymer, (a: Args) => ({ terms: { ...a.terms, nonEVMReceiver: word(OTHER) } })],
    ['a Polymer Solana account', polymer, (a: Args) => ({ terms: { ...a.terms, solanaReceiverATA: word(OTHER) } })],
    [
      'Polymer fees that take the whole amount',
      polymer,
      (a: Args) => ({ terms: { ...a.terms, polymerTokenFee: a.bridge.minAmount } }),
    ],
    [
      'a Polymer destination with no Circle USDC pinned',
      polymer,
      (a: Args) => ({ bridge: { ...a.bridge, destinationChainId: 56n } }),
    ],
  ] as const)('given %s, then it is unreadable', (_, f, change) => {
    expect(readLifiCall(contracts, rebridge(f, change))).toEqual(UNREADABLE);
  });

  it('given value sent with a bridge, then it is unreadable', () => {
    expect(readLifiCall(contracts, { ...callOf(across), value: '1' })).toEqual(UNREADABLE);
  });

  it('given a byte after a bridge call, then it is unreadable', () => {
    expect(readLifiCall(contracts, callOf(across, `${across.data}00` as Hex))).toEqual(UNREADABLE);
  });

  it('given Polymer fees one unit under the amount, then it reads a floor of one', () => {
    const call = rebridge(polymer, (a) => ({
      terms: { ...a.terms, polymerTokenFee: (a.bridge.minAmount as bigint) - 1n, maxCCTPFee: 0n },
    }));
    expect(readLifiCall(contracts, call)).toMatchObject({ receive: { amount: { amount: 1n } } });
  });
});
