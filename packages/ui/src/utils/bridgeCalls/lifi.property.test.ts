import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  parseAbi,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem';
import { BRIDGE_CHAINS } from './contracts';
import { readLifiCall } from './lifi';
import {
  baseArbitrumAcrossMcp,
  baseArbitrumPolymerMcp,
  LIFI_SWAP_QUOTES,
  type LifiQuoteFixture,
} from './lifi.fixtures';
import { BridgeContracts } from './table';
import type { BridgeCall } from './view';

const contracts = new BridgeContracts({ version: 1, chains: BRIDGE_CHAINS });
const pinned = Object.entries(BRIDGE_CHAINS).flatMap(([id, chain]) =>
  chain.lifi ? [{ chainId: Number(id), diamond: chain.lifi.diamond }] : []
);
const diamonds = new Set(pinned.map((p) => p.diamond.toLowerCase()));
const UNREADABLE = { kind: 'unreadable', what: 'LI.FI call' };

const SWAP_DATA =
  '(address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit)';
const ABI = parseAbi([
  `function swapTokensMultipleV3ERC20ToERC20(bytes32 transactionId, string integrator, string referrer, address receiver, uint256 minAmountOut, ${SWAP_DATA}[] swapData)`,
]);

const address = fc.uint8Array({ minLength: 20, maxLength: 20 }).map((bytes) => getAddress(toHex(bytes)));
const token = address.filter((a) => a !== zeroAddress);
const amount = fc.bigInt({ min: 1n, max: 2n ** 128n });
const chain = fc.constantFrom(...pinned);

type Step = { pulls: boolean; fromAmount: bigint; token: Address; takes?: Address };
type Route = { receiver: Address; input: Address; output: Address; minOut: bigint; steps: Step[] };

// The marked steps take `input`; the others swap what earlier steps bought. The last step ends in `output`.
const route: fc.Arbitrary<Route> = fc
  .record({
    receiver: address,
    input: token,
    output: token,
    minOut: amount,
    steps: fc.array(fc.record({ pulls: fc.boolean(), fromAmount: amount, token }), { minLength: 1, maxLength: 4 }),
  })
  .filter(({ steps }) => steps.some((s) => s.pulls));

function encode(r: Route): Hex {
  const steps = r.steps.map((s, i) => ({
    callTo: r.receiver,
    approveTo: r.receiver,
    sendingAssetId: s.takes ?? (s.pulls ? r.input : s.token),
    receivingAssetId: i === r.steps.length - 1 ? r.output : s.token,
    fromAmount: s.fromAmount,
    callData: '0x' as Hex,
    requiresDeposit: s.pulls,
  }));
  return encodeFunctionData({
    abi: ABI,
    functionName: 'swapTokensMultipleV3ERC20ToERC20',
    args: [`0x${'11'.repeat(32)}`, 'jaw', '', r.receiver, r.minOut, steps],
  });
}

describe('readLifiCall, for any input', () => {
  it('given any calldata to a pinned diamond, then it reads a swap or a bridge or calls it unreadable, never nothing', () => {
    fc.assert(
      fc.property(chain, fc.uint8Array({ maxLength: 400 }), ({ chainId, diamond }, bytes) => {
        const read = readLifiCall(contracts, { chainId, to: diamond, data: toHex(bytes), value: '0' });
        expect(['swap', 'deposit', 'unreadable']).toContain(read?.kind);
      })
    );
  });

  it('given a call to any address that is not a pinned diamond, then it reads nothing', () => {
    fc.assert(
      fc.property(chain, address, fc.constantFrom(...LIFI_SWAP_QUOTES), ({ chainId }, to, f) => {
        fc.pre(!diamonds.has(to.toLowerCase()));
        expect(readLifiCall(contracts, { chainId, to, data: f.data, value: '0' })).toBeUndefined();
      })
    );
  });

  it('given any bytes after a real swap, then it is unreadable', () => {
    fc.assert(
      fc.property(fc.constantFrom(...LIFI_SWAP_QUOTES), fc.uint8Array({ minLength: 1, maxLength: 64 }), (f, extra) => {
        const data = `${f.data}${toHex(extra).slice(2)}` as Hex;
        expect(readLifiCall(contracts, { chainId: f.chainId, to: f.to, data, value: f.value })).toEqual(UNREADABLE);
      })
    );
  });

  it('given a route that pulls one token, then it shows the sum pulled, the floor and the receiver of the call', () => {
    fc.assert(
      fc.property(chain, route, ({ chainId, diamond }, r) => {
        const read = readLifiCall(contracts, { chainId, to: diamond, data: encode(r), value: '0' });
        const pulled = r.steps.filter((s) => s.pulls).reduce((sum, s) => sum + s.fromAmount, 0n);

        expect(read).toMatchObject({
          kind: 'swap',
          send: { chainId, amount: pulled, token: { address: r.input } },
          receive: { kind: 'minimum', amount: { chainId, amount: r.minOut, token: { address: r.output } } },
          receiver: r.receiver,
        });
      })
    );
  });

  it('given a route that also pulls a second token, then it is unreadable', () => {
    fc.assert(
      fc.property(chain, route, token, ({ chainId, diamond }, r, second) => {
        fc.pre(second !== r.input);
        const data = encode({
          ...r,
          steps: [{ pulls: true, fromAmount: 1n, token: second, takes: second }, ...r.steps],
        });
        expect(readLifiCall(contracts, { chainId, to: diamond, data, value: '0' })).toEqual(UNREADABLE);
      })
    );
  });
});

