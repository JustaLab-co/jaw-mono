import { describe, expect, it } from 'vitest';
import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  concat,
  getAddress,
  hexToBytes,
  pad,
  parseAbi,
  parseAbiParameters,
  toHex,
  zeroAddress,
  type Hex,
} from 'viem';
import { readAcrossCall } from './across';
import { ACROSS_CALLS } from './fixtures';
import { baseArbitrumPolymer, baseUsdcWeth } from './lifi.fixtures';
import { pinnedToken, type BridgeCall } from './view';
import { overlay } from './overlay';
import { BridgeContracts, snapshotContracts } from './table';
import { BRIDGE_CHAINS, type BridgeChain } from './contracts';

const contracts = snapshotContracts();

const ACCOUNT = getAddress('0x6ca44a56b06869530c953dfa7868973be1456769');
const OTHER = getAddress('0x1111111111111111111111111111111111111111');
const ATTACKER = getAddress('0x2222222222222222222222222222222222222222');
const BASE_USDC = getAddress('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');
const USDBC = getAddress('0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca');
const ARB_USDC = getAddress('0xaf88d065e77c8cc2239327c5edb3a432268e5831');
const ARB = getAddress('0x912ce59144191c1204e64559fe8253a0e49e6548');
const NVDA = getAddress('0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec');
const ARB_WETH = getAddress('0x82af49447d8a07e3bd95bd0d56f35241523fbab1');
const BASE_WETH = getAddress('0x4200000000000000000000000000000000000006');
const BSC_USDC = getAddress('0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d');
const BSC_POOL = getAddress('0x4e8e101924ede233c13e2d8622dc8aed2872d505');
const HANDLER = getAddress('0x0f7ae28de1c8532170ad4ee566b5801485c13a0e');
const FEE_RECIPIENT = getAddress('0xc529edd6d47c60923902514c7c0b3993ae42c2ec');
// The periphery Across lists now. The captured quotes call the previous one, which Across still quotes.
const PERIPHERY = getAddress('0x4e9ef0a5fe749079dd11e68aad5d75fccfaaf9af');
const ARC_HANDLER = getAddress('0xa07480456c4ebad7626e4fdf4a180709e238547b');
const ARC_EMITTER = getAddress('0x446fe2be6a8d90fa89f30f3d0a686aaffe621237');

const usdc = (chainId: number, token: string, amount: bigint) => ({
  chainId,
  amount,
  token: { address: getAddress(token), known: true, symbol: 'USDC', decimals: 6 },
});
const eth = (chainId: number, amount: bigint) => ({
  chainId,
  amount,
  token: { address: zeroAddress, known: true, symbol: 'ETH', decimals: 18 },
});
const weth = (chainId: number, amount: bigint) => ({
  chainId,
  amount,
  token: { address: ARB_WETH, known: true, symbol: 'WETH', decimals: 18 },
});

const depositAbi = parseAbi([
  'function deposit(bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
  'function depositNative(address spokePool, address depositor, bytes32 recipient, address inputToken, uint256 inputAmount, bytes32 outputToken, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message)',
]);
const handlerAbi = parseAbi(['function drainLeftoverTokens(address token, address destination)']);
const instructionsAbi = parseAbiParameters(
  '((address target, bytes callData, uint256 value)[] calls, address fallbackRecipient)'
);
type Program = { calls: { target: `0x${string}`; callData: Hex; value: bigint }[]; fallbackRecipient: `0x${string}` };

const word = (address: string) => pad(address.toLowerCase() as Hex, { size: 32 });

function withArgs(call: BridgeCall, edit: (args: unknown[]) => void): BridgeCall {
  const decoded = decodeFunctionData({ abi: depositAbi, data: call.data as Hex });
  const tail = (call.data as Hex).slice(encodeFunctionData({ abi: depositAbi, ...decoded }).length);
  const args = [...decoded.args];
  edit(args);
  const data = encodeFunctionData({ abi: depositAbi, functionName: decoded.functionName, args } as never);
  return { ...call, data: data + tail };
}

function withProgram(call: BridgeCall, edit: (program: Program) => void): BridgeCall {
  return withArgs(call, (args) => {
    const [program] = decodeAbiParameters(instructionsAbi, args.at(-1) as Hex);
    const copy = { calls: program.calls.map((c) => ({ ...c })), fallbackRecipient: program.fallbackRecipient };
    edit(copy);
    args[args.length - 1] = encodeAbiParameters(instructionsAbi, [copy]);
  });
}

const drain = (token: string, to: string) => ({
  target: HANDLER,
  callData: encodeFunctionData({
    abi: handlerAbi,
    functionName: 'drainLeftoverTokens',
    args: [getAddress(token), getAddress(to)],
  }),
  value: 0n,
});
const transfer = (token: string, to: string, amount: bigint) => ({
  target: getAddress(token),
  callData: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [getAddress(to), amount] }),
  value: 0n,
});

const unreadable = { kind: 'unreadable', what: 'deposit' };
const inert = { kind: 'inert' };

describe('given the deposit call of a live Across quote', () => {
  it('then prod Base USDC to Arbitrum reads 10 USDC sent, 9.9609 USDC minimum and a 0.024964 USDC JAW fee', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.prod)).toEqual({
      kind: 'deposit',
      provider: 'across',
      send: usdc(8453, BASE_USDC, 10_000_000n),
      destinationChainId: 42161,
      recipient: ACCOUNT,
      receive: { kind: 'minimum', amount: usdc(42161, ARB_USDC, 9_960_900n) },
      fee: { amount: usdc(42161, ARB_USDC, 24_964n), recipient: FEE_RECIPIENT, jaw: true },
      refundTo: ACCOUNT,
      fillDeadline: 1792629035,
    });
  });

  it('then the live fee quote reads 9.961199 USDC minimum after a 0.024965 USDC fee', () => {
    const read = readAcrossCall(contracts, ACROSS_CALLS.usdcFee);
    expect(read).toMatchObject({
      receive: { kind: 'minimum', amount: usdc(42161, ARB_USDC, 9_961_199n) },
      fee: { amount: usdc(42161, ARB_USDC, 24_965n), recipient: FEE_RECIPIENT, jaw: true },
      fillDeadline: 1792683695,
    });
  });

  it('then an empty message reads the recipient argument, no fee and the whole output as minimum', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.usdcNofee)).toEqual({
      kind: 'deposit',
      provider: 'across',
      send: usdc(8453, BASE_USDC, 10_000_000n),
      destinationChainId: 42161,
      recipient: ACCOUNT,
      receive: { kind: 'minimum', amount: usdc(42161, ARB_USDC, 9_990_214n) },
      fee: undefined,
      refundTo: ACCOUNT,
      fillDeadline: 1792683695,
    });
  });

  it('then a quote to another recipient names that recipient in full', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.usdcOtherRecipient)).toMatchObject({
      recipient: OTHER,
      refundTo: ACCOUNT,
      receive: { kind: 'minimum', amount: usdc(42161, ARB_USDC, 9_990_223n) },
      fillDeadline: 1792683935,
    });
  });

  it('then a periphery depositNative reads 0.01 ETH sent and native ETH received on Arbitrum', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.nativeEth)).toEqual({
      kind: 'deposit',
      provider: 'across',
      send: eth(8453, 10_000_000_000_000_000n),
      destinationChainId: 42161,
      recipient: ACCOUNT,
      receive: { kind: 'minimum', amount: eth(42161, 9_991_147_824_020_099n) },
      fee: undefined,
      refundTo: ACCOUNT,
      fillDeadline: 1792683695,
    });
  });

  it('then a native deposit with a fee reads the value call to JAW and the output less that fee', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.nativeFee)).toMatchObject({
      receive: { kind: 'minimum', amount: eth(42161, 9_966_189_341_685_642n) },
      fee: { amount: eth(42161, 24_977_918_149_588n), recipient: FEE_RECIPIENT, jaw: true },
      fillDeadline: 1792683935,
    });
  });

  it('then ETH to mainnet reads Ethereum as the destination and native ETH there', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.ethToEthMainnet)).toMatchObject({
      destinationChainId: 1,
      receive: { kind: 'minimum', amount: eth(1, 9_920_000_555_340_732n) },
      fee: undefined,
    });
  });

  it('then a swap on Base from USDC into WETH reads 10 USDC sent and WETH received on Arbitrum', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.usdcToWeth)).toEqual({
      kind: 'deposit',
      provider: 'across',
      send: usdc(8453, BASE_USDC, 10_000_000n),
      destinationChainId: 42161,
      recipient: ACCOUNT,
      receive: { kind: 'minimum', amount: weth(42161, 4_115_263_786_415_490n) },
      fee: undefined,
      refundTo: ACCOUNT,
      fillDeadline: 1792683695,
    });
  });

  it('then a swap on Base from ETH into USDC reads 0.01 ETH sent and USDC received on Arbitrum', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.ethToUsdc)).toMatchObject({
      send: eth(8453, 10_000_000_000_000_000n),
      recipient: ACCOUNT,
      receive: { kind: 'minimum', amount: usdc(42161, ARB_USDC, 23_888_407n) },
      refundTo: ACCOUNT,
    });
  });

  it('then a swap on Arbitrum into ARB reads the least ARB the router floor promises', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.usdcToArb)).toEqual({
      kind: 'deposit',
      provider: 'across',
      send: usdc(8453, BASE_USDC, 10_000_000n),
      destinationChainId: 42161,
      recipient: ACCOUNT,
      receive: {
        kind: 'minimum',
        amount: { chainId: 42161, amount: 52_534_325_335_448_453_260n, token: { address: ARB, known: false } },
      },
      fee: undefined,
      refundTo: ACCOUNT,
      fillDeadline: 1792683695,
    });
  });

  it('then 3 USDC on Base into NVDA on Robinhood Chain reads the least NVDA the router floor promises', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.usdcToNvda)).toMatchObject({
      kind: 'deposit',
      provider: 'across',
      send: usdc(8453, BASE_USDC, 3_000_000n),
      destinationChainId: 4663,
      recipient: OTHER,
      receive: {
        kind: 'minimum',
        amount: { chainId: 4663, amount: 12_947_686_322_874_098n, token: { address: NVDA, known: false } },
      },
    });
  });

  it('then 50 USDC on Base into NVDA through LiFi reads the minimum of NVDA the floor promises', () => {
    expect(readAcrossCall(contracts, ACROSS_CALLS.usdcToNvdaLifi)).toMatchObject({
      kind: 'deposit',
      provider: 'across',
      send: usdc(8453, BASE_USDC, 50_000_000n),
      destinationChainId: 4663,
      recipient: OTHER,
      receive: {
        kind: 'minimum',
        amount: { chainId: 4663, amount: 218887748524464186n, token: { address: NVDA, known: false } },
      },
    });
  });
});

