import { describe, expect, it } from 'vitest';
import { getAddress, hashStruct, pad, zeroAddress, type Address, type Hex } from 'viem';
import type { AcrossAttestedOrder } from './acrossAttestation';
import { readBridgeBatch } from './batch';
import { ACROSS_CALLS, RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT, RELAY_USDC_ORDER, SIGNER } from './fixtures';
import { baseArbitrumAcrossMcp, baseArbitrumPolymerMcp, baseSepoliaSepoliaAcross } from './lifi.fixtures';
import { ORDER_TYPES } from './relayOrder';
import { snapshotContracts } from './table';
import type { BridgeCall } from './view';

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
const readRelay = (order: Order, deposit: BridgeCall = RELAY_USDC_DEPOSIT) => {
  const id = hashStruct({ types: ORDER_TYPES, primaryType: 'Order', data: order as never });
  const call = { ...deposit, data: (deposit.data ?? '').slice(0, -64) + id.slice(2) };
  return readBridgeBatch(contracts, [call], SIGNER, { optional: true, orderData: order });
};

const STORE_ORDER_ID = '0x433656bc0785064a0c9d6a59188b070b9f8f2824dec28bdb51214f06ce53fcb4';
const STORE: BridgeCall = {
  chainId: 8453,
  to: '0xC3C54DEB984E847949CB0400e0baDA8103e1F069',
  value: '0',
  data: `0x1e04ce08${hex(STORE_ORDER_ID)}${pad(BASE.usdc as Hex).slice(2)}${(5_000_000).toString(16).padStart(64, '0')}`,
};
const readStore = (order: Partial<AcrossAttestedOrder>) =>
  readBridgeBatch(contracts, [STORE], SIGNER, undefined, {
    orderId: STORE_ORDER_ID,
    destinationChainId: ARBITRUM.id,
    token: ARBITRUM.usdc as Address,
    recipient: SIGNER,
    minAmount: 4_990_000n,
    refund: null,
    expiresAt: 2_000_000_000,
    ...order,
  });

const lifiCall = ({ chainId, to, data, value }: typeof baseArbitrumAcrossMcp): BridgeCall => ({
  chainId,
  to,
  data,
  value,
});
const LIFI_ACCOUNT = getAddress(baseArbitrumAcrossMcp.receiver);
const readLifi = (call: BridgeCall) => readBridgeBatch(contracts, [call], LIFI_ACCOUNT);

const JAW_FEE = '0xc529EDD6D47C60923902514c7C0B3993Ae42c2EC';
const ACROSS_ACCOUNT = getAddress('0x6ca44a56b06869530c953dfa7868973be1456769');
/** An Across deposit with a 0.024964 USDC fee, with that fee paid to `payee`. */
const feePaidTo = (payee: string, deposit: BridgeCall): BridgeCall => ({
  ...deposit,
  data: deposit.data?.toLowerCase().replaceAll(hex(JAW_FEE), hex(payee)),
});
const readFee = (payee: string, deposit: BridgeCall = ACROSS_CALLS.prod) =>
  readBridgeBatch(contracts, [feePaidTo(payee, deposit)], ACROSS_ACCOUNT);
const FEE_FROM_BASE_SEPOLIA: BridgeCall = {
  ...ACROSS_CALLS.prod,
  chainId: 84532,
  to: '0x82B564983aE7274c86695917BBf8C99ECb6F0F8F',
  data: ACROSS_CALLS.prod.data?.toLowerCase().replaceAll(hex(BASE.usdc), hex(BASE_SEPOLIA_USDC)),
};
const APPROVE_ON_BASE_SEPOLIA: BridgeCall = {
  ...RELAY_USDC_APPROVE,
  chainId: 84532,
  to: BASE_SEPOLIA_USDC,
  data: RELAY_USDC_APPROVE.data?.replace(hex(RELAY_USDC_DEPOSIT.to), hex(FEE_FROM_BASE_SEPOLIA.to)),
};

const notice = (from: string, to: string) =>
  `This screen does not recognize a route between ${from} and ${to}, so its terms are not shown.`;
