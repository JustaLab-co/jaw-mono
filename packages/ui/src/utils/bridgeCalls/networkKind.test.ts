import { describe, expect, it } from 'vitest';
import { MAINNET_CHAINS, TESTNET_CHAINS } from '@jaw.id/core';
import { encodeFunctionData, getAddress, hashStruct, pad, parseAbi, zeroAddress, type Address, type Hex } from 'viem';
import type { AcrossAttestedOrder, AcrossSignedOrder } from './acrossAttestation';
import { readBridgeBatch } from './batch';
import {
  ACROSS_CALLS,
  RELAY_NATIVE_SWAP,
  RELAY_SWAP,
  RELAY_USDC_APPROVE,
  RELAY_USDC_DEPOSIT,
  RELAY_USDC_ORDER,
  SIGNER,
} from './fixtures';
import { BRIDGE_CHAINS, type BridgeChain } from './contracts';
import { PROXY_ABI as LIFI_PROXY_ABI } from './lifi';
import {
  baseArbitrumAcrossMcp,
  baseArbitrumPolymerMcp,
  baseProxyPermit2Single,
  baseSepoliaSepoliaAcross,
  type LifiQuoteFixture,
} from './lifi.fixtures';
import { PROXY_ABI as RELAY_PROXY_ABI, ROUTER_ABI as RELAY_ROUTER_ABI } from './relay';
import { ORDER_TYPES } from './relayOrder';
import { BridgeContracts, snapshotContracts } from './table';
import type { BridgeCall } from './view';
import { mixedRefusal } from './mixedNetworks';

const contracts = snapshotContracts();