describe('given a call that is not to a pinned Across contract', () => {
  it('then the prod calldata to an unpinned address is not recognized', () => {
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.prod, to: ATTACKER })).toBeUndefined();
  });

  it('then the Base SpokePool address on Optimism is not recognized', () => {
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.prod, chainId: 10 })).toBeUndefined();
  });

  it('then a target that is not an address is not recognized', () => {
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.prod, to: 'across' })).toBeUndefined();
  });

  it('then a chain the table lacks is not recognized', () => {
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.prod, chainId: 999 })).toBeUndefined();
  });
});

describe('given a deposit whose tokens or chains need the pinned table', () => {
  it('then a lowercase target and a lowercase token resolve like checksummed ones', () => {
    const lower = { ...ACROSS_CALLS.prod, to: ACROSS_CALLS.prod.to.toLowerCase() };
    expect(readAcrossCall(contracts, lower)).toEqual(readAcrossCall(contracts, ACROSS_CALLS.prod));
    expect(pinnedToken(contracts, 8453, BASE_USDC.toLowerCase())).toEqual({ symbol: 'USDC', decimals: 6 });
  });

  it('then USDbC on Base reads as an unknown token, never USDC', () => {
    const read = readAcrossCall(
      contracts,
      withArgs(ACROSS_CALLS.prod, (a) => (a[2] = word(USDBC)))
    );
    expect(read).toMatchObject({
      send: { chainId: 8453, amount: 10_000_000n, token: { address: USDBC, known: false } },
    });
    expect(read).not.toMatchObject({ send: { token: { symbol: 'USDC' } } });
  });

  it('then an output token the table lacks reads as its address and raw amount, marked unknown', () => {
    const read = readAcrossCall(
      contracts,
      withArgs(ACROSS_CALLS.usdcNofee, (a) => (a[3] = word(OTHER)))
    );
    expect(read).toMatchObject({
      receive: {
        kind: 'minimum',
        amount: { chainId: 42161, amount: 9_990_214n, token: { address: OTHER, known: false } },
      },
    });
  });

  it('then a fee in an output token the table lacks reads as that token, marked unknown', () => {
    const program = withProgram(ACROSS_CALLS.prod, (p) => {
      p.calls[0].target = OTHER;
      p.calls[1] = p.calls[2] = drain(OTHER, ACCOUNT);
    });
    const read = readAcrossCall(
      contracts,
      withArgs(program, (a) => (a[3] = word(OTHER)))
    );
    expect(read && read.kind === 'deposit' && read.fee).toEqual({
      amount: { chainId: 42161, amount: 24_964n, token: { address: OTHER, known: false } },
      recipient: FEE_RECIPIENT,
      jaw: true,
    });
  });

  it('then a wrapped native output token with an empty message reads WETH, not ETH', () => {
    const read = readAcrossCall(
      contracts,
      withArgs(ACROSS_CALLS.usdcNofee, (a) => (a[3] = word(ARB_WETH)))
    );
    expect(read).toMatchObject({ recipient: ACCOUNT, receive: { kind: 'minimum', amount: weth(42161, 9_990_214n) } });
  });

  it('then a deposit from BNB Chain reads its USDC with 18 decimals', () => {
    const call = withArgs({ ...ACROSS_CALLS.usdcNofee, chainId: 56, to: BSC_POOL }, (a) => {
      a[2] = word(BSC_USDC);
      a[4] = 10n ** 19n;
    });
    expect(readAcrossCall(contracts, call)).toMatchObject({
      send: {
        chainId: 56,
        amount: 10n ** 19n,
        token: { address: BSC_USDC, known: true, symbol: 'USDC', decimals: 18 },
      },
    });
  });

  it('then a deposit to BNB Chain reads the output with 18 decimals there', () => {
    const call = withArgs(ACROSS_CALLS.usdcNofee, (a) => {
      a[3] = word(BSC_USDC);
      a[6] = 56n;
    });
    expect(readAcrossCall(contracts, call)).toMatchObject({
      destinationChainId: 56,
      receive: {
        kind: 'minimum',
        amount: {
          chainId: 56,
          amount: 9_990_214n,
          token: { address: BSC_USDC, known: true, symbol: 'USDC', decimals: 18 },
        },
      },
    });
  });

  it('then an empty message to a chain the table lacks reads the recipient and the output token there', () => {
    const OUTPUT = getAddress('0x3333333333333333333333333333333333333333');
    const call = withArgs(ACROSS_CALLS.usdcNofee, (a) => {
      a[3] = word(OUTPUT);
      a[6] = 999n;
    });
    expect(readAcrossCall(contracts, call)).toMatchObject({
      kind: 'deposit',
      destinationChainId: 999,
      recipient: ACCOUNT,
      receive: {
        kind: 'minimum',
        amount: { chainId: 999, amount: 9_990_214n, token: { address: OUTPUT, known: false } },
      },
    });
  });

  it('then an empty message to a chain with no Across contracts reads the same way', () => {
    const call = withArgs(ACROSS_CALLS.usdcNofee, (a) => (a[6] = 100n));
    expect(readAcrossCall(contracts, call)).toMatchObject({ kind: 'deposit', destinationChainId: 100 });
  });

  it('then an empty message to a chain the table lacks that pays a pinned handler is unreadable, since anyone could drain it', () => {
    const call = withArgs(ACROSS_CALLS.usdcNofee, (a) => {
      a[1] = word(HANDLER);
      a[6] = 999n;
    });
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then a chain id too large to show exactly is unreadable', () => {
    const call = withArgs(ACROSS_CALLS.usdcNofee, (a) => (a[6] = 2n ** 53n + 1n));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then a message to a chain the table lacks is unreadable, since its handler is unknown', () => {
    expect(
      readAcrossCall(
        contracts,
        withArgs(ACROSS_CALLS.usdcFee, (a) => (a[6] = 999n))
      )
    ).toEqual(unreadable);
  });

  it('then native ETH out to Arc, which has no pinned wrapped native, is unreadable', () => {
    const toArc = withProgram(ACROSS_CALLS.nativeEth, (p) => {
      for (const c of p.calls) c.target = c.target === HANDLER ? ARC_HANDLER : ARC_EMITTER;
    });
    const call = withArgs(toArc, (a) => {
      a[2] = word(ARC_HANDLER);
      a[7] = 5042n;
    });
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });
});

describe('given an Across deposit with bytes it does not explain', () => {
  const prodWith = (data: string) => ({ ...ACROSS_CALLS.prod, data });
  const untagged = ACROSS_CALLS.prod.data.replace(/1dc0de016173c0de$/, '');

  it.each([
    ['one byte after the tag', ACROSS_CALLS.prod.data + '00'],
    ['a tag other than the Across one', ACROSS_CALLS.prod.data.replace(/73c0de$/, '73c0df')],
    ['no tag at all', untagged],
    ['bytes of another front end', untagged + 'deadbeef'],
  ])('then %s reads the same deposit, since the contract ignores bytes after its arguments', (_, data) => {
    expect(readAcrossCall(contracts, prodWith(data))).toEqual(readAcrossCall(contracts, ACROSS_CALLS.prod));
  });

  it('then half a byte after the arguments is unreadable', () => {
    expect(readAcrossCall(contracts, prodWith(untagged + '0'))).toEqual(unreadable);
  });

  it('then an address argument with dirty high bytes is unreadable', () => {
    const { data } = ACROSS_CALLS.nativeEth;
    expect(
      readAcrossCall(contracts, { ...ACROSS_CALLS.nativeEth, data: `${data.slice(0, 10)}01${data.slice(12)}` })
    ).toEqual(unreadable);
  });

  it('then a message to a recipient that is not the handler is unreadable', () => {
    expect(
      readAcrossCall(
        contracts,
        withArgs(ACROSS_CALLS.usdcFee, (a) => (a[1] = word(OTHER)))
      )
    ).toEqual(unreadable);
  });

  it('then calldata cut short is unreadable', () => {
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.prod, data: ACROSS_CALLS.prod.data.slice(0, 300) })).toEqual(
      unreadable
    );
  });

  it('then a zero output token, which leaves the token to the relayer, is unreadable', () => {
    expect(
      readAcrossCall(
        contracts,
        withArgs(ACROSS_CALLS.usdcNofee, (a) => (a[3] = word(zeroAddress)))
      )
    ).toEqual(unreadable);
  });

  it('then a non EVM recipient word is unreadable', () => {
    const call = withArgs(ACROSS_CALLS.usdcNofee, (a) => (a[1] = `0x01${(a[1] as string).slice(4)}`));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });
});

describe('given a message program that moves funds elsewhere', () => {
  it('then a second drain to another address is unreadable', () => {
    const call = withProgram(ACROSS_CALLS.prod, (p) => (p.calls[2] = drain(ARB_USDC, ATTACKER)));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then an extra transfer is unreadable', () => {
    const call = withProgram(ACROSS_CALLS.prod, (p) => p.calls.splice(1, 0, transfer(ARB_USDC, ATTACKER, 1n)));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then an extra value call is unreadable', () => {
    const call = withProgram(ACROSS_CALLS.nativeFee, (p) =>
      p.calls.splice(2, 0, { target: ATTACKER, callData: '0x', value: 1n })
    );
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then a nonzero fallback recipient is unreadable', () => {
    expect(
      readAcrossCall(
        contracts,
        withProgram(ACROSS_CALLS.prod, (p) => (p.fallbackRecipient = ATTACKER))
      )
    ).toEqual(unreadable);
  });

  it('then an empty message to the MulticallHandler is unreadable', () => {
    const call = withArgs(ACROSS_CALLS.usdcNofee, (a) => (a[1] = word(HANDLER)));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then a program with only a drain to the user reads with no fee', () => {
    const call = withProgram(ACROSS_CALLS.prod, (p) => (p.calls = [drain(ARB_USDC, ACCOUNT)]));
    expect(readAcrossCall(contracts, call)).toMatchObject({
      recipient: ACCOUNT,
      fee: undefined,
      receive: { amount: { amount: 9_985_864n } },
    });
  });

  it('then a fee to an address JAW does not know reads that address, without the JAW label', () => {
    const call = withProgram(ACROSS_CALLS.prod, (p) => (p.calls[0] = transfer(ARB_USDC, ATTACKER, 24_964n)));
    expect(readAcrossCall(contracts, call)).toMatchObject({ fee: { recipient: ATTACKER, jaw: false } });
  });

  it('then a native fee to an address JAW does not know reads that address, without the JAW label', () => {
    const call = withProgram(ACROSS_CALLS.nativeFee, (p) => (p.calls[1].target = ATTACKER));
    expect(readAcrossCall(contracts, call)).toMatchObject({ fee: { recipient: ATTACKER, jaw: false } });
  });

  it('then a fee larger than the output is unreadable', () => {
    const call = withProgram(ACROSS_CALLS.prod, (p) => (p.calls[0] = transfer(ARB_USDC, FEE_RECIPIENT, 10n ** 12n)));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then an approve in place of the fee transfer is unreadable', () => {
    const callData = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [FEE_RECIPIENT, 24_964n] });
    const call = withProgram(ACROSS_CALLS.prod, (p) => (p.calls[0].callData = callData));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it.each([0, 1, 3])('then a byte after the arguments of program call %i is unreadable', (i) => {
    const call = withProgram(ACROSS_CALLS.prod, (p) => (p.calls[i].callData = `${p.calls[i].callData}00`));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then a third emitData is unreadable', () => {
    const call = withProgram(ACROSS_CALLS.prod, (p) => p.calls.push(p.calls[3], p.calls[3]));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then a message with bytes after the program is unreadable', () => {
    const call = withArgs(ACROSS_CALLS.prod, (a) => (a[11] = `${a[11] as string}${'00'.repeat(32)}`));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });
});