const sendOnly = (provider: string, origin: string) => ({
  provider,
  send: expect.anything(),
  origin: { name: origin, nativeSymbol: 'ETH' },
  details: [],
});

describe('given a bridge from Base to Sepolia', () => {
  it.each([
    [
      'an Across deposit',
      'across',
      () => readBridgeBatch(contracts, [redirect(ACROSS_CALLS.usdcNofee, ARBITRUM, SEPOLIA)], SIGNER),
    ],
    [
      'an order Across signed',
      'across',
      () => readStore({ destinationChainId: SEPOLIA.id, token: SEPOLIA.usdc as Address }),
    ],
    ['a Relay order', 'relay', () => readRelay(relayOrder(toSepolia))],
    ['a LI.FI bridge', 'lifi', () => readLifi(redirect(lifiCall(baseArbitrumAcrossMcp), ARBITRUM, SEPOLIA))],
  ])('when it is %s, then only what is sent shows, with the route notice', (_, provider, read) => {
    const batch = read();
    expect(batch?.transfer).toEqual(sendOnly(provider, 'Base'));
    expect(batch?.notices).toEqual([notice('Base', 'Sepolia')]);
    expect(batch?.alerts).toEqual([]);
  });

  it('when it pays another account, then that account is still named', () => {
    const batch = readRelay(
      relayOrder((order) => {
        toSepolia(order);
        order.output.payments[0].recipient = OTHER;
      })
    );
    expect(batch?.notices).toEqual([`The recipient is not this account: ${OTHER}.`, notice('Base', 'Sepolia')]);
  });

  it('when its refund is on a test network too, then the notice names the destination', () => {
    const batch = readStore({
      destinationChainId: SEPOLIA.id,
      token: SEPOLIA.usdc as Address,
      refund: { recipient: SIGNER, tokens: [{ chainId: 84532, address: zeroAddress }] },
    });
    expect(batch?.notices).toEqual([notice('Base', 'Sepolia')]);
  });
});

describe('given a bridge from Base to a test network the table lacks', () => {
  it('when it is an Across deposit, then its destination and minimum show, with the notice of an unknown chain', () => {
    const batch = readBridgeBatch(contracts, [redirect(ACROSS_CALLS.usdcNofee, ARBITRUM, FUJI)], SIGNER);
    expect(batch?.transfer).toMatchObject({ destination: { name: 'chain 43113' }, receive: { kind: 'minimum' } });
    expect(batch?.transfer?.details).toContainEqual(expect.objectContaining({ label: 'Recipient', value: SIGNER }));
    expect(batch?.notices).toEqual([expect.stringMatching(/^This screen does not know chain 43113 /)]);
  });
});

describe('given a bridge from Base to Arbitrum with a refund on Base Sepolia', () => {
  const refundNotice =
    'This screen does not recognize a refund on Base Sepolia for a route between Base and Arbitrum, so its terms are not shown.';

  it('when it is an order Across signed, then only what is sent shows, with the refund network named', () => {
    const batch = readStore({ refund: { recipient: SIGNER, tokens: [{ chainId: 84532, address: zeroAddress }] } });
    expect(batch?.transfer).toEqual(sendOnly('across', 'Base'));
    expect(batch?.notices).toEqual([refundNotice]);
  });

  it.each([
    [[84532, 11155111], 'Base Sepolia and Sepolia'],
    [[84532, 11155111, 11155420], 'Base Sepolia, Sepolia, and OP Sepolia'],
  ])('when it refunds on %j, then every one of those networks is named', (chainIds, names) => {
    const tokens = chainIds.map((chainId) => ({ chainId, address: zeroAddress }));
    const batch = readStore({ refund: { recipient: SIGNER, tokens } });
    expect(batch?.notices).toEqual([refundNotice.replace('Base Sepolia', names)]);
  });
});