const BRIDGE_ABI = parseAbi([
  'struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }',
  'struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }',
  'struct AcrossV4Data { bytes32 receiverAddress; bytes32 refundAddress; bytes32 sendingAssetId; bytes32 receivingAssetId; uint256 outputAmount; uint128 outputAmountMultiplier; bytes32 exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityParameter; bytes message; }',
  'struct PolymerCCTPData { uint256 polymerTokenFee; uint256 maxCCTPFee; bytes32 nonEVMReceiver; bytes32 solanaReceiverATA; uint32 minFinalityThreshold; address refundRecipient; bytes hookData; }',
  'function swapAndStartBridgeTokensViaAcrossV4(BridgeData bridgeData, SwapData[] swapData, AcrossV4Data acrossData)',
  'function swapAndStartBridgeTokensViaPolymerCCTP(BridgeData bridgeData, SwapData[] swapData, PolymerCCTPData polymerData)',
]);
type Terms = Record<string, unknown>;

// A fixture's bridge call with its minAmount and bridge terms changed.
function rebridge(f: LifiQuoteFixture, minAmount: bigint, change: (terms: Terms) => Terms): BridgeCall {
  const { functionName, args } = decodeFunctionData({ abi: BRIDGE_ABI, data: f.data });
  const [bridge, steps, terms] = args as unknown as [Terms, Terms[], Terms];
  const data = encodeFunctionData({
    abi: BRIDGE_ABI,
    functionName,
    args: [{ ...bridge, minAmount }, steps, change(terms)],
  } as never);
  return { chainId: f.chainId, to: f.to, data, value: f.value };
}

const shown = (read: ReturnType<typeof readLifiCall>) =>
  read?.kind === 'deposit' ? read.receive.amount.amount : undefined;

describe('readLifiCall, for any bridge floor', () => {
  // AcrossFacetV4 deposits at least minAmount and asks for that times the multiplier over 1e18.
  it('given any Across minAmount and multiplier, then the minimum shown is what the deposit asks for, never more', () => {
    fc.assert(
      fc.property(amount, fc.bigInt({ min: 0n, max: 2n ** 128n - 1n }), (minAmount, multiplier) => {
        const call = rebridge(baseArbitrumAcrossMcp, minAmount, (t) => ({ ...t, outputAmountMultiplier: multiplier }));
        const guaranteed = (minAmount * multiplier) / 10n ** 18n;
        const read = readLifiCall(contracts, call);

        if (guaranteed === 0n) expect(read).toEqual(UNREADABLE);
        else expect(shown(read)).toBe(guaranteed);
      })
    );
  });

  // Polymer burns minAmount less its fee, and CCTP keeps at most maxCCTPFee of that.
  it('given any Polymer minAmount and fees, then the minimum shown is what arrives after both fees, never more', () => {
    const fee = fc.bigInt({ min: 0n, max: 2n ** 127n });
    fc.assert(
      fc.property(amount, fee, fee, (minAmount, polymerTokenFee, maxCCTPFee) => {
        const call = rebridge(baseArbitrumPolymerMcp, minAmount, (t) => ({ ...t, polymerTokenFee, maxCCTPFee }));
        const arrives = minAmount - polymerTokenFee - maxCCTPFee;
        const read = readLifiCall(contracts, call);

        if (arrives <= 0n) expect(read).toEqual(UNREADABLE);
        else expect(shown(read)).toBe(arrives);
      })
    );
  });
});