describe('given a periphery depositNative or deposit value that does not fit', () => {
  it('then a spokePool argument off the table is unreadable', () => {
    expect(
      readAcrossCall(
        contracts,
        withArgs(ACROSS_CALLS.nativeEth, (a) => (a[0] = ATTACKER))
      )
    ).toEqual(unreadable);
  });

  it('then a value other than the input amount is unreadable', () => {
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.nativeEth, value: '1' })).toEqual(unreadable);
  });

  it('then a value on a SpokePool deposit of USDC moves nothing, since the SpokePool reverts', () => {
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.prod, value: '1' })).toEqual(inert);
  });

  it('then a SpokePool deposit of WETH with the input amount as value reads that much ETH sent', () => {
    const call = withArgs({ ...ACROSS_CALLS.usdcNofee, value: '10000000' }, (a) => (a[2] = word(BASE_WETH)));
    expect(readAcrossCall(contracts, call)).toMatchObject({ kind: 'deposit', send: eth(8453, 10_000_000n) });
  });

  it('then a value on a SpokePool deposit is unreadable when the table pins no wrapped native token', () => {
    const chains = structuredClone(BRIDGE_CHAINS) as Record<number, BridgeChain>;
    delete chains[8453].across!.wrappedNative;
    const table = new BridgeContracts({ version: 1, chains });
    expect(readAcrossCall(table, { ...ACROSS_CALLS.prod, value: '1' })).toEqual(unreadable);
  });

  it('then a SpokePool deposit of WETH with any other value moves nothing, since the SpokePool reverts', () => {
    const call = withArgs({ ...ACROSS_CALLS.usdcNofee, value: '9999999' }, (a) => (a[2] = word(BASE_WETH)));
    expect(readAcrossCall(contracts, call)).toEqual(inert);
  });

  it('then a hex value equal to the decimal one reads the same', () => {
    const hex = { ...ACROSS_CALLS.nativeEth, value: '0x2386f26fc10000' };
    expect(readAcrossCall(contracts, hex)).toEqual(readAcrossCall(contracts, ACROSS_CALLS.nativeEth));
  });

  it('then a depositNative sent to the SpokePool moves nothing, since the SpokePool has no such function', () => {
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.nativeEth, to: ACROSS_CALLS.prod.to })).toEqual(inert);
  });

  it('then a native deposit from BNB Chain reads BNB, not ETH', () => {
    const call = withArgs({ ...ACROSS_CALLS.nativeEth, chainId: 56 }, (a) => {
      a[0] = BSC_POOL;
      a[3] = getAddress('0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c');
    });
    expect(readAcrossCall(contracts, call)).toMatchObject({
      send: { chainId: 56, token: { address: zeroAddress, known: true, symbol: 'BNB', decimals: 18 } },
    });
  });

  it('then a deposit selector sent to the periphery is unreadable', () => {
    const to = ACROSS_CALLS.nativeEth.to;
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.prod, to })).toEqual(unreadable);
  });
});

describe('given a periphery call sent to the periphery Across lists instead of the one its quotes call', () => {
  const toPeriphery = (call: BridgeCall): BridgeCall => ({ ...call, to: PERIPHERY });

  it.each([
    ['a depositNative', ACROSS_CALLS.nativeEth],
    ['a native deposit with a fee', ACROSS_CALLS.nativeFee],
    ['a swapAndBridge from USDC', ACROSS_CALLS.usdcToWeth],
    ['a swapAndBridge from ETH', ACROSS_CALLS.ethToUsdc],
  ])('then %s reads as it does on the previous periphery', (_name, call) => {
    const read = readAcrossCall(contracts, toPeriphery(call));
    expect(read).toMatchObject({ kind: 'deposit' });
    expect(read).toEqual(readAcrossCall(contracts, call));
  });

  it('then a fillDeadline of up to a year, which the periphery adds to the block time, is unreadable on either one', () => {
    const at = (fillDeadline: number) => withArgs(ACROSS_CALLS.nativeEth, (a) => (a[10] = fillDeadline));
    expect(readAcrossCall(contracts, at(21_600))).toEqual(unreadable);
    expect(readAcrossCall(contracts, toPeriphery(at(21_600)))).toEqual(unreadable);
    expect(readAcrossCall(contracts, toPeriphery(at(31_536_000)))).toEqual(unreadable);
    const quotedAt = (quote: number, fillDeadline: number) =>
      toPeriphery(
        withArgs(ACROSS_CALLS.nativeEth, (a) => {
          a[9] = quote;
          a[10] = fillDeadline;
          a[11] = 0;
        })
      );
    expect(readAcrossCall(contracts, quotedAt(31_536_001 - 4200, 31_536_001))).toEqual(unreadable);
    expect(readAcrossCall(contracts, quotedAt(31_536_001, 31_540_200))).toEqual(unreadable);
    expect(readAcrossCall(contracts, quotedAt(31_536_001, 31_540_201))).toMatchObject({
      kind: 'deposit',
      fillDeadline: 31_540_201,
    });
  });

  it('then the same call on a chain whose periphery is elsewhere is not recognized', () => {
    expect(readAcrossCall(contracts, { ...toPeriphery(ACROSS_CALLS.nativeEth), chainId: 84532 })).toBeUndefined();
  });
});

// The periphery reads a quoteTimestamp of up to a year as an age it subtracts from the block time.
describe('given a quoteTimestamp of up to a year, which the periphery reads as an age', () => {
  const quotedAt = (call: BridgeCall, q: number, quote: number) => withArgs(call, (a) => void (a[q] = quote));

  it('then periphery depositNative is unreadable at the edge of the range, and reads one second past it', () => {
    expect(readAcrossCall(contracts, quotedAt(ACROSS_CALLS.nativeEth, 9, 31_536_000))).toEqual(unreadable);
    expect(readAcrossCall(contracts, quotedAt(ACROSS_CALLS.nativeEth, 9, 31_536_001))).toMatchObject({
      kind: 'deposit',
    });
  });

  it('then SpokePool.deposit, which takes it as a timestamp, still reads', () => {
    expect(readAcrossCall(contracts, quotedAt(ACROSS_CALLS.prod, 8, 31_536_000))).toMatchObject({
      kind: 'deposit',
    });
  });
});

