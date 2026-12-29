import { describe, expect, it } from 'vitest';
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { MAX_RELATIVE_TIME_SECONDS } from './across';
import { BRIDGE_CHAINS, JAW_FEE_RECIPIENT } from './contracts';
import { PERMIT2_ADDRESS } from '../allowances';
import { lifiBlocks, lifiSpender, readLifiCall } from './lifi';
import {
  baseArbitrumAcrossMcp,
  baseArbitrumPolymerMcp,
  baseProxyEip2612Multiple,
  baseProxyEip2612Single,
  baseProxyPermit2Multiple,
  baseProxyPermit2Single,
  baseUsdcWethMcp,
  LIFI_BRIDGE_QUOTES,
  LIFI_PROXY_SWAPS,
  LIFI_PROXY_UNREAD_CALLS,
  LIFI_SWAP_QUOTES,
  LIFI_UNREAD_CALLS,
  robinhoodUsdgWeth,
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

// Every quote pays 0.25% of what it pulls to this address, in its forwardERC20Fees step.
const LIFI_FEE_RECIPIENT = '0xC06ebbefD94032B85424D51906e2A335EFAe264B';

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
        otherFees: [{ amount: amount(fixture.fromToken, fixture.fromAmount / 400n), recipient: LIFI_FEE_RECIPIENT }],
      });
    }
  );

  describe('given a fee step paying other addresses', () => {
    const FOO = '0x3333333333333333333333333333333333333333';
    const PAYEE = '0x1111111111111111111111111111111111111111';
    const feeStep = (distributions: { recipient: Hex; amount: bigint }[]) =>
      encodeFunctionData({
        abi: parseAbi([
          'struct FeeDistribution { address recipient; uint256 amount; }',
          'function forwardERC20Fees(address token, FeeDistribution[] distributions)',
        ]),
        args: [FOO, distributions],
      });
    const feesWith = (callData: Hex) => {
      const data = route(([first, ...rest]) => ({ steps: [{ ...first, callData }, ...rest] }));
      const read = readLifiCall(contracts, callOf(baseUsdcWethMcp, data));
      return read?.kind === 'swap' ? read.otherFees : undefined;
    };
    const fee = (recipient: Hex, amount: bigint) => ({
      amount: { chainId: 8453, amount, token: { address: FOO, known: false } },
      recipient,
    });

    it('when it pays several, then it reads each one but the one to JAW', () => {
      const callData = feeStep([
        { recipient: PAYEE, amount: 7n },
        { recipient: JAW_FEE_RECIPIENT, amount: 8n },
        { recipient: LIFI_FEE_RECIPIENT, amount: 9n },
      ]);
      expect(feesWith(callData)).toEqual([fee(PAYEE, 7n), fee(LIFI_FEE_RECIPIENT, 9n)]);
    });

    it('when bytes follow its arguments, then the fee still reads', () => {
      expect(feesWith(`${feeStep([{ recipient: PAYEE, amount: 7n }])}00`)).toEqual([fee(PAYEE, 7n)]);
    });

    it('when its arguments do not decode, then the swap reads without a fee', () => {
      expect(feesWith('0x332d746b')).toEqual([]);
    });
  });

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
        otherFees: [
          {
            amount: { chainId: f.chainId, amount: f.fromAmount / 400n, token: { address: getAddress(f.fromToken) } },
            recipient: LIFI_FEE_RECIPIENT,
          },
        ],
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

// LI.FI's Permit2Proxy, from its Solidity source, to wrap and change the calls these tests send to it.
const PROXY_ABI = parseAbi([
  'struct TokenPermissions { address token; uint256 amount; }',
  'struct PermitTransferFrom { TokenPermissions permitted; uint256 nonce; uint256 deadline; }',
  'function callDiamondWithEIP2612Signature(address tokenAddress, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s, bytes diamondCalldata)',
  'function callDiamondWithPermit2(bytes _diamondCalldata, PermitTransferFrom _permit, bytes _signature)',
  'function callDiamondWithPermit2Witness(bytes _diamondCalldata, address _signer, PermitTransferFrom _permit, bytes _signature)',
]);
const BASE_PROXY = getAddress('0x8eEd5E28216C0Bc6F817df40Ae6CA11C2294CC1c');
const BASE_DIAMOND = getAddress('0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE');
const SIGNATURE = `0x${'ab'.repeat(65)}` as Hex;
const WORD = `0x${'cd'.repeat(32)}` as Hex;
// ERC-8021 ends a call's data with its codes, their length, a schema id and this marker.
const ERC8021_MARKER = '80218021802180218021802180218021';

// The diamond call a proxy call forwards.
function forwardedBy(data: Hex): Hex {
  const { functionName, args } = decodeFunctionData({ abi: PROXY_ABI, data });
  return functionName === 'callDiamondWithEIP2612Signature' ? args[6] : args[0];
}