describe('given an Across deposit from Base Sepolia to Arbitrum with a fee', () => {
  const feeNotice = (payer: string) => `${payer} pays a fee of 0.024964 USDC on Arbitrum to ${OTHER}.`;

  it('when an address other than JAW gets the fee, then the fee is still named', () => {
    const batch = readFee(OTHER, FEE_FROM_BASE_SEPOLIA);
    expect(batch?.transfer).toEqual(sendOnly('across', 'Base Sepolia'));
    expect(batch?.notices).toEqual([feeNotice('This deposit'), notice('Base Sepolia', 'Arbitrum')]);
    expect(batch?.alerts).toEqual([]);
  });

  it('when the fee is in a token the table lacks, then it is named by its address', () => {
    const token = getAddress('0x3333333333333333333333333333333333333333');
    const batch = readFee(OTHER, redirect(FEE_FROM_BASE_SEPOLIA, ARBITRUM, { ...ARBITRUM, usdc: token }));
    expect(batch?.notices).toEqual([
      `This deposit pays a fee of 24,964 base units of ${token} on Arbitrum to ${OTHER}.`,
      notice('Base Sepolia', 'Arbitrum'),
    ]);
  });

  it('when the batch holds two such deposits, then each fee is named by its step', () => {
    const deposit = feePaidTo(OTHER, FEE_FROM_BASE_SEPOLIA);
    const batch = readBridgeBatch(contracts, [deposit, deposit], ACROSS_ACCOUNT);
    expect(batch?.notices).toEqual([feeNotice('Step 1'), notice('Base Sepolia', 'Arbitrum'), feeNotice('Step 2')]);
  });

  it('when an approve comes before two such deposits, then each fee is named by its place in the batch', () => {
    const deposit = feePaidTo(OTHER, FEE_FROM_BASE_SEPOLIA);
    const batch = readBridgeBatch(contracts, [APPROVE_ON_BASE_SEPOLIA, deposit, deposit], ACROSS_ACCOUNT);
    expect(batch?.notices).toEqual([feeNotice('Step 2'), notice('Base Sepolia', 'Arbitrum'), feeNotice('Step 3')]);
  });

  it('when JAW gets the fee, then only the route notice shows', () => {
    expect(readFee(JAW_FEE, FEE_FROM_BASE_SEPOLIA)?.notices).toEqual([notice('Base Sepolia', 'Arbitrum')]);
  });
});

describe('given a bridge from Base Sepolia to Base', () => {
  it('when it is a LI.FI bridge, then only what is sent shows, with the route notice', () => {
    const batch = readLifi(redirect(lifiCall(baseSepoliaSepoliaAcross), SEPOLIA, BASE));
    expect(batch?.transfer).toEqual(sendOnly('lifi', 'Base Sepolia'));
    expect(batch?.notices).toEqual([notice('Base Sepolia', 'Base')]);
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

  it('when it pays a fee to an address other than JAW, then the fee shows in the details with no notice', () => {
    const batch = readFee(OTHER);
    expect(batch?.transfer?.details).toContainEqual({ label: 'Fee', value: `0.024964 USDC to ${OTHER}`, copy: OTHER });
    expect(batch?.notices).toEqual([]);
  });

  it('when it is a Relay order between test networks, then its destination and minimum show with no notice', () => {
    const order = relayOrder((o) => {
      toSepolia(o);
      o.solverChainId = 'base-sepolia';
      o.solver = '0x3e34b27a9bf37D8424e1a58aC7fc4D06914B76B9';
      o.inputs[0].payment.chainId = 'base-sepolia';
      o.inputs[0].payment.currency = BASE_SEPOLIA_USDC;
      o.inputs[0].refunds[0].chainId = 'base-sepolia';
      o.inputs[0].refunds[0].extraData = BASE_SEPOLIA_ROUTER;
    });
    const batch = readRelay(order, {
      ...RELAY_USDC_DEPOSIT,
      chainId: 84532,
      to: '0x5Feab8dB4534F9F7E2669Bb260c57a01aD1c12e3',
      data: RELAY_USDC_DEPOSIT.data?.toLowerCase().replace(hex(BASE.usdc), hex(BASE_SEPOLIA_USDC)),
    });
    expect(batch?.transfer).toMatchObject({ destination: { name: 'Sepolia' }, receive: { kind: 'minimum' } });
    expect(batch?.notices).toEqual([]);
  });
});