describe('given one field of a recognized deposit changed', () => {
  // These fields cannot move funds, so they stay in the raw details.
  const NOT_SHOWN = new Set(['exclusiveRelayer', 'quoteTimestamp', 'exclusivityParameter', 'emitData payload']);
  const changes = (base: BridgeCall, changed: BridgeCall) => {
    const before = readAcrossCall(contracts, base);
    const after = readAcrossCall(contracts, changed);
    expect(before).toMatchObject({ kind: 'deposit' });
    return (
      after === undefined || after.kind === 'unreadable' || JSON.stringify(after, big) !== JSON.stringify(before, big)
    );
  };
  const big = (_: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
  const arg = (i: number, value: unknown) => (a: unknown[]) => void (a[i] = value);

  const deposit: [string, (a: unknown[]) => void][] = [
    ['depositor', arg(0, word(OTHER))],
    ['recipient', arg(1, word(OTHER))],
    ['inputToken', arg(2, word(USDBC))],
    ['outputToken', arg(3, word(OTHER))],
    ['inputAmount', arg(4, 1n)],
    ['outputAmount', arg(5, 1n)],
    ['destinationChainId', arg(6, 10n)],
    ['exclusiveRelayer', arg(7, word(OTHER))],
    ['quoteTimestamp', arg(8, 1)],
    ['fillDeadline', arg(9, 1)],
    ['exclusivityParameter', arg(10, 99)],
    ['message', arg(11, '0x')],
  ];
  it.each(deposit)('then SpokePool.deposit %s is shown or unreadable', (name, edit) => {
    const call = withArgs(ACROSS_CALLS.prod, edit);
    expect(changes(ACROSS_CALLS.prod, call)).toBe(!NOT_SHOWN.has(name));
  });

  const native: [string, (a: unknown[]) => void][] = [
    ['spokePool', arg(0, OTHER)],
    ['depositor', arg(1, OTHER)],
    ['recipient', arg(2, word(OTHER))],
    ['inputToken', arg(3, OTHER)],
    ['inputAmount', arg(4, 1n)],
    ['outputToken', arg(5, word(OTHER))],
    ['outputAmount', arg(6, 1n)],
    ['destinationChainId', arg(7, 10n)],
    ['exclusiveRelayer', arg(8, word(OTHER))],
    ['quoteTimestamp', (a) => void (a[9] = (a[9] as number) - 60)],
    ['fillDeadline', arg(10, 1)],
    ['exclusivityParameter', arg(11, 99)],
    ['message', arg(12, '0x')],
  ];
  it.each(native)('then periphery depositNative %s is shown or unreadable', (name, edit) => {
    const call = withArgs(ACROSS_CALLS.nativeFee, edit);
    expect(changes(ACROSS_CALLS.nativeFee, call)).toBe(!NOT_SHOWN.has(name));
  });

  it('then the call value and chain are shown or unreadable', () => {
    expect(changes(ACROSS_CALLS.nativeFee, { ...ACROSS_CALLS.nativeFee, value: '1' })).toBe(true);
    expect(changes(ACROSS_CALLS.prod, { ...ACROSS_CALLS.prod, chainId: 130 })).toBe(true);
  });

  type Slot = [string, (p: Program) => void];
  const setTarget = (i: number, to: string) => (p: Program) => void (p.calls[i].target = getAddress(to));
  const setValue = (i: number, value: bigint) => (p: Program) => void (p.calls[i].value = value);
  const setData = (i: number, data: Hex) => (p: Program) => void (p.calls[i].callData = data);
  const emitPayload = (i: number) => (p: Program) => {
    const { args } = decodeFunctionData({
      abi: parseAbi(['function emitData(bytes data)']),
      data: p.calls[i].callData,
    });
    const callData = encodeFunctionData({
      abi: parseAbi(['function emitData(bytes data)']),
      functionName: 'emitData',
      args: [`${args[0]}00` as Hex],
    });
    p.calls[i].callData = callData;
  };
  const fee = (to: string, amount: bigint) => transfer(ARB_USDC, to, amount).callData;

  const programB: Slot[] = [
    ['transfer target', setTarget(0, OTHER)],
    ['transfer recipient', setData(0, fee(ATTACKER, 24_964n))],
    ['transfer amount', setData(0, fee(FEE_RECIPIENT, 1n))],
    ['transfer value', setValue(0, 1n)],
    ['first drain target', setTarget(1, OTHER)],
    ['first drain token', setData(1, drain(OTHER, ACCOUNT).callData)],
    ['first drain destination', setData(1, drain(ARB_USDC, OTHER).callData)],
    ['both drain destinations', (p) => (p.calls[1] = p.calls[2] = drain(ARB_USDC, OTHER))],
    ['first drain value', setValue(1, 1n)],
    ['emitData target', setTarget(3, OTHER)],
    ['emitData value', setValue(3, 1n)],
    ['emitData payload', emitPayload(3)],
    ['fallbackRecipient', (p) => void (p.fallbackRecipient = OTHER)],
  ];
  it.each(programB)('then program (b) %s is shown or unreadable', (name, edit) => {
    const call = withProgram(ACROSS_CALLS.prod, edit);
    expect(changes(ACROSS_CALLS.prod, call)).toBe(!NOT_SHOWN.has(name));
  });

  const programC: Slot[] = [
    ['unwrap target', setTarget(0, OTHER)],
    ['unwrap calldata', setData(0, drain(ARB_WETH, ACCOUNT).callData)],
    ['unwrap value', setValue(0, 1n)],
    ['fee target', setTarget(1, ATTACKER)],
    ['fee calldata', setData(1, '0x00')],
    ['fee value', setValue(1, 1n)],
    ['ETH drain token', setData(2, drain(OTHER, ACCOUNT).callData)],
    ['ETH drain destination', setData(2, drain(zeroAddress, OTHER).callData)],
    ['WETH drain destination', setData(3, drain(ARB_WETH, OTHER).callData)],
    [
      'both drain destinations',
      (p) => {
        p.calls[2] = drain(zeroAddress, OTHER);
        p.calls[3] = drain(ARB_WETH, OTHER);
      },
    ],
    ['WETH drain value', setValue(3, 1n)],
    ['emitData target', setTarget(4, OTHER)],
    ['emitData payload', emitPayload(4)],
    ['fallbackRecipient', (p) => void (p.fallbackRecipient = OTHER)],
  ];
  it.each(programC)('then program (c) %s is shown or unreadable', (name, edit) => {
    const call = withProgram(ACROSS_CALLS.nativeFee, edit);
    expect(changes(ACROSS_CALLS.nativeFee, call)).toBe(!NOT_SHOWN.has(name));
  });
});

const peripheryAbi = parseAbi([
  'struct Fees { uint256 amount; address recipient; }',
  'struct BaseDepositData { address inputToken; bytes32 outputToken; uint256 outputAmount; address depositor; bytes32 recipient; uint256 destinationChainId; bytes32 exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityParameter; bytes message; }',
  'struct SwapAndDepositData { Fees submissionFees; BaseDepositData depositData; address swapToken; address exchange; uint8 transferType; uint256 swapTokenAmount; uint256 minExpectedInputTokenAmount; bytes routerCalldata; bool enableProportionalAdjustment; address spokePool; uint256 nonce; }',
  'function swapAndBridge(SwapAndDepositData swapAndDepositData)',
]);
type SwapData = Record<string, unknown> & {
  submissionFees: Record<string, unknown>;
  depositData: Record<string, unknown>;
};

function withSwap(call: BridgeCall, edit: (data: SwapData) => void): BridgeCall {
  const decoded = decodeFunctionData({ abi: peripheryAbi, data: call.data as Hex });
  const tail = (call.data as Hex).slice(encodeFunctionData({ abi: peripheryAbi, ...decoded }).length);
  const [data] = decoded.args;
  const copy = { ...data, submissionFees: { ...data.submissionFees }, depositData: { ...data.depositData } };
  edit(copy);
  return {
    ...call,
    data: encodeFunctionData({ abi: peripheryAbi, functionName: 'swapAndBridge', args: [copy] } as never) + tail,
  };
}

describe('given a periphery swapAndBridge, which swaps on the origin before it deposits', () => {
  const changes = (base: BridgeCall, changed: BridgeCall) =>
    JSON.stringify(readAcrossCall(contracts, changed), big) !== JSON.stringify(readAcrossCall(contracts, base), big);
  const big = (_: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
  const set = (key: string, value: unknown) => (d: SwapData) => void (d[key] = value);
  const setDeposit = (key: string, value: unknown) => (d: SwapData) => void (d.depositData[key] = value);

  const fields: [string, (d: SwapData) => void, boolean][] = [
    ['spokePool', set('spokePool', OTHER), true],
    ['submissionFees amount', (d) => void (d.submissionFees.amount = 1n), true],
    ['swapToken', set('swapToken', OTHER), true],
    ['swapTokenAmount', set('swapTokenAmount', 1n), true],
    ['depositor', setDeposit('depositor', OTHER), true],
    ['recipient', setDeposit('recipient', word(OTHER)), true],
    ['outputToken', setDeposit('outputToken', word(OTHER)), true],
    ['outputAmount', setDeposit('outputAmount', 1n), true],
    ['destinationChainId', setDeposit('destinationChainId', 10n), true],
    ['fillDeadline', setDeposit('fillDeadline', 1), true],
    ['message', setDeposit('message', '0x'), true],
    ['inputToken', setDeposit('inputToken', OTHER), true],
    ['minExpectedInputTokenAmount', set('minExpectedInputTokenAmount', 1n), true],
    ['submissionFees recipient', (d) => void (d.submissionFees.recipient = OTHER), false],
    ['enableProportionalAdjustment', set('enableProportionalAdjustment', false), false],
    ['nonce', set('nonce', 7n), false],
    ['exclusiveRelayer', setDeposit('exclusiveRelayer', word(OTHER)), false],
    [
      'quoteTimestamp',
      (d) => void (d.depositData.quoteTimestamp = (d.depositData.quoteTimestamp as number) - 60),
      false,
    ],
    ['exclusivityParameter', setDeposit('exclusivityParameter', 99), false],
  ];
  it.each(fields)('then %s is shown or unreadable only if it can move funds', (_, edit, shown) => {
    expect(changes(ACROSS_CALLS.usdcToWeth, withSwap(ACROSS_CALLS.usdcToWeth, edit))).toBe(shown);
  });

  it('then a fillDeadline of up to a year, which the periphery adds to the block time, is unreadable', () => {
    const at = (fillDeadline: number) => ({
      ...withSwap(ACROSS_CALLS.usdcToWeth, setDeposit('fillDeadline', fillDeadline)),
      to: PERIPHERY,
    });
    expect(readAcrossCall(contracts, at(21_600))).toEqual(unreadable);
    expect(readAcrossCall(contracts, at(31_536_000))).toEqual(unreadable);
    const quotedAt = (quote: number, fillDeadline: number) => ({
      ...withSwap(ACROSS_CALLS.usdcToWeth, (d) => {
        d.depositData.quoteTimestamp = quote;
        d.depositData.fillDeadline = fillDeadline;
        d.depositData.exclusivityParameter = 0;
      }),
      to: PERIPHERY,
    });
    expect(readAcrossCall(contracts, quotedAt(31_536_001 - 4200, 31_536_001))).toEqual(unreadable);
    expect(readAcrossCall(contracts, quotedAt(31_536_001, 31_540_200))).toEqual(unreadable);
    expect(readAcrossCall(contracts, quotedAt(31_536_001, 31_540_201))).toMatchObject({
      kind: 'deposit',
      fillDeadline: 31_540_201,
    });
  });

  it('then a quoteTimestamp of up to a year, which the periphery reads as an age, is unreadable', () => {
    const quotedAt = (quote: number) =>
      withSwap(ACROSS_CALLS.usdcToWeth, (d) => void (d.depositData.quoteTimestamp = quote));
    expect(readAcrossCall(contracts, quotedAt(31_536_000))).toEqual(unreadable);
    expect(readAcrossCall(contracts, quotedAt(31_536_001))).toMatchObject({ kind: 'deposit' });
  });

  // The exchange can keep the swap and return dust; the periphery then deposits that dust.
  const poc = (d: SwapData) => {
    d.exchange = getAddress('0x000000000000000000000000000000000000dEaD');
    d.transferType = 1;
    d.minExpectedInputTokenAmount = 1n;
    d.routerCalldata = '0x';
  };

  it('then an exchange free to return 1 wei of the bridged token is unreadable', () => {
    expect(readAcrossCall(contracts, withSwap(ACROSS_CALLS.usdcToWeth, poc))).toEqual(unreadable);
    expect(readAcrossCall(contracts, withSwap(ACROSS_CALLS.ethToUsdc, poc))).toEqual(unreadable);
  });

  it('then any other exchange, transfer type and router calldata read the same while the floor covers the output', () => {
    const edit = (d: SwapData) => {
      d.exchange = OTHER;
      d.transferType = 1;
      d.routerCalldata = '0x';
    };
    for (const call of [ACROSS_CALLS.usdcToWeth, ACROSS_CALLS.ethToUsdc]) {
      expect(readAcrossCall(contracts, call)).toMatchObject({ kind: 'deposit' });
      expect(changes(call, withSwap(call, edit))).toBe(false);
    }
  });

  const base = BRIDGE_CHAINS[8453];
  it.each([
    ['the SpokePool', base.across!.spokePool],
    ['the periphery', base.across!.periphery],
    ['the previous periphery', base.across!.previousPeriphery!],
    ['the prefunded store', base.across!.prefundedStore!],
    ['the multicall handler', base.across!.multicallHandler],
    ["Relay's depository", base.relay!.depository],
    ["Relay's router", base.relay!.erc20Routers[0]],
    ["Relay's approval proxy", base.relay!.approvalProxies![0].proxy],
    ["LI.FI's Permit2Proxy", base.lifi!.permit2Proxy!],
  ])('then %s as the exchange is unreadable', (_, exchange) => {
    const call = withSwap(ACROSS_CALLS.ethToUsdc, set('exchange', exchange));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then a Relay contract the live table replaced is still unreadable as the exchange', () => {
    const { depository, approvalProxies } = base.relay!;
    const router = getAddress('0x3333333333333333333333333333333333333333');
    const relay = { ...base.relay!, depository: ATTACKER, erc20Routers: [router] };
    const live = new BridgeContracts({ version: 9, chains: overlay(BRIDGE_CHAINS, { 8453: { ...base, relay } }) });
    const through = (exchange: Hex) =>
      readAcrossCall(live, withSwap(ACROSS_CALLS.ethToUsdc, set('exchange', exchange)));

    expect(through(OTHER)).toMatchObject({ kind: 'deposit' });
    for (const address of [depository, ...approvalProxies!.map((p) => p.router), ATTACKER, router]) {
      expect(through(address)).toEqual(unreadable);
    }
  });

  it("then LI.FI's diamond as the exchange reads only with a same-chain swap", () => {
    const through = (data: Hex) =>
      withSwap(ACROSS_CALLS.usdcToWeth, (d) => {
        d.exchange = base.lifi!.diamond;
        d.routerCalldata = data;
      });
    expect(readAcrossCall(contracts, through(baseUsdcWeth.data))).toMatchObject({ kind: 'deposit' });
    expect(readAcrossCall(contracts, through(baseArbitrumPolymer.data))).toEqual(unreadable);
    expect(readAcrossCall(contracts, through('0x1234'))).toEqual(unreadable);
  });

  it("then LI.FI's diamond on Arc as the exchange reads only with a same-chain swap", () => {
    const through = (data: Hex) => ({
      ...withSwap(ACROSS_CALLS.usdcToWeth, (d) => {
        d.exchange = '0xA4072583658Fae592A3506A42431cb6316a8d40b';
        d.routerCalldata = data;
        d.spokePool = BRIDGE_CHAINS[5042].across!.spokePool;
        d.minExpectedInputTokenAmount = 5_000_000n;
        Object.assign(d.depositData, {
          inputToken: '0x3600000000000000000000000000000000000000',
          outputToken: word(ARB_USDC),
          outputAmount: 5_000_000n,
          recipient: word(ACCOUNT),
          destinationChainId: 42161n,
          message: '0x',
        });
      }),
      chainId: 5042,
      to: BRIDGE_CHAINS[5042].across!.periphery,
    });
    expect(readAcrossCall(contracts, through(baseUsdcWeth.data))).toMatchObject({ kind: 'deposit' });
    expect(readAcrossCall(contracts, through(baseArbitrumPolymer.data))).toEqual(unreadable);
  });

  it('then a swap on OP Sepolia, where neither Relay nor LI.FI is pinned, reads unless the exchange is the SpokePool', () => {
    const { spokePool, periphery } = BRIDGE_CHAINS[11155420].across!;
    const through = (exchange: Hex) => ({
      ...withSwap(ACROSS_CALLS.usdcToWeth, (d) => {
        d.exchange = exchange;
        d.spokePool = spokePool;
        d.minExpectedInputTokenAmount = 5_000_000n;
        Object.assign(d.depositData, {
          inputToken: '0x5fd84259d66Cd46123540766Be93DFE6D43130D7',
          outputToken: word('0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d'),
          outputAmount: 5_000_000n,
          recipient: word(ACCOUNT),
          destinationChainId: 421614n,
          message: '0x',
        });
      }),
      chainId: 11155420,
      to: periphery,
    });
    expect(readAcrossCall(contracts, through(OTHER))).toMatchObject({
      kind: 'deposit',
      destinationChainId: 421614,
      recipient: ACCOUNT,
      receive: { kind: 'minimum', amount: { amount: 5_000_000n } },
    });
    expect(readAcrossCall(contracts, through(spokePool))).toEqual(unreadable);
  });

  it('then a floor equal to the output reads, and one unit below is unreadable', () => {
    const floor = (amount: bigint) => withSwap(ACROSS_CALLS.ethToUsdc, set('minExpectedInputTokenAmount', amount));
    expect(readAcrossCall(contracts, floor(23_888_407n))).toMatchObject({ kind: 'deposit' });
    expect(readAcrossCall(contracts, floor(23_888_406n))).toEqual(unreadable);
  });

  it('then the floor and the output compare across decimals, USDC with 6 on Base and 18 on BSC', () => {
    const toBsc = (outputAmount: bigint) =>
      withSwap(ACROSS_CALLS.ethToUsdc, (d) => {
        Object.assign(d.depositData, {
          destinationChainId: 56n,
          outputToken: word(BSC_USDC),
          outputAmount,
          recipient: word(ACCOUNT),
          message: '0x',
        });
      });
    expect(readAcrossCall(contracts, toBsc(23_904_714n * 10n ** 12n))).toMatchObject({
      receive: { kind: 'minimum', amount: { amount: 23_904_714n * 10n ** 12n } },
    });
    expect(readAcrossCall(contracts, toBsc(23_904_714n * 10n ** 12n + 1n))).toEqual(unreadable);
  });

  it('then an output token that is not the bridged asset is unreadable, since the floor cannot be compared', () => {
    const withOutput = (outputToken: string) =>
      withSwap(ACROSS_CALLS.ethToUsdc, (d) => {
        Object.assign(d.depositData, {
          outputToken: word(outputToken),
          outputAmount: 1n,
          recipient: word(ACCOUNT),
          message: '0x',
        });
      });
    expect(readAcrossCall(contracts, withOutput(ARB_USDC))).toMatchObject({ kind: 'deposit' });
    expect(readAcrossCall(contracts, withOutput(ARB_WETH))).toEqual(unreadable);
  });

  it('then the swap amount is what the account approves and sends, not the bridged amount', () => {
    expect(
      readAcrossCall(contracts, withSwap(ACROSS_CALLS.usdcToWeth, set('swapTokenAmount', 5_000_000n)))
    ).toMatchObject({
      send: usdc(8453, BASE_USDC, 5_000_000n),
    });
  });

  it('then a value that is not the swap amount, or a value on an ERC-20 swap, is unreadable', () => {
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.ethToUsdc, value: '1' })).toEqual(unreadable);
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.usdcToWeth, value: '10000000' })).toEqual(unreadable);
  });

  it('then a bridged token not pinned on the origin is unreadable, since the exchange could fake the swap', () => {
    expect(readAcrossCall(contracts, withSwap(ACROSS_CALLS.usdcToWeth, setDeposit('inputToken', OTHER)))).toEqual(
      unreadable
    );
    expect(readAcrossCall(contracts, withSwap(ACROSS_CALLS.ethToUsdc, setDeposit('inputToken', USDBC)))).toEqual(
      unreadable
    );
  });

  it('then a swap to a chain the table lacks is unreadable', () => {
    expect(
      readAcrossCall(contracts, withSwap(ACROSS_CALLS.usdcToWeth, setDeposit('destinationChainId', 999n)))
    ).toEqual(unreadable);
  });

  it('then a value with a swap token other than WETH is unreadable', () => {
    expect(readAcrossCall(contracts, withSwap(ACROSS_CALLS.ethToUsdc, set('swapToken', BASE_USDC)))).toEqual(
      unreadable
    );
  });

  it('then swapAndBridge sent to the SpokePool moves nothing, since the SpokePool has no such function', () => {
    expect(readAcrossCall(contracts, { ...ACROSS_CALLS.usdcToWeth, to: ACROSS_CALLS.prod.to })).toEqual(inert);
  });

  it('then a byte after the tag reads the same swap', () => {
    const call = { ...ACROSS_CALLS.usdcToWeth, data: ACROSS_CALLS.usdcToWeth.data + '00' };
    expect(readAcrossCall(contracts, call)).toEqual(readAcrossCall(contracts, ACROSS_CALLS.usdcToWeth));
  });
});