const ARBITRUM = { id: 42161, usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' };
const BASE = { id: 8453, usdc: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' };
const SEPOLIA = { id: 11155111, usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' };
const FUJI = { id: 43113, usdc: '0x5425890298aed601595a70AB815c96711a31Bc65' };
const BASE_SEPOLIA_USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const OTHER = '0x1111111111111111111111111111111111111111';

const SEPOLIA_ROUTER = pad('0xA1BEa5fe917450041748Dbbbe7E9AC57A4bBEBaB');
const BASE_SEPOLIA_ROUTER = pad('0xF5042e6ffaC5a625D4E7848e0b01373D8eB9e222');

type Side = { id: number; usdc: string };
const hex = (address: string) => address.slice(2).toLowerCase();
const chainWord = (id: number) => id.toString(16).padStart(64, '0');

/** The same call with its destination chain and the USDC paid there swapped for another chain's. */
const redirect = (call: BridgeCall, from: Side, to: Side): BridgeCall => ({
  ...call,
  data: call.data
    ?.toLowerCase()
    .replaceAll(chainWord(from.id), chainWord(to.id))
    .replaceAll(hex(from.usdc), hex(to.usdc)),
});

type Order = typeof RELAY_USDC_ORDER;
const relayOrder = (change: (order: Order) => void): Order => {
  const order = structuredClone(RELAY_USDC_ORDER);
  change(order);
  return order;
};
const toSepolia = (order: Order) => {
  order.inputs[0].refunds.splice(1);
  order.output.chainId = 'sepolia';
  order.output.extraData = SEPOLIA_ROUTER;
  order.output.payments[0].currency = SEPOLIA.usdc;
};
const relayRequest = (order: Order, deposit: BridgeCall = RELAY_USDC_DEPOSIT) => {
  const id = hashStruct({ types: ORDER_TYPES, primaryType: 'Order', data: order as never });
  const call = { ...deposit, data: (deposit.data ?? '').slice(0, -64) + id.slice(2) };
  return { call, capability: { optional: true, orderData: order } };
};
const readRelay = (order: Order, deposit?: BridgeCall) => {
  const { call, capability } = relayRequest(order, deposit);
  return readBridgeBatch(contracts, [call], SIGNER, capability);
};
const refuseRelay = (order: Order, deposit?: BridgeCall) => {
  const { call, capability } = relayRequest(order, deposit);
  return mixedRefusal(contracts, [call], capability);
};

const STORE_ORDER_ID = '0x433656bc0785064a0c9d6a59188b070b9f8f2824dec28bdb51214f06ce53fcb4';
const STORE: BridgeCall = {
  chainId: 8453,
  to: '0xC3C54DEB984E847949CB0400e0baDA8103e1F069',
  value: '0',
  data: `0x1e04ce08${hex(STORE_ORDER_ID)}${pad(BASE.usdc as Hex).slice(2)}${(5_000_000).toString(16).padStart(64, '0')}`,
};
const storeOrder = (order: Partial<AcrossAttestedOrder>): AcrossAttestedOrder => ({
  orderId: STORE_ORDER_ID,
  destinationChainId: ARBITRUM.id,
  token: ARBITRUM.usdc as Address,
  recipient: SIGNER,
  minAmount: 4_990_000n,
  refund: null,
  expiresAt: 2_000_000_000,
  ...order,
});
const signedOrder = (order: Partial<AcrossAttestedOrder>): AcrossSignedOrder => {
  const { orderId, destinationChainId, refund } = storeOrder(order);
  return { orderId, destinationChainId, refundChainIds: refund?.tokens.map(({ chainId }) => chainId) ?? [] };
};
const readStore = (order: Partial<AcrossAttestedOrder>) =>
  readBridgeBatch(contracts, [STORE], SIGNER, undefined, storeOrder(order));
const refuseStore = (order: Partial<AcrossAttestedOrder>) =>
  mixedRefusal(contracts, [STORE], undefined, signedOrder(order));
const refundOn = (...chainIds: number[]) => ({
  refund: { recipient: SIGNER, tokens: chainIds.map((chainId) => ({ chainId, address: zeroAddress })) },
});

const lifiCall = ({ chainId, to, data, value }: LifiQuoteFixture): BridgeCall => ({
  chainId,
  to,
  data,
  value,
});
const LIFI_ACCOUNT = getAddress(baseArbitrumAcrossMcp.receiver);
const readLifi = (call: BridgeCall) => readBridgeBatch(contracts, [call], LIFI_ACCOUNT);

const refuse = (...calls: BridgeCall[]) => mixedRefusal(contracts, calls);
const mixes = (from: string, to: string) =>
  `This bridge mixes a real network and a test network: ${from} and ${to}. Use networks of the same kind.`;

const ACROSS_VALID = ACROSS_CALLS.usdcNofee;
const ACROSS_TO_SEPOLIA = redirect(ACROSS_VALID, ARBITRUM, SEPOLIA);
const LIFI_TO_SEPOLIA = redirect(lifiCall(baseArbitrumAcrossMcp), ARBITRUM, SEPOLIA);
const LIFI_TO_BASE = redirect(lifiCall(baseSepoliaSepoliaAcross), SEPOLIA, BASE);

/** The same call with only its destination chain swapped. */
const sendTo = (call: BridgeCall, from: number, to: number): BridgeCall => ({
  ...call,
  data: call.data?.toLowerCase().replaceAll(chainWord(from), chainWord(to)),
});

const fromBaseSepolia = (o: Order) => {
  o.solverChainId = 'base-sepolia';
  o.solver = '0x3e34b27a9bf37D8424e1a58aC7fc4D06914B76B9';
  o.inputs[0].payment.chainId = 'base-sepolia';
  o.inputs[0].payment.currency = BASE_SEPOLIA_USDC;
  o.inputs[0].refunds.splice(1);
  o.inputs[0].refunds[0].chainId = 'base-sepolia';
  o.inputs[0].refunds[0].extraData = BASE_SEPOLIA_ROUTER;
};
const RELAY_BASE_SEPOLIA_DEPOSIT = {
  ...RELAY_USDC_DEPOSIT,
  chainId: 84532,
  to: '0x5Feab8dB4534F9F7E2669Bb260c57a01aD1c12e3',
  data: RELAY_USDC_DEPOSIT.data?.toLowerCase().replace(hex(BASE.usdc), hex(BASE_SEPOLIA_USDC)),
};

describe('given the networks of the bridge table', () => {
  it.each(Object.keys(BRIDGE_CHAINS))('when it is %s, then core lists it as real or as test, not both', (id) => {
    const lists = [MAINNET_CHAINS, TESTNET_CHAINS].filter((chains) => chains.some((c) => c.id === Number(id)));
    expect(lists).toHaveLength(1);
  });
});

describe('given a bridge between a real network and a test network', () => {
  it.each([
    ['an Across deposit', () => refuse(ACROSS_TO_SEPOLIA), 'Base', 'Sepolia'],
    [
      'an order Across signed',
      () => refuseStore({ destinationChainId: SEPOLIA.id, token: SEPOLIA.usdc as Address }),
      'Base',
      'Sepolia',
    ],
    ['a Relay order', () => refuseRelay(relayOrder(toSepolia)), 'Base', 'Sepolia'],
    ['a LI.FI bridge', () => refuse(LIFI_TO_SEPOLIA), 'Base', 'Sepolia'],
    ['a LI.FI bridge from the test network', () => refuse(LIFI_TO_BASE), 'Base Sepolia', 'Base'],
    [
      'a Relay order from the test network',
      () => refuseRelay(relayOrder(fromBaseSepolia), RELAY_BASE_SEPOLIA_DEPOSIT),
      'Base Sepolia',
      'Arbitrum',
    ],
    [
      'an Across deposit to a test network the table lacks',
      () => refuse(redirect(ACROSS_VALID, ARBITRUM, FUJI)),
      'Base',
      'Avalanche Fuji',
    ],
    [
      'an order Across signed to a test network the table lacks',
      () => refuseStore({ destinationChainId: FUJI.id }),
      'Base',
      'Avalanche Fuji',
    ],
  ])('when it is %s, then the reason names both networks', (_, read, from, to) => {
    expect(read()).toBe(mixes(from, to));
  });

  it.each<[string, (order: Order) => void]>([
    [
      'fees',
      (o) =>
        o.fees.push({
          recipientChainId: 'base',
          recipient: OTHER,
          currencyChainId: 'base',
          currency: BASE.usdc,
          amount: '1',
        } as never),
    ],
    ['a solver it does not know', (o) => (o.solver = OTHER)],
    ['an amount that is not the one of the deposit', (o) => (o.inputs[0].payment.amount = '1')],
    ['two inputs', (o) => o.inputs.push(structuredClone(o.inputs[0]))],
  ])('when the Relay order of the deposit has %s, then it is refused though its terms are not shown', (_, change) => {
    const order = relayOrder((o) => {
      toSepolia(o);
      change(o);
    });
    expect(refuseRelay(order)).toBe(mixes('Base', 'Sepolia'));
  });
});

describe('given an Across deposit that a real quote gave, sent to a test network', () => {
  const quotes: [string, BridgeCall, number][] = [
    ['a message that pays a fee', ACROSS_CALLS.prod, ARBITRUM.id],
    ['a USDC fee', ACROSS_CALLS.usdcFee, ARBITRUM.id],
    ['another recipient', ACROSS_CALLS.usdcOtherRecipient, ARBITRUM.id],
    ['the native coin', ACROSS_CALLS.nativeEth, ARBITRUM.id],
    ['the native coin and a fee', ACROSS_CALLS.nativeFee, ARBITRUM.id],
    ['the native coin of Ethereum', ACROSS_CALLS.ethToEthMainnet, 1],
    ['a swap at the destination', ACROSS_CALLS.usdcToArb, ARBITRUM.id],
    ['a swap before the deposit', ACROSS_CALLS.usdcToWeth, ARBITRUM.id],
    ['a swap of the native coin before the deposit', ACROSS_CALLS.ethToUsdc, ARBITRUM.id],
    ['a swap to a stock', ACROSS_CALLS.usdcToNvda, 4663],
    ['a swap to a stock through LI.FI', ACROSS_CALLS.usdcToNvdaLifi, 4663],
  ];

  it.each(quotes)('when it carries %s, then it is refused, and the quote itself is not', (_, call, destination) => {
    expect(refuse(sendTo(call, destination, SEPOLIA.id))).toBe(mixes('Base', 'Sepolia'));
    expect(refuse(sendTo(call, destination, FUJI.id))).toBe(mixes('Base', 'Avalanche Fuji'));
    expect(refuse(call)).toBeUndefined();
  });

  it.each<[string, (data: string) => string]>([
    [
      'a zero output token',
      (data) =>
        data.replace(
          pad(SEPOLIA.usdc as Hex)
            .slice(2)
            .toLowerCase(),
          chainWord(0)
        ),
    ],
    ['no time to fill it', (data) => data.slice(0, 10 + 9 * 64) + chainWord(1) + data.slice(10 + 10 * 64)],
    ['its calldata in upper case', (data) => `0x${data.slice(2).toUpperCase()}`],
  ])('when it has %s, then it is refused though its terms are not shown', (_, change) => {
    const data = change(ACROSS_TO_SEPOLIA.data as string);
    expect(data).not.toBe(ACROSS_TO_SEPOLIA.data);
    expect(refuse({ ...ACROSS_TO_SEPOLIA, data })).toBe(mixes('Base', 'Sepolia'));
  });

  it.each(['spokePool', 'periphery', 'previousPeriphery'] as const)(
    'when it goes to the %s of the table, then it is refused',
    (contract) => {
      const to = BRIDGE_CHAINS[8453].across?.[contract];
      expect(refuse({ ...ACROSS_TO_SEPOLIA, to } as BridgeCall)).toBe(mixes('Base', 'Sepolia'));
    }
  );

  it('when it carries a value the pool does not take, then it is refused', () => {
    expect(refuse({ ...ACROSS_TO_SEPOLIA, value: '1' })).toBe(mixes('Base', 'Sepolia'));
  });
});

describe('given a deposit through another function of the SpokePool', () => {
  const pool = parseAbi([
    'function depositV3(address, address, address, address, uint256, uint256, uint256, address, uint32, uint32, uint32, bytes)',
    'function depositNow(bytes32, bytes32, bytes32, bytes32, uint256, uint256, uint256, bytes32, uint32, uint32, bytes)',
    'function unsafeDeposit(bytes32, bytes32, bytes32, bytes32, uint256, uint256, uint256, bytes32, uint256, uint32, uint32, uint32, bytes)',
  ]);
  const usdc = BASE.usdc as Address;
  const [account, token, none] = [pad(SIGNER), pad(usdc), pad(zeroAddress)];

  it.each<[string, (to: bigint) => Hex]>([
    [
      'depositV3',
      (to) =>
        encodeFunctionData({
          abi: pool,
          functionName: 'depositV3',
          args: [SIGNER, SIGNER, usdc, zeroAddress, 5n, 4n, to, zeroAddress, 1, 2, 0, '0x'],
        }),
    ],
    [
      'depositNow',
      (to) =>
        encodeFunctionData({
          abi: pool,
          functionName: 'depositNow',
          args: [account, account, token, none, 5n, 4n, to, none, 2, 0, '0x'],
        }),
    ],
    [
      'unsafeDeposit',
      (to) =>
        encodeFunctionData({
          abi: pool,
          functionName: 'unsafeDeposit',
          args: [account, account, token, none, 5n, 4n, to, none, 7n, 1, 2, 0, '0x'],
        }),
    ],
  ])('when it is %s, then only a mix of networks is refused', (_, encode) => {
    const deposit = (to: number) => ({ ...ACROSS_VALID, data: encode(BigInt(to)) });
    expect(refuse(deposit(SEPOLIA.id))).toBe(mixes('Base', 'Sepolia'));
    expect(refuse(deposit(ARBITRUM.id))).toBeUndefined();
  });
});

describe('given a LI.FI bridge whose terms the screen cannot show', () => {
  // The bridge data of the quote, sent to a facet that this wallet has no reader for.
  const otherFacet = (call: BridgeCall): BridgeCall => ({ ...call, data: `0x12345678${call.data?.slice(10)}` });
  it.each([
    [
      'Across to a network the table lacks',
      sendTo(lifiCall(baseArbitrumAcrossMcp), ARBITRUM.id, FUJI.id),
      'Avalanche Fuji',
    ],
    [
      'Polymer to a network with no USDC of its own',
      sendTo(lifiCall(baseArbitrumPolymerMcp), ARBITRUM.id, SEPOLIA.id),
      'Sepolia',
    ],
    ['a facet it does not know', otherFacet(LIFI_TO_SEPOLIA), 'Sepolia'],
  ])('when it is %s, then it is refused', (_, call, destination) => {
    expect(refuse(call)).toBe(mixes('Base', destination));
  });

  it('when a facet it does not know bridges between real networks, then this rule does not refuse it', () => {
    expect(refuse(otherFacet(lifiCall(baseArbitrumAcrossMcp)))).toBeUndefined();
  });
});

describe('given calldata with bytes after its arguments', () => {
  const longer = (call: BridgeCall): BridgeCall => ({ ...call, data: `${call.data}00` });
  const relay = relayRequest(relayOrder(toSepolia));
  it.each([
    ['an Across deposit', () => refuse(longer(ACROSS_TO_SEPOLIA))],
    ['a LI.FI bridge', () => refuse(longer(LIFI_TO_SEPOLIA))],
    ['a Relay deposit', () => mixedRefusal(contracts, [longer(relay.call)], relay.capability)],
    [
      'an order Across signed',
      () => mixedRefusal(contracts, [longer(STORE)], undefined, signedOrder({ destinationChainId: SEPOLIA.id })),
    ],
  ])('when it is %s to a test network, then it is refused', (_, read) => {
    expect(read()).toBe(mixes('Base', 'Sepolia'));
  });
});

describe('given a bridge that a contract of the table forwards', () => {
  const base = BRIDGE_CHAINS[8453];
  const permit2Proxy = base.lifi?.permit2Proxy as Address;
  const from = (to: Address, data: Hex): BridgeCall => ({ chainId: 8453, to, data, value: '0' });
  const bytes = (call: BridgeCall) => call.data as Hex;
  const run = (call: BridgeCall) =>
    [
      { target: ACROSS_VALID.to as Address, allowFailure: false, value: 0n, callData: bytes(ACROSS_VALID) },
      { target: call.to as Address, allowFailure: false, value: 0n, callData: bytes(call) },
    ] as const;
  const viaPermit2 = (call: BridgeCall) =>
    from(
      permit2Proxy,
      encodeFunctionData({
        abi: LIFI_PROXY_ABI,
        functionName: 'callDiamondWithPermit2',
        args: [bytes(call), { permitted: { token: BASE.usdc as Address, amount: 5n }, nonce: 0n, deadline: 1n }, '0x'],
      })
    );
  const viaPermit = (call: BridgeCall) =>
    from(
      permit2Proxy,
      encodeFunctionData({
        abi: LIFI_PROXY_ABI,
        functionName: 'callDiamondWithEIP2612Signature',
        args: [BASE.usdc as Address, 5n, 1n, 27, pad('0x1'), pad('0x2'), bytes(call)],
      })
    );
  const viaPool = (call: BridgeCall) =>
    from(
      ACROSS_VALID.to as Address,
      encodeFunctionData({
        abi: parseAbi(['function multicall(bytes[] data)']),
        functionName: 'multicall',
        args: [[bytes(ACROSS_VALID), bytes(call)]],
      })
    );
  const viaRelayRouter = (router: Address) => (call: BridgeCall) =>
    from(
      router,
      encodeFunctionData({
        abi: RELAY_ROUTER_ABI,
        functionName: 'multicall',
        args: [run(call), SIGNER, SIGNER, '0x'],
      })
    );
  const viaRelayProxy = (call: BridgeCall) =>
    from(
      RELAY_SWAP.to as Address,
      encodeFunctionData({
        abi: RELAY_PROXY_ABI,
        functionName: 'transferAndMulticall',
        args: [[BASE.usdc as Address], [5n], run(call), SIGNER, SIGNER, '0x'],
      })
    );

  it.each<[string, (call: BridgeCall) => BridgeCall, BridgeCall, BridgeCall]>([
    ["LI.FI's proxy with Permit2", viaPermit2, LIFI_TO_SEPOLIA, lifiCall(baseArbitrumAcrossMcp)],
    ["LI.FI's proxy with a token permit", viaPermit, LIFI_TO_SEPOLIA, lifiCall(baseArbitrumAcrossMcp)],
    ["the SpokePool's multicall", viaPool, ACROSS_TO_SEPOLIA, ACROSS_VALID],
    ["Relay's approval proxy", viaRelayProxy, ACROSS_TO_SEPOLIA, ACROSS_VALID],
    ["Relay's router", viaRelayRouter(RELAY_NATIVE_SWAP.to as Address), ACROSS_TO_SEPOLIA, ACROSS_VALID],
    [
      "Relay's router, with a multicall inside",
      (call) => viaRelayRouter(RELAY_NATIVE_SWAP.to as Address)(viaPool(call)),
      ACROSS_TO_SEPOLIA,
      ACROSS_VALID,
    ],
  ])('when it goes through %s, then only a mix of networks is refused', (_, forward, mixed, valid) => {
    expect(refuse(forward(mixed))).toBe(mixes('Base', 'Sepolia'));
    expect(refuse(forward(valid))).toBeUndefined();
  });

  it.each<[string, Address[], Address]>([
    ['adds a router', [OTHER], OTHER],
    ['no longer lists the router of a proxy', [], base.relay?.approvalProxies?.[0].router as Address],
  ])('when a live table %s, then a mix through that router is refused too', (_, routers, router) => {
    const chains = structuredClone(BRIDGE_CHAINS) as Record<number, BridgeChain>;
    chains[8453].relay = { ...chains[8453].relay, erc20Routers: routers } as BridgeChain['relay'];
    const live = new BridgeContracts({ version: 4, chains });
    expect(mixedRefusal(live, [viaRelayRouter(router)(ACROSS_TO_SEPOLIA)])).toBe(mixes('Base', 'Sepolia'));
  });

  it("when Relay's router makes the deposit of a mixed Relay order, then it is refused", () => {
    const { call, capability } = relayRequest(relayOrder(toSepolia));
    const forwarded = viaRelayRouter(RELAY_NATIVE_SWAP.to as Address)(call);
    expect(mixedRefusal(contracts, [forwarded], capability)).toBe(mixes('Base', 'Sepolia'));
  });

  it('when a request has hundreds of Relay deposits, then its long order is read once', () => {
    const { call, capability } = relayRequest(
      relayOrder((order) => {
        toSepolia(order);
        order.output.calls = Array(5_000).fill('0x');
      })
    );
    const start = performance.now();
    expect(mixedRefusal(contracts, [...Array(400).fill(RELAY_USDC_DEPOSIT), call], capability)).toBe(
      mixes('Base', 'Sepolia')
    );
    expect(performance.now() - start).toBeLessThan(1_000);
  }, 60_000);

  describe('when multicalls hold multicalls that repeat one call', () => {
    const word = (value: number) => value.toString(16).padStart(64, '0');
    // Every entry of the array points at the same bytes.
    const repeated = (call: BridgeCall, times: number): BridgeCall => {
      const data = hex(bytes(call));
      const entries = word(times * 32).repeat(times);
      const padding = '0'.repeat((64 - (data.length % 64)) % 64);
      return from(
        ACROSS_VALID.to as Address,
        `0xac9650d8${word(32)}${word(times)}${entries}${word(data.length / 2)}${data}${padding}`
      );
    };

    it('then a mix inside is refused', () => {
      expect(refuse(repeated(repeated(ACROSS_TO_SEPOLIA, 10), 10))).toBe(mixes('Base', 'Sepolia'));
    });

    it('then one that adds up to too much data is not opened', () => {
      const filler = from(ACROSS_VALID.to as Address, `0x${'00'.repeat(63 * 1024)}`);
      expect(refuse(repeated(filler, 20), repeated(ACROSS_TO_SEPOLIA, 1))).toBe(mixes('Base', 'Sepolia'));
      expect(refuse(repeated(repeated(ACROSS_TO_SEPOLIA, 10), 100))).toBe(mixes('Base', 'Sepolia'));
      expect(refuse(repeated(repeated(ACROSS_TO_SEPOLIA, 2_100), 1))).toBeUndefined();
    });

    const inTime = (read: () => void) => {
      const start = performance.now();
      read();
      expect(performance.now() - start).toBeLessThan(1_000);
    };

    it('then the answer does not wait for the thousands of calls they add up to', () => {
      const valid = [1, 2, 3].reduce((call) => repeated(call, 50), ACROSS_VALID);
      inTime(() => {
        expect(refuse(valid)).toBeUndefined();
        expect(refuse(valid, ACROSS_TO_SEPOLIA)).toBe(mixes('Base', 'Sepolia'));
      });
    }, 60_000);

    it('then the answer does not wait for one with half a byte', () => {
      const whole = bytes(repeated(from(OTHER, `0x${'11'.repeat(20_000)}`), 2_000));
      // The decoder pads it back to `whole`. Read without the pad, the array seems to have zero entries.
      const entry = 10 + 64 * 16;
      const odd = `${whole.slice(0, 10)}${whole.slice(11, entry)}${word(0)}${whole.slice(entry + 64)}` as Hex;
      inTime(() => expect(refuse(from(ACROSS_VALID.to as Address, odd))).toBeUndefined());
    }, 60_000);

    it('then the answer does not wait for one that cannot be decoded', () => {
      const inner = bytes(repeated(from(OTHER, `0x${'11'.repeat(14_000)}`), 500));
      // The last entry points past the end, so it fails after reading the others.
      const last = 10 + 64 * (2 + 499);
      const broken = from(
        ACROSS_VALID.to as Address,
        `${inner.slice(0, last)}${'f'.repeat(64)}${inner.slice(last + 64)}` as Hex
      );
      inTime(() => expect(refuse(repeated(broken, 200))).toBeUndefined());
    }, 60_000);
  });
});

describe('given every Across pool of the table and every network core lists', () => {
  const pools = Object.entries(BRIDGE_CHAINS).flatMap(([id, { across }]) =>
    across ? [[Number(id), across] as const] : []
  );
  const isTest = (id: number) => TESTNET_CHAINS.some((chain) => chain.id === id);
  it.each(pools)('when the deposit leaves %s, then it is refused exactly when it mixes', (origin, { spokePool }) => {
    for (const { id } of [...MAINNET_CHAINS, ...TESTNET_CHAINS]) {
      const call = { ...sendTo(ACROSS_VALID, ARBITRUM.id, id), chainId: origin, to: spokePool };
      expect([id, refuse(call) !== undefined]).toEqual([id, isTest(origin) !== isTest(id)]);
    }
  });
});

describe('given a bridge between two networks of one kind with a refund on the other kind', () => {
  it('when it goes from Base to Arbitrum, then the reason names the refund as a test network', () => {
    expect(refuseStore(refundOn(BASE.id, 84532))).toBe(
      'This bridge from Base to Arbitrum refunds on Base Sepolia, a test network. Use networks of the same kind.'
    );
  });

  it('when it goes from Base Sepolia to Sepolia, then the reason names the refund as a real network', () => {
    // The build has no Across store on a test network. A live table can add one.
    const chains = structuredClone(BRIDGE_CHAINS) as Record<number, BridgeChain>;
    chains[84532].across!.prefundedStore = STORE.to as Address;
    const live = new BridgeContracts({ version: 4, chains });
    const store = { ...STORE, chainId: 84532, data: STORE.data?.replace(hex(BASE.usdc), hex(BASE_SEPOLIA_USDC)) };
    const order = signedOrder({ destinationChainId: SEPOLIA.id, token: SEPOLIA.usdc as Address, ...refundOn(BASE.id) });
    expect(mixedRefusal(live, [store], undefined, order)).toBe(
      'This bridge from Base Sepolia to Sepolia refunds on Base, a real network. Use networks of the same kind.'
    );
  });
});

describe('given a batch with one mixed bridge', () => {
  it.each([
    ['last', [RELAY_USDC_APPROVE, ACROSS_VALID, ACROSS_TO_SEPOLIA]],
    ['first', [ACROSS_TO_SEPOLIA, ACROSS_VALID, RELAY_USDC_APPROVE]],
    ['in the middle', [RELAY_USDC_APPROVE, ACROSS_TO_SEPOLIA, ACROSS_VALID]],
  ])('when it comes %s, then the batch is refused', (_, calls) => {
    expect(refuse(...calls)).toBe(mixes('Base', 'Sepolia'));
  });

  it('when a second bridge is mixed too, then the reason is the one of the first', () => {
    expect(refuse(LIFI_TO_BASE, ACROSS_TO_SEPOLIA)).toBe(mixes('Base Sepolia', 'Base'));
    const pooled = encodeFunctionData({
      abi: parseAbi(['function multicall(bytes[] data)']),
      args: [[ACROSS_TO_SEPOLIA.data as Hex]],
    });
    expect(refuse({ ...ACROSS_TO_SEPOLIA, data: pooled }, LIFI_TO_BASE)).toBe(mixes('Base', 'Sepolia'));
  });

  it('when it comes after hundreds of other calls, then the batch is refused', () => {
    expect(refuse(...Array(400).fill(ACROSS_VALID), ACROSS_TO_SEPOLIA)).toBe(mixes('Base', 'Sepolia'));
  });
});

describe('given a bridge that is not a proven mix', () => {
  it.each([
    ['its destination is not known', () => refuse(redirect(ACROSS_VALID, ARBITRUM, { id: 999_999, usdc: OTHER }))],
    ['its refund network is not known', () => refuseStore(refundOn(999_999))],
    [
      'the Relay order is another one',
      () => mixedRefusal(contracts, [RELAY_USDC_DEPOSIT], { optional: true, orderData: relayOrder(toSepolia) }),
    ],
    ['the order Across signed is another one', () => refuseStore({ orderId: OTHER, destinationChainId: SEPOLIA.id })],
    ['it is a LI.FI swap on one network', () => refuse(lifiCall(baseProxyPermit2Single))],
    ['it has no order', () => refuse(STORE, RELAY_USDC_DEPOSIT)],
    ['the call cannot be decoded', () => refuse({ ...ACROSS_TO_SEPOLIA, data: ACROSS_TO_SEPOLIA.data?.slice(0, -64) })],
  ])('when %s, then this rule does not refuse it', (_, read) => {
    expect(read()).toBeUndefined();
  });

  it('when the call creates a contract, then a contract the table lacks is not taken for it', () => {
    const chains = structuredClone(BRIDGE_CHAINS) as Record<number, BridgeChain>;
    delete chains[8453].across?.previousPeriphery;
    const live = new BridgeContracts({ version: 4, chains });
    const create = { ...ACROSS_TO_SEPOLIA, to: undefined } as unknown as BridgeCall;
    expect(mixedRefusal(live, [create])).toBeUndefined();
  });

  it('when the address of a call is not text, then it is not taken for a bridge', () => {
    expect(refuse({ ...ACROSS_TO_SEPOLIA, to: 1 } as unknown as BridgeCall)).toBeUndefined();
  });

  it('when its destination is not known, then the notice of an unknown chain stays', () => {
    const batch = readBridgeBatch(contracts, [redirect(ACROSS_VALID, ARBITRUM, { id: 999_999, usdc: OTHER })], SIGNER);
    expect(batch?.transfer).toMatchObject({ destination: { name: 'chain 999999' }, receive: { kind: 'minimum' } });
    expect(batch?.notices).toEqual([expect.stringMatching(/^This screen does not know chain 999999 /)]);
  });
});

describe('given a bridge between networks of the same kind', () => {
  it.each([
    ['an Across deposit', () => readBridgeBatch(contracts, [ACROSS_CALLS.usdcNofee], SIGNER), 'Arbitrum'],
    ['an order Across signed', () => readStore({}), 'Arbitrum'],
    ['a Relay order', () => readRelay(RELAY_USDC_ORDER), 'Arbitrum'],
    ['a LI.FI bridge over Across', () => readLifi(lifiCall(baseArbitrumAcrossMcp)), 'Arbitrum'],
    ['a LI.FI bridge over Polymer', () => readLifi(lifiCall(baseArbitrumPolymerMcp)), 'Arbitrum'],
    ['a LI.FI bridge between test networks', () => readLifi(lifiCall(baseSepoliaSepoliaAcross)), 'Sepolia'],
  ])('when it is %s, then its destination and minimum show with no notice', (_, read, destination) => {
    const batch = read();
    expect(batch?.transfer).toMatchObject({ destination: { name: destination }, receive: { kind: 'minimum' } });
    expect(batch?.transfer?.details).toContainEqual(
      expect.objectContaining({ label: 'Recipient', value: 'This account' })
    );
    expect(batch?.notices).toEqual([]);
  });

  it.each([
    ['an Across deposit', () => refuse(ACROSS_VALID)],
    ['an order Across signed', () => refuseStore(refundOn(BASE.id, ARBITRUM.id))],
    ['a Relay order', () => refuseRelay(RELAY_USDC_ORDER)],
    ['a LI.FI bridge', () => refuse(lifiCall(baseArbitrumAcrossMcp))],
    ['a LI.FI bridge between test networks', () => refuse(lifiCall(baseSepoliaSepoliaAcross))],
  ])('when it is %s, then it is not refused', (_, read) => {
    expect(read()).toBeUndefined();
  });

  it('when it is a Relay order between test networks, then its destination and minimum show with no notice', () => {
    const order = relayOrder((o) => {
      toSepolia(o);
      fromBaseSepolia(o);
    });
    const batch = readRelay(order, RELAY_BASE_SEPOLIA_DEPOSIT);
    expect(refuseRelay(order, RELAY_BASE_SEPOLIA_DEPOSIT)).toBeUndefined();
    expect(batch?.transfer).toMatchObject({ destination: { name: 'Sepolia' }, receive: { kind: 'minimum' } });
    expect(batch?.notices).toEqual([]);
  });
});