// The proxy call with the ERC-8021 builder code dropped from the call it forwards, and nothing else changed.
function withoutBuilderCode(data: Hex): Hex {
  const forwarded = forwardedBy(data).toLowerCase();
  if (!forwarded.endsWith(ERC8021_MARKER)) throw new Error('the forwarded call carries no ERC-8021 suffix');
  const end = forwarded.length - ERC8021_MARKER.length - 2;
  const codes = Number.parseInt(forwarded.slice(end - 2, end), 16);
  const stripped = forwarded.slice(0, end - 2 - codes * 2) as Hex;
  const call = decodeFunctionData({ abi: PROXY_ABI, data });
  if (call.functionName === 'callDiamondWithEIP2612Signature') {
    const [token, amount, deadline, v, r, sig] = call.args;
    return encodeFunctionData({
      abi: PROXY_ABI,
      functionName: call.functionName,
      args: [token, amount, deadline, v, r, sig, stripped],
    });
  }
  if (call.functionName === 'callDiamondWithPermit2') {
    return encodeFunctionData({
      abi: PROXY_ABI,
      functionName: call.functionName,
      args: [stripped, call.args[1], call.args[2]],
    });
  }
  throw new Error(`unexpected ${call.functionName}`);
}

// A forwarded call wrapped the way each proxy function takes it, pulling `amount` of `token`.
const eip2612 = (forwarded: Hex, token: Address, amount: bigint) =>
  encodeFunctionData({
    abi: PROXY_ABI,
    functionName: 'callDiamondWithEIP2612Signature',
    args: [token, amount, 1_900_000_000n, 27, WORD, WORD, forwarded],
  });
const permit = (token: Address, amount: bigint) => ({
  permitted: { token, amount },
  nonce: 7n,
  deadline: 1_900_000_000n,
});
const permit2 = (forwarded: Hex, token: Address, amount: bigint) =>
  encodeFunctionData({
    abi: PROXY_ABI,
    functionName: 'callDiamondWithPermit2',
    args: [forwarded, permit(token, amount), SIGNATURE],
  });
const toProxy = (data: Hex): BridgeCall => ({ chainId: 8453, to: BASE_PROXY, data, value: '0x0' });
const direct = (data: Hex): BridgeCall => ({ chainId: 8453, to: BASE_DIAMOND, data, value: '0x0' });
const plain = (fixture: LifiQuoteFixture): BridgeCall => toProxy(withoutBuilderCode(fixture.data));