describe('given a destination swap through a router in the handler program', () => {
  const swapRead = { kind: 'minimum', amount: { chainId: 42161, token: { address: ARB, known: false } } };

  it('then the bridged token left over may go back to the recipient or stay, and still reads', () => {
    const call = withProgram(ACROSS_CALLS.usdcToArb, (p) => p.calls.splice(3, 1));
    expect(readAcrossCall(contracts, call)).toMatchObject({ recipient: ACCOUNT, receive: swapRead });
  });

  it('then a zero fallback recipient reads the same', () => {
    const call = withProgram(ACROSS_CALLS.usdcToArb, (p) => (p.fallbackRecipient = zeroAddress));
    expect(readAcrossCall(contracts, call)).toMatchObject({ receive: swapRead });
  });

  it('then the bought token sent to another address names that address as the recipient', () => {
    const call = withProgram(ACROSS_CALLS.usdcToArb, (p) => {
      p.calls[2] = drain(ARB, OTHER);
      p.calls[3] = drain(ARB_USDC, OTHER);
      p.fallbackRecipient = OTHER;
    });
    expect(readAcrossCall(contracts, call)).toMatchObject({ recipient: OTHER, receive: swapRead });
  });

  const mutants: [string, (p: Program) => void][] = [
    ['a fallback recipient other than the recipient', (p) => void (p.fallbackRecipient = ATTACKER)],
    ['the left over bridged token sent elsewhere', (p) => void (p.calls[3] = drain(ARB_USDC, ATTACKER))],
    ['a router call with value', (p) => void (p.calls[1].value = 1n)],
    ['a router call that is not execute', (p) => void (p.calls[1].callData = transfer(ARB, ATTACKER, 1n).callData)],
    ['a router call to another address than the drain', (p) => void (p.calls[1].target = ATTACKER)],
    ['the bridged token drained as the bought one', (p) => void (p.calls[2] = drain(ARB_USDC, ACCOUNT))],
    ['an extra call', (p) => p.calls.splice(4, 0, transfer(ARB, ATTACKER, 1n))],
    ['no router call', (p) => p.calls.splice(1, 1)],
    [
      'a router other than the pinned UniversalRouter, even with the bridged token drained to it',
      (p) => {
        p.calls[0] = drain(ARB_USDC, ATTACKER);
        p.calls[1].target = ATTACKER;
      },
    ],
  ];
  it.each(mutants)('then %s is unreadable', (_, edit) => {
    expect(readAcrossCall(contracts, withProgram(ACROSS_CALLS.usdcToArb, edit))).toEqual(unreadable);
  });
});

