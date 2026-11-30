import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { encodeFunctionData, getAddress, parseAbi, toHex, zeroAddress, type Address, type Hex } from 'viem';
import { BRIDGE_CHAINS } from './contracts';
import { readLifiCall } from './lifi';
import { LIFI_SWAP_QUOTES } from './lifi.fixtures';
import { BridgeContracts } from './table';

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