describe('readLifiCall, on calls sent through the Permit2Proxy on Base', () => {
  it.each(LIFI_PROXY_SWAPS.map((f) => [f.source, f] as const))(
    'given %s as sent, then it reads as the call it forwards would sent to the diamond: unreadable, for its builder code',
    (_, fixture) => {
      expect(readLifiCall(contracts, callOf(fixture))).toEqual(UNREADABLE);
      expect(readLifiCall(contracts, direct(forwardedBy(fixture.data)))).toEqual(UNREADABLE);
    }
  );

  // What the forwardERC20Fees step of each transaction pays. The single swaps have no such step.
  const APP_FEE_RECIPIENT = '0x26AB8F21E4C179627D96a34f799002177224F4d1';
  const PROXY_FEES = new Map<LifiQuoteFixture, [Hex, bigint][]>([
    [baseProxyEip2612Single, []],
    [baseProxyEip2612Multiple, [[APP_FEE_RECIPIENT, 27_000n]]],
    [baseProxyPermit2Single, []],
    [baseProxyPermit2Multiple, [[APP_FEE_RECIPIENT, 12_550n]]],
  ]);

  it.each([...PROXY_FEES].map(([f, fees]) => [f.source, f, fees] as const))(
    'given %s without the builder code, then it reads what left the sender, the floor and the receiver',
    (_, fixture, fees) => {
      const amount = (token: string, value: bigint) => ({
        chainId: fixture.chainId,
        amount: value,
        token: expect.objectContaining({ address: getAddress(token) }),
      });

      expect(readLifiCall(contracts, plain(fixture))).toEqual({
        kind: 'swap',
        provider: 'lifi',
        send: amount(fixture.fromToken, fixture.fromAmount),
        receive: { kind: 'minimum', amount: amount(fixture.toToken, fixture.toAmountMin) },
        receiver: getAddress(fixture.receiver),
        otherFees: fees.map(([recipient, value]) => ({ amount: amount(fixture.fromToken, value), recipient })),
      });
    }
  );

  it.each(LIFI_PROXY_SWAPS.map((f) => [f.source, f] as const))(
    'given %s without the builder code, then it reads as the call it forwards would sent to the diamond',
    (_, fixture) => {
      const call = plain(fixture);
      expect(readLifiCall(contracts, call)).toEqual(readLifiCall(contracts, direct(forwardedBy(call.data as Hex))));
    }
  );

  it.each(LIFI_PROXY_UNREAD_CALLS.map((c) => [c.source, c] as const))(
    'given %s, then it is unreadable and keeps Confirm closed',
    (_, call) => {
      expect(readLifiCall(contracts, call)).toEqual(UNREADABLE);
      expect(lifiBlocks(contracts, [call])).toBe(true);
    }
  );

  it('given a quoted swap wrapped in either call, then it reads as the swap sent to the diamond', () => {
    const f = baseUsdcWethMcp;
    const expected = readLifiCall(contracts, callOf(f));

    expect(expected).toMatchObject({ kind: 'swap' });
    expect(readLifiCall(contracts, toProxy(eip2612(f.data, f.fromToken, f.fromAmount)))).toEqual(expected);
    expect(readLifiCall(contracts, toProxy(permit2(f.data, f.fromToken, f.fromAmount)))).toEqual(expected);
  });

  it('given the Polymer bridge the MCP server builds, wrapped in the proxy, then it reads as the bridge does', () => {
    const f = baseArbitrumPolymerMcp;
    const expected = readLifiCall(contracts, callOf(f));

    expect(expected).toMatchObject({ kind: 'deposit', via: 'Polymer CCTP' });
    expect(readLifiCall(contracts, toProxy(eip2612(f.data, f.fromToken, f.fromAmount)))).toEqual(expected);
    expect(readLifiCall(contracts, toProxy(permit2(f.data, f.fromToken, f.fromAmount)))).toEqual(expected);
  });

  it('given the Across bridge the MCP server builds, wrapped in the proxy, then it is unreadable', () => {
    const f = baseArbitrumAcrossMcp;

    expect(readLifiCall(contracts, callOf(f))).toMatchObject({ kind: 'deposit', via: 'Across V4' });
    expect(readLifiCall(contracts, toProxy(eip2612(f.data, f.fromToken, f.fromAmount)))).toEqual(UNREADABLE);
    expect(readLifiCall(contracts, toProxy(permit2(f.data, f.fromToken, f.fromAmount)))).toEqual(UNREADABLE);
  });

  describe('when the proxy pulls other than what the forwarded call takes', () => {
    const f = baseProxyEip2612Single;
    const forwarded = forwardedBy(withoutBuilderCode(f.data));

    it.each([
      ['EIP-2612', eip2612],
      ['Permit2', permit2],
    ])('with %s and exactly what it takes, then it reads', (_, wrap) => {
      expect(readLifiCall(contracts, toProxy(wrap(forwarded, f.fromToken, f.fromAmount)))).toMatchObject({
        kind: 'swap',
        send: { amount: f.fromAmount },
      });
    });

    it.each([
      ['EIP-2612', 'one unit more', eip2612, f.fromToken, f.fromAmount + 1n],
      ['EIP-2612', 'one unit less', eip2612, f.fromToken, f.fromAmount - 1n],
      ['EIP-2612', 'another token', eip2612, OTHER, f.fromAmount],
      ['Permit2', 'one unit more', permit2, f.fromToken, f.fromAmount + 1n],
      ['Permit2', 'one unit less', permit2, f.fromToken, f.fromAmount - 1n],
      ['Permit2', 'another token', permit2, OTHER, f.fromAmount],
    ])('with %s and %s, then it is unreadable', (_, __, wrap, token, amount) => {
      expect(readLifiCall(contracts, toProxy(wrap(forwarded, token, amount)))).toEqual(UNREADABLE);
    });
  });

  it('given the witness call, which pulls from the signer it names, then it is unreadable', () => {
    const f = baseProxyPermit2Single;
    const forwarded = forwardedBy(withoutBuilderCode(f.data));
    const data = encodeFunctionData({
      abi: PROXY_ABI,
      functionName: 'callDiamondWithPermit2Witness',
      args: [forwarded, f.receiver, permit(f.fromToken, f.fromAmount), SIGNATURE],
    });

    expect(readLifiCall(contracts, toProxy(permit2(forwarded, f.fromToken, f.fromAmount)))).toMatchObject({
      kind: 'swap',
    });
    expect(readLifiCall(contracts, toProxy(data))).toEqual(UNREADABLE);
  });

  it('given a call that sends value, then it is unreadable, since the proxy forwards it to the diamond', () => {
    const call = plain(baseProxyEip2612Single);

    expect(readLifiCall(contracts, call)).toMatchObject({ kind: 'swap' });
    expect(readLifiCall(contracts, { ...call, value: '0x1' })).toEqual(UNREADABLE);
  });

  it('given a byte after the call, then it is unreadable', () => {
    const call = plain(baseProxyPermit2Single);
    expect(readLifiCall(contracts, { ...call, data: `${call.data}00` })).toEqual(UNREADABLE);
  });

  it('given a diamond call it does not read, forwarded with what it pulls, then it is unreadable', () => {
    const data = eip2612(LIFI_UNREAD_CALLS[0].data, baseUsdcWethMcp.fromToken, 1_000_000n);
    expect(readLifiCall(contracts, toProxy(data))).toEqual(UNREADABLE);
  });

  it('given a diamond call sent to the proxy as it is, then it is unreadable', () => {
    expect(readLifiCall(contracts, { ...callOf(baseUsdcWethMcp), to: BASE_PROXY })).toEqual(UNREADABLE);
  });

  it('given the Base proxy on Base Sepolia, where another proxy is pinned, then it is not a LI.FI call', () => {
    expect(readLifiCall(contracts, { ...plain(baseProxyEip2612Single), chainId: 84532 })).toBeUndefined();
  });

  it('given a lowercase proxy address, then it still reads', () => {
    const call = plain(baseProxyEip2612Single);
    expect(readLifiCall(contracts, { ...call, to: BASE_PROXY.toLowerCase() })).toMatchObject({ kind: 'swap' });
  });

  it('given an unreadable proxy call in a batch, then it keeps Confirm closed; a readable one does not', () => {
    const call = plain(baseProxyEip2612Single);
    expect(lifiBlocks(contracts, [call])).toBe(false);
    expect(lifiBlocks(contracts, [call, { ...call, value: '0x1' }])).toBe(true);
  });
});