describe('given an Across call that needs a table entry the table in use lacks', () => {
  const without = (change: (chains: Record<number, BridgeChain>) => void) => {
    const chains = structuredClone(BRIDGE_CHAINS) as Record<number, BridgeChain>;
    change(chains);
    return new BridgeContracts({ version: 1, chains });
  };
  const dropToken = (chainId: number, token: string) => (chains: Record<number, BridgeChain>) => {
    for (const key of Object.keys(chains[chainId].tokens)) {
      if (key.toLowerCase() === token.toLowerCase()) delete chains[chainId].tokens[key as typeof BASE_USDC];
    }
  };

  it('then a swapAndBridge whose output token is missing is unreadable', () => {
    const table = without(dropToken(42161, ARB_WETH));
    expect(readAcrossCall(table, ACROSS_CALLS.usdcToWeth)).toEqual(unreadable);
    expect(readAcrossCall(contracts, ACROSS_CALLS.usdcToWeth)).toMatchObject({ kind: 'deposit' });
  });

  it('then a destination swap on a chain with no swap router is unreadable', () => {
    const table = without((chains) => delete chains[42161].across!.swapRouter);
    expect(readAcrossCall(table, ACROSS_CALLS.usdcToArb)).toEqual(unreadable);
  });

  it('then a LiFi swap on a chain with no pinned diamond is unreadable', () => {
    const table = without((chains) => delete chains[4663].across!.lifiDiamond);
    expect(readAcrossCall(table, ACROSS_CALLS.usdcToNvdaLifi)).toEqual(unreadable);
  });

  it('then a native deposit on a chain with no wrapped native is unreadable', () => {
    const table = without((chains) => delete chains[8453].across!.wrappedNative);
    expect(readAcrossCall(table, ACROSS_CALLS.nativeEth)).toEqual(unreadable);
  });
});

describe('given the router steps of a destination swap', () => {
  const swapRead = { kind: 'minimum', amount: { chainId: 42161, token: { address: ARB, known: false } } };
  const routerAbi = parseAbi([
    'function execute(bytes commands, bytes[] inputs)',
    'function execute(bytes commands, bytes[] inputs, uint256 deadline)',
  ]);
  const v3Swap = parseAbiParameters('address, uint256, uint256, bytes, bool');
  const v2Swap = parseAbiParameters('address, uint256, uint256, address[], bool');
  const BRIDGED = 9_973_142n;
  type Step = { command: number; input: Hex };

  // Rewrites the live quote's `execute`, keeping Uniswap's tag after the arguments.
  function withSteps(edit: (steps: Step[]) => void): BridgeCall {
    return withProgram(ACROSS_CALLS.usdcToArb, (p) => {
      const data = p.calls[1].callData;
      const decoded = decodeFunctionData({ abi: routerAbi, data });
      const tail = data.slice(encodeFunctionData({ abi: routerAbi, ...decoded }).length);
      const [commands, inputs, ...rest] = decoded.args;
      const steps = [...hexToBytes(commands)].map((command, i) => ({ command, input: inputs[i] }));
      edit(steps);
      const args = [toHex(new Uint8Array(steps.map((s) => s.command))), steps.map((s) => s.input), ...rest];
      p.calls[1].callData = (encodeFunctionData({ abi: routerAbi, functionName: 'execute', args } as never) +
        tail) as Hex;
    });
  }
  const v3 = (recipient: string, amountIn: bigint, path: Hex, payerIsUser = false): Step => ({
    command: 0x00,
    input: encodeAbiParameters(v3Swap, [getAddress(recipient), amountIn, 1n, path, payerIsUser]),
  });
  const pool = (from: string, to: string) => concat([from as Hex, '0x0001f4', to as Hex]);
  const toArb = pool(ARB_USDC, ARB);

  it('then the quote rebuilt as a five-argument swap of the whole bridged amount reads the same', () => {
    const call = withSteps((steps) => void (steps[0] = v3(HANDLER, BRIDGED, toArb)));
    expect(readAcrossCall(contracts, call)).toMatchObject({ recipient: ACCOUNT, receive: swapRead });
  });

  it('then a split into two swaps that spend the bridged amount reads, through WETH or a V2 pool', () => {
    const half = BRIDGED / 2n;
    const call = withSteps((steps) => {
      steps.splice(0, 1, v3(HANDLER, half, concat([pool(ARB_USDC, ARB_WETH), '0x000bb8', ARB])), {
        command: 0x08,
        input: encodeAbiParameters(v2Swap, [HANDLER, BRIDGED - half, 1n, [ARB_USDC, ARB], false]),
      });
    });
    expect(readAcrossCall(contracts, call)).toMatchObject({ recipient: ACCOUNT, receive: { amount: { amount: 2n } } });
  });

  const mutants: [string, (steps: Step[]) => void][] = [
    ['the swap paid to another address than the handler', (s) => void (s[0] = v3(ATTACKER, BRIDGED, toArb))],
    [
      'a sweep after the swap',
      (s) =>
        void s.push({
          command: 0x04,
          input: encodeAbiParameters(parseAbiParameters('address, address, uint256'), [ARB, ATTACKER, 0n]),
        }),
    ],
    ['a swap allowed to revert', (s) => void (s[0].command = 0x80)],
    [
      'a swap with no minimum output',
      (s) => void (s[0].input = encodeAbiParameters(v3Swap, [HANDLER, BRIDGED, 0n, toArb, false])),
    ],
    ['a swap paid by the user through Permit2', (s) => void (s[0] = v3(HANDLER, BRIDGED, toArb, true))],
    [
      'a swap into another token than the drained one',
      (s) => void (s[0] = v3(HANDLER, BRIDGED, pool(ARB_USDC, ARB_WETH))),
    ],
    ['a swap from another token than the bridged one', (s) => void (s[0] = v3(HANDLER, BRIDGED, pool(ARB_WETH, ARB)))],
    [
      'a swap that leaves part of the bridged amount in the router',
      (s) => void (s[0] = v3(HANDLER, BRIDGED - 1n, toArb)),
    ],
    ['a path with bytes after its last token', (s) => void (s[0] = v3(HANDLER, BRIDGED, concat([toArb, '0x00'])))],
    ['more commands than inputs', (s) => void s.push({ command: 0x00, input: '0x' })],
    ['no steps', (s) => void s.splice(0)],
  ];
  it.each(mutants)('then %s is unreadable', (_, edit) => {
    expect(readAcrossCall(contracts, withSteps(edit))).toEqual(unreadable);
  });
});

describe('given the Uniswap v4 swap of a destination program', () => {
  const USDG = getAddress('0x5fc5360d0400a0fd4f2af552add042d716f1d168');
  const swapRead = { kind: 'minimum', amount: { chainId: 4663, token: { address: NVDA, known: false } } };
  const routerAbi = parseAbi(['function execute(bytes commands, bytes[] inputs)']);
  const actionsAbi = parseAbiParameters('bytes actions, bytes[] params');
  const exactInAbi = parseAbiParameters(
    '(address currencyIn, (address intermediateCurrency, uint24 fee, int24 tickSpacing, address hooks, bytes hookData)[] path, uint256[] maxHopSlippage, uint128 amountIn, uint128 amountOutMinimum)'
  );
  const settleAbi = parseAbiParameters('address currency, uint256 amount, bool payerIsUser');
  const takeAbi = parseAbiParameters('address currency, address recipient, uint256 amount');
  type Hop = { intermediateCurrency: Hex; fee: number; tickSpacing: number; hooks: Hex; hookData: Hex };
  type V4 = {
    actions: Hex;
    swap: { currencyIn: Hex; path: Hop[]; maxHopSlippage: bigint[]; amountIn: bigint; amountOutMinimum: bigint };
    settle: [Hex, bigint, boolean];
    take: [Hex, Hex, bigint];
    extra: Hex[];
  };

  // Decodes the quote's V4_SWAP input, lets the test change it, and puts it back before Uniswap's tag.
  function withV4(edit: (v4: V4) => void): BridgeCall {
    return withProgram(ACROSS_CALLS.usdcToNvda, (p) => {
      const data = p.calls[1].callData;
      const decoded = decodeFunctionData({ abi: routerAbi, data });
      const tail = data.slice(encodeFunctionData({ abi: routerAbi, ...decoded }).length);
      const [actions, [swap, settle, take]] = decodeAbiParameters(actionsAbi, decoded.args[1][0]);
      const v4: V4 = {
        actions,
        swap: structuredClone(decodeAbiParameters(exactInAbi, swap)[0]) as V4['swap'],
        settle: [...decodeAbiParameters(settleAbi, settle)] as V4['settle'],
        take: [...decodeAbiParameters(takeAbi, take)] as V4['take'],
        extra: [],
      };
      edit(v4);
      const params = [
        encodeAbiParameters(exactInAbi, [v4.swap]),
        encodeAbiParameters(settleAbi, v4.settle),
        encodeAbiParameters(takeAbi, v4.take),
        ...v4.extra,
      ];
      const input = encodeAbiParameters(actionsAbi, [v4.actions, params]);
      p.calls[1].callData = (encodeFunctionData({
        abi: routerAbi,
        functionName: 'execute',
        args: [decoded.args[0], [input]],
      }) + tail) as Hex;
    });
  }
  const hop = (token: string, hooks: string = zeroAddress, hookData: Hex = '0x'): Hop => ({
    intermediateCurrency: getAddress(token),
    fee: 375,
    tickSpacing: 4,
    hooks: getAddress(hooks),
    hookData,
  });

  it('then the quote taken apart and put back as it was reads the same', () => {
    expect(
      readAcrossCall(
        contracts,
        withV4(() => undefined)
      )
    ).toMatchObject({ recipient: OTHER, receive: swapRead });
  });

  it('then a path of two pools without hooks reads the token it ends in', () => {
    const call = withV4((v) => void v.swap.path.unshift(hop(ARB_WETH)));
    expect(readAcrossCall(contracts, call)).toMatchObject({ recipient: OTHER, receive: swapRead });
  });

  const mutants: [string, (v4: V4) => void][] = [
    ['a hook on the pool', (v) => void (v.swap.path[0].hooks = ATTACKER)],
    ['a hook on the first of two pools', (v) => void v.swap.path.unshift(hop(ARB_WETH, ATTACKER))],
    ['hook data', (v) => void (v.swap.path[0].hookData = '0x01')],
    ['no pool', (v) => void (v.swap.path = [])],
    ['the bought token paid to another address', (v) => void (v.take[1] = ATTACKER)],
    ['another token taken than the one swapped into', (v) => void (v.take[0] = ARB_WETH)],
    ['a take of a fixed amount', (v) => void (v.take[2] = 1n)],
    ['a settle paid by the user', (v) => void (v.settle[2] = true)],
    ['a settle of a fixed amount', (v) => void (v.settle[1] = 1n)],
    ['a settle of another token than the one swapped from', (v) => void (v.settle[0] = ARB_WETH)],
    ['a swap from another token than the bridged one', (v) => void (v.swap.currencyIn = v.settle[0] = ARB_WETH)],
    [
      'an extra action that takes the other token to another address',
      (v) => {
        v.actions = `${v.actions}0e`;
        v.extra.push(encodeAbiParameters(takeAbi, [USDG, ATTACKER, 0n]));
      },
    ],
    ['actions in another order', (v) => void (v.actions = '0x070e0b')],
    ['a swap of less than the bridged amount', (v) => void (v.swap.amountIn -= 1n)],
    ['a swap of more than the bridged amount', (v) => void (v.swap.amountIn += 1n)],
  ];
  it.each(mutants)('then %s is unreadable', (_, edit) => {
    expect(readAcrossCall(contracts, withV4(edit))).toEqual(unreadable);
  });
});

describe('given the LiFi swap of a destination program', () => {
  const USDG = getAddress('0x5fc5360d0400a0fd4f2af552add042d716f1d168');
  const DIAMOND = getAddress('0xb477751b76cf82d00a686a1232f5fcd772414af3');
  const RH_HANDLER = getAddress('0xa8ad2e87e2043711d8bec77e8bc3e2683c0ab6bd');
  const BRIDGED = 49_875_030n;
  const minimum = {
    kind: 'minimum',
    amount: { chainId: 4663, amount: 218887748524464186n, token: { address: NVDA, known: false } },
  };
  const lifiAbi = parseAbi([
    'struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }',
    'function swapTokensSingleV3ERC20ToERC20(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, SwapData swapData)',
  ]);
  type Swap = {
    callTo: Hex;
    approveTo: Hex;
    sendingAssetId: Hex;
    receivingAssetId: Hex;
    fromAmount: bigint;
    callData: Hex;
    requiresDeposit: boolean;
  };
  type Args = [Hex, string, string, Hex, bigint, Swap];

  // Decodes the quote's swap on the diamond, lets the test change it, and puts it back.
  function withLifi(edit: (args: Args) => void, change?: (p: Program) => void): BridgeCall {
    return withProgram(ACROSS_CALLS.usdcToNvdaLifi, (p) => {
      const decoded = decodeFunctionData({ abi: lifiAbi, data: p.calls[1].callData });
      const args = structuredClone(decoded.args) as unknown as Args;
      edit(args);
      p.calls[1].callData = encodeFunctionData({ abi: lifiAbi, functionName: decoded.functionName, args } as never);
      change?.(p);
    });
  }
  const withCalls = (edit: (p: Program) => void) => withProgram(ACROSS_CALLS.usdcToNvdaLifi, edit);
  const rhDrain = (token: string, to: string) => ({ ...drain(token, to), target: RH_HANDLER });
  const approve = (token: string, spender: string, amount = 2n ** 256n - 1n) => ({
    target: getAddress(token),
    callData: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [getAddress(spender), amount] }),
    value: 0n,
  });

  it('then the quote taken apart and put back as it was reads the same', () => {
    expect(
      readAcrossCall(
        contracts,
        withLifi(() => undefined)
      )
    ).toMatchObject({
      recipient: OTHER,
      receive: minimum,
    });
  });

  it('then a swap step that calls a bridge contract of the destination is unreadable', () => {
    const call = withLifi((a) => void (a[5].callTo = BRIDGE_CHAINS[4663].across!.spokePool));
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then a swap step that calls a destination contract the live table replaced is unreadable', () => {
    const chain = BRIDGE_CHAINS[4663];
    const across = { ...chain.across!, spokePool: OTHER };
    const live = new BridgeContracts({ version: 9, chains: overlay(BRIDGE_CHAINS, { 4663: { ...chain, across } }) });
    const step = (callTo: Hex) =>
      readAcrossCall(
        live,
        withLifi((a) => void (a[5].callTo = callTo))
      );

    expect(step(ATTACKER)).toMatchObject({ kind: 'deposit' });
    expect(step(chain.across!.spokePool)).toEqual(unreadable);
  });

  it('then any other exchange call and its calldata read the same', () => {
    const call = withLifi((a) => {
      a[5].callTo = a[5].approveTo = ATTACKER;
      a[5].callData = '0x1234';
      a[5].requiresDeposit = false;
    });
    expect(readAcrossCall(contracts, call)).toMatchObject({ recipient: OTHER, receive: minimum });
  });

  it('then an approval of another amount and a zero fallback recipient still read', () => {
    const call = withCalls((p) => {
      p.calls[0] = approve(USDG, DIAMOND, 1n);
      p.fallbackRecipient = zeroAddress;
    });
    expect(readAcrossCall(contracts, call)).toMatchObject({ recipient: OTHER, receive: minimum });
  });

  it('then the bought token sent to another address names that address as the recipient', () => {
    const call = withCalls((p) => {
      p.calls[2] = rhDrain(NVDA, ATTACKER);
      p.calls[3] = rhDrain(USDG, ATTACKER);
      p.fallbackRecipient = ATTACKER;
    });
    expect(readAcrossCall(contracts, call)).toMatchObject({ recipient: ATTACKER, receive: minimum });
  });

  const swapMutants: [string, (a: Args) => void][] = [
    ['a receiver other than the handler', (a) => void (a[3] = ATTACKER.toLowerCase() as Hex)],
    ['the handler of another chain as receiver', (a) => void (a[3] = HANDLER.toLowerCase() as Hex)],
    ['a sending asset other than the bridged token', (a) => void (a[5].sendingAssetId = ARB_WETH.toLowerCase() as Hex)],
    [
      'a receiving asset other than the drained one',
      (a) => void (a[5].receivingAssetId = ARB_WETH.toLowerCase() as Hex),
    ],
    ['a swap of less than the bridged amount', (a) => void (a[5].fromAmount = BRIDGED - 1n)],
    ['a swap of more than the bridged amount', (a) => void (a[5].fromAmount = BRIDGED + 1n)],
    ['a floor of zero', (a) => void (a[4] = 0n)],
  ];
  it.each(swapMutants)('then %s is unreadable', (_, edit) => {
    expect(readAcrossCall(contracts, withLifi(edit))).toEqual(unreadable);
  });

  it('then a swap into the native token is unreadable, since the diamond reads its balance as an ERC-20', () => {
    const call = withLifi(
      (a) => void (a[5].receivingAssetId = zeroAddress),
      (p) => void (p.calls[2] = rhDrain(zeroAddress, OTHER))
    );
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  it('then a swap of the bridged token into itself is unreadable', () => {
    const call = withLifi(
      (a) => void (a[5].receivingAssetId = USDG.toLowerCase() as Hex),
      (p) => void (p.calls[2] = rhDrain(USDG, OTHER))
    );
    expect(readAcrossCall(contracts, call)).toEqual(unreadable);
  });

  const mutants: [string, (p: Program) => void][] = [
    ['an approval of another spender than the diamond', (p) => void (p.calls[0] = approve(USDG, ATTACKER))],
    ['an approval of another token than the bridged one', (p) => void (p.calls[0] = approve(NVDA, DIAMOND))],
    ['an approval with value', (p) => void (p.calls[0].value = 1n)],
    ['an approval that is not canonical', (p) => void (p.calls[0].callData = `${p.calls[0].callData}00`)],
    ['a transfer in place of the approval', (p) => void (p.calls[0] = transfer(USDG, ATTACKER, 1n))],
    ['no approval', (p) => void p.calls.splice(0, 1)],
    [
      'a diamond other than the pinned one, approved and called',
      (p) => {
        p.calls[0] = approve(USDG, ATTACKER);
        p.calls[1].target = ATTACKER;
      },
    ],
    ['a swap call to another address than the approved diamond', (p) => void (p.calls[1].target = ATTACKER)],
    ['a swap call with value', (p) => void (p.calls[1].value = 1n)],
    ['a swap call that is not canonical', (p) => void (p.calls[1].callData = `${p.calls[1].callData}00`)],
    ['another function of the diamond', (p) => void (p.calls[1].callData = transfer(USDG, ATTACKER, 1n).callData)],
    ['the bridged token drained as the bought one', (p) => void (p.calls[2] = rhDrain(USDG, OTHER))],
    ['a fallback recipient other than the recipient', (p) => void (p.fallbackRecipient = ATTACKER)],
    [
      'the bought token drained to another address than the fallback recipient',
      (p) => void (p.calls[2] = rhDrain(NVDA, ATTACKER)),
    ],
    ['the left over bridged token sent elsewhere', (p) => void (p.calls[3] = rhDrain(USDG, ATTACKER))],
    ['an extra call', (p) => p.calls.splice(4, 0, transfer(NVDA, ATTACKER, 1n))],
    ['an extra call after the emits', (p) => p.calls.push(transfer(NVDA, ATTACKER, 1n))],
    ['no drain of the bought token', (p) => void p.calls.splice(2, 2)],
    ['no drain of the bridged token the diamond hands back', (p) => void p.calls.splice(3, 1)],
  ];
  it.each(mutants)('then %s is unreadable', (_, edit) => {
    expect(readAcrossCall(contracts, withCalls(edit))).toEqual(unreadable);
  });
});