describe('readLifiCall, on calls sent through the Permit2Proxy on Robinhood Chain, which has its own diamond and proxy', () => {
  const f = robinhoodUsdgWeth;
  const ROBINHOOD_PROXY = getAddress('0x60f93734a7555ab6dAa272afA0C5FedFc4062fba');
  const at = (chainId: number, to: Address, data: Hex): BridgeCall => ({ chainId, to, data, value: '0x0' });

  it.each([
    ['EIP-2612', eip2612],
    ['Permit2', permit2],
  ])(
    'given the swap wrapped with %s and sent to its proxy, then it reads as the swap sent to its diamond',
    (_, wrap) => {
      const expected = readLifiCall(contracts, callOf(f));

      expect(expected).toMatchObject({ kind: 'swap', send: { amount: f.fromAmount } });
      expect(readLifiCall(contracts, at(4663, ROBINHOOD_PROXY, wrap(f.data, f.fromToken, f.fromAmount)))).toEqual(
        expected
      );
    }
  );

  it("given the wrapped swap sent to Base's proxy on Robinhood Chain, then it is not a LI.FI call", () => {
    expect(readLifiCall(contracts, at(4663, BASE_PROXY, eip2612(f.data, f.fromToken, f.fromAmount)))).toBeUndefined();
  });

  it("given the wrapped swap sent to Robinhood Chain's proxy on Base, then it is not a LI.FI call", () => {
    expect(
      readLifiCall(contracts, at(8453, ROBINHOOD_PROXY, eip2612(f.data, f.fromToken, f.fromAmount)))
    ).toBeUndefined();
  });
});

describe('lifiSpender', () => {
  it('given a call to the diamond, then it spends what the account let the diamond spend', () => {
    expect(lifiSpender(callOf(baseUsdcWethMcp))).toBe(BASE_DIAMOND);
  });

  it('given the EIP-2612 proxy call, then it spends what the account let the proxy spend', () => {
    expect(lifiSpender(plain(baseProxyEip2612Single))).toBe(BASE_PROXY);
  });

  it('given the Permit2 proxy call, then it spends what the account let Permit2 spend', () => {
    expect(lifiSpender(plain(baseProxyPermit2Single))).toBe(PERMIT2_ADDRESS);
  });
});

describe('given a live bridge table that names a Permit2Proxy', () => {
  it('then the screen keeps the one in the build', () => {
    const lifi = { diamond: BASE_DIAMOND, permit2Proxy: OTHER };
    const parsed = parse({ version: 9, chains: { 8453: { ...BRIDGE_CHAINS[8453], lifi } } });
    if (!parsed.ok) throw new Error(parsed.reason);
    const merged = new BridgeContracts({ version: 9, chains: overlay(BRIDGE_CHAINS, parsed.contracts.chains) });
    const call = plain(baseProxyEip2612Single);

    expect(merged.chain(8453)?.lifi).toEqual(BRIDGE_CHAINS[8453].lifi);
    expect(readLifiCall(merged, { ...call, to: OTHER })).toBeUndefined();
    expect(readLifiCall(merged, call)).toMatchObject({ kind: 'swap' });
  });
});