describe('given a destination swap that pays the JAW app fee in the bought token', () => {
  const USDG = getAddress('0x5fc5360d0400a0fd4f2af552add042d716f1d168');
  const LIFI_MINIMUM = 432_126_270_703_165_309n;
  // amountOutMinimum of the quote's v4 swap.
  const ROUTER_FLOOR = 12_833_914_145_227_777n;
  const OTHER_FEE_RECIPIENT = getAddress('0x2222222222222222222222222222222222222222');
  const swapFee = { chainId: 4663, amount: 32_084_785_363_069n, token: { address: NVDA, known: false } };
  const lifiFee = { chainId: 4663, amount: 1_080_315_676_757_913n, token: { address: NVDA, known: false } };
  const feeRead = (amount: typeof swapFee) => ({ amount, recipient: FEE_RECIPIENT, jaw: true });

  describe('through Uniswap', () => {
    const call = ACROSS_CALLS.usdcToNvdaFee;

    it('then it reads as a deposit to the recipient with the fee and the router floor less the fee', () => {
      expect(readAcrossCall(contracts, call)).toMatchObject({
        kind: 'deposit',
        recipient: OTHER,
        receive: {
          kind: 'minimum',
          amount: { chainId: 4663, amount: ROUTER_FLOOR - swapFee.amount, token: { address: NVDA, known: false } },
        },
        fee: feeRead(swapFee),
      });
    });

    it('then a JAW fee of 1% of the router floor reads, and one unit more is unreadable', () => {
      const fee = (amount: bigint) =>
        withProgram(call, (p) => void (p.calls[2] = transfer(NVDA, FEE_RECIPIENT, amount)));
      expect(readAcrossCall(contracts, fee(ROUTER_FLOOR / 100n))).toMatchObject({ kind: 'deposit' });
      expect(readAcrossCall(contracts, fee(ROUTER_FLOOR / 100n + 1n))).toEqual(unreadable);
    });

    it('then a fee to another address reads without the JAW label, and the floor less that fee', () => {
      const amount = ROUTER_FLOOR / 2n;
      const edited = withProgram(call, (p) => void (p.calls[2] = transfer(NVDA, OTHER_FEE_RECIPIENT, amount)));
      expect(readAcrossCall(contracts, edited)).toMatchObject({
        receive: { kind: 'minimum', amount: { amount: ROUTER_FLOOR - amount } },
        fee: { recipient: OTHER_FEE_RECIPIENT, jaw: false },
      });
    });

    const mutants: [string, (p: Program) => void][] = [
      ['two fee transfers', (p) => p.calls.splice(3, 0, { ...p.calls[2] })],
      ['a fee transfer of the bridged token', (p) => void (p.calls[2] = transfer(USDG, FEE_RECIPIENT, 1n))],
      ['a fee transfer after the drain of the bought token', (p) => p.calls.splice(3, 0, p.calls.splice(2, 1)[0])],
      ['a fee transfer with value', (p) => void (p.calls[2].value = 1n)],
      ['a fee of the whole router floor', (p) => void (p.calls[2] = transfer(NVDA, OTHER_FEE_RECIPIENT, ROUTER_FLOOR))],
      ['a fee transfer that is not canonical', (p) => void (p.calls[2].callData = `${p.calls[2].callData}00`)],
    ];
    it.each(mutants)('then %s is unreadable', (_, edit) => {
      expect(readAcrossCall(contracts, withProgram(call, edit))).toEqual(unreadable);
    });
  });

  describe('through LiFi', () => {
    const call = ACROSS_CALLS.usdcToNvdaLifiFee;

    it('then it reads as a deposit to the recipient with the fee and the minimum less the fee', () => {
      expect(readAcrossCall(contracts, call)).toMatchObject({
        kind: 'deposit',
        recipient: OTHER,
        receive: {
          kind: 'minimum',
          amount: { chainId: 4663, amount: LIFI_MINIMUM - lifiFee.amount, token: { address: NVDA, known: false } },
        },
        fee: feeRead(lifiFee),
      });
    });

    const mutants: [string, (p: Program) => void][] = [
      ['two fee transfers', (p) => p.calls.splice(3, 0, { ...p.calls[2] })],
      ['a fee transfer of the bridged token', (p) => void (p.calls[2] = transfer(USDG, FEE_RECIPIENT, 1n))],
      ['a fee transfer after the drain of the bought token', (p) => p.calls.splice(3, 0, p.calls.splice(2, 1)[0])],
      [
        'a JAW fee above 1% of the minimum',
        (p) => void (p.calls[2] = transfer(NVDA, FEE_RECIPIENT, LIFI_MINIMUM / 100n + 1n)),
      ],
      ['a fee equal to the minimum', (p) => void (p.calls[2] = transfer(NVDA, OTHER_FEE_RECIPIENT, LIFI_MINIMUM))],
      ['a fee above the minimum', (p) => void (p.calls[2] = transfer(NVDA, OTHER_FEE_RECIPIENT, LIFI_MINIMUM + 1n))],
    ];
    it.each(mutants)('then %s is unreadable', (_, edit) => {
      expect(readAcrossCall(contracts, withProgram(call, edit))).toEqual(unreadable);
    });
  });
});

// A SpokePool takes a deposit up to an hour after its quote time and puts no floor on the deadline.
// Until the exclusivity deadline only the exclusive relayer can fill. A deposit reads only when any
// relayer keeps ten minutes to fill it, wherever in that hour it lands.
describe('given the time a deposit leaves relayers to fill it', () => {
  const R = 31_536_000;
  type Terms = { q: number; f: number; p: number; x: Hex };
  const paths: [string, BridgeCall, (call: BridgeCall, t: Partial<Terms>) => BridgeCall][] = [
    ['SpokePool.deposit', ACROSS_CALLS.prod, (call, t) => withTerms(call, 8, t)],
    ['periphery depositNative', ACROSS_CALLS.nativeEth, (call, t) => withTerms(call, 9, t)],
    [
      'periphery swapAndBridge',
      ACROSS_CALLS.usdcToWeth,
      (call, { q, f, p, x }) =>
        withSwap(call, (d) => {
          if (x !== undefined) d.depositData.exclusiveRelayer = x;
          if (q !== undefined) d.depositData.quoteTimestamp = q;
          if (f !== undefined) d.depositData.fillDeadline = f;
          if (p !== undefined) d.depositData.exclusivityParameter = p;
        }),
    ],
  ];
  function withTerms(call: BridgeCall, at: number, { q, f, p, x }: Partial<Terms>): BridgeCall {
    return withArgs(call, (a) => {
      if (x !== undefined) a[at - 1] = x;
      if (q !== undefined) a[at] = q;
      if (f !== undefined) a[at + 1] = f;
      if (p !== undefined) a[at + 2] = p;
    });
  }
  const q = 1_800_000_000;

  describe.each(paths)('on %s', (_, call, set) => {
    const read = (t: Partial<Terms>) => readAcrossCall(contracts, set(call, { q, ...t }));

    it('then a deadline one second short of the hour and ten minutes is unreadable, and one at it reads', () => {
      for (const seconds of [0, 1, 3599, 3600, 3601, 4199]) {
        expect(read({ f: q + seconds, p: 0 })).toEqual(unreadable);
      }
      expect(read({ f: q + 4200, p: 0 })).toMatchObject({ kind: 'deposit', fillDeadline: q + 4200 });
    });

    it('then an exclusivity offset that ends one second inside the last ten minutes is unreadable', () => {
      const f = q + 7200;
      expect(read({ f, p: f - 600 - (q + 3600) })).toMatchObject({ kind: 'deposit' });
      expect(read({ f, p: f - 600 - (q + 3600) + 1 })).toEqual(unreadable);
      expect(read({ f, p: 1 })).toMatchObject({ kind: 'deposit' });
    });

    it('then an exclusivity date that ends one second inside the last ten minutes is unreadable', () => {
      const f = q + 7200;
      expect(read({ f, p: f - 600 })).toMatchObject({ kind: 'deposit' });
      expect(read({ f, p: f - 599 })).toEqual(unreadable);
      expect(read({ f, p: f })).toEqual(unreadable);
      expect(read({ f, p: 2 ** 32 - 1 })).toEqual(unreadable);
    });

    it('then an exclusivity date already past still needs the hour and ten minutes', () => {
      expect(read({ f: q + 4199, p: R + 1 })).toEqual(unreadable);
      expect(read({ f: q + 4200, p: R + 1 })).toMatchObject({ kind: 'deposit' });
      expect(read({ f: q + 4200, p: q + 3600 })).toMatchObject({ kind: 'deposit' });
      expect(read({ f: q + 4200, p: q + 3601 })).toEqual(unreadable);
    });

    it('then a year of exclusivity is an offset and one second more is a date', () => {
      expect(read({ f: q + 7200, p: R })).toEqual(unreadable);
      expect(read({ f: q + 7200, p: R + 1 })).toMatchObject({ kind: 'deposit' });
    });

    // The pool reverts an exclusivity period with no exclusive relayer, so the period still counts.
    it('then a zero exclusive relayer leaves the exclusivity period counted', () => {
      const x = pad('0x00', { size: 32 });
      expect(read({ f: q + 7200, p: 3000, x })).toMatchObject({ kind: 'deposit' });
      expect(read({ f: q + 7200, p: 3001, x })).toEqual(unreadable);
      expect(read({ f: q + 7200, p: q + 6601, x })).toEqual(unreadable);
      expect(read({ f: q + 4200, p: 0, x })).toMatchObject({ kind: 'deposit' });
    });

    it('then a quote near the top of uint32, where no deadline can be late enough, is unreadable', () => {
      expect(read({ q: 2 ** 32 - 1, f: 2 ** 32 - 1, p: 0 })).toEqual(unreadable);
      expect(read({ q: 2 ** 32 - 4200, f: 2 ** 32 - 1, p: 0 })).toEqual(unreadable);
      expect(read({ q: 2 ** 32 - 4201, f: 2 ** 32 - 1, p: 0 })).toMatchObject({ kind: 'deposit' });
    });
  });

  it('then on SpokePool.deposit, a deadline inside the relative range is unreadable even with the window', () => {
    const set = paths[0][2];
    expect(readAcrossCall(contracts, set(ACROSS_CALLS.prod, { q: R - 4200, f: R, p: 0 }))).toEqual(unreadable);
    expect(readAcrossCall(contracts, set(ACROSS_CALLS.prod, { q: R + 1 - 4200, f: R + 1, p: 0 }))).toMatchObject({
      kind: 'deposit',
    });
  });

  it.each(Object.entries(ACROSS_CALLS))('then the recorded %s call still reads with its deadline', (_, call) => {
    const read = readAcrossCall(contracts, call);
    expect(read).toMatchObject({ kind: 'deposit' });
    expect((read as { fillDeadline: number }).fillDeadline).toBeGreaterThan(R);
  });
});
