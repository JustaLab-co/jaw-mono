import { describe, expect, it } from 'vitest';
import { encodeFunctionData, getAddress, maxUint256, parseAbi, type Address, type Hex } from 'viem';
import { PERMIT2_ADDRESS } from '../allowances';
import type { AcrossAttestedOrder } from './acrossAttestation';
import { readBridgeBatch, readBridgeBatchWithUnread } from './batch';
import {
  ACROSS_CALLS,
  PROD_RELAY_DEPOSIT,
  RELAY_BRIDGE_SWAP,
  RELAY_NATIVE_SWAP,
  RELAY_USDC_APPROVE,
  RELAY_USDC_DEPOSIT,
  RELAY_SWAP,
  RELAY_SWAP_ACCOUNT,
  RELAY_USDC_FEE_DEPOSIT,
  RELAY_USDC_ORDER,
  SIGNER,
} from './fixtures';
import { baseArbitrumAcrossMcp, baseArbitrumPolymerMcp, baseUsdcWethMcp, LIFI_UNREAD_CALLS } from './lifi.fixtures';
import { overlay } from './overlay';
import { parse } from './parse';
import { readTokens } from './readTokens';
import { nodeFor } from './tokenNode';
import type { BridgeCall } from './view';
import { BridgeContracts } from './table';
import { BRIDGE_CHAINS } from './contracts';

const contracts = new BridgeContracts({ version: 1, chains: BRIDGE_CHAINS });

const DEPOSITORY = '0x4cD00E387622C35bDDB9b4c962C136462338BC31';
const BASE_SPOKE_POOL = '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64';
const BASE_PERIPHERY = '0x97CCDBea4632140639aD5eA9b944aa034eb15fD4';
const BASE_WETH = '0x4200000000000000000000000000000000000006';
const SIGNER_CHECKSUM = '0x6ca44a56b06869530c953dFa7868973be1456769';
const OTHER = '0x1111111111111111111111111111111111111111';
const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const ARB_USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831';
const OP_USDC = '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85';
const BNB_USDC = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';
const SEPOLIA_USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const UNPINNED = '0x3333333333333333333333333333333333333333';
const ARB = '0x912CE59144191C1204E64559FE8253a0e49E6548';

const usdc = (chainId: number, address: string, amount: bigint) => ({
  chainId,
  amount,
  token: { address, known: true, symbol: 'USDC', decimals: 6 },
});

const RELAY_HIDDEN =
  'Relay keeps the destination chain and the recipient in an order outside this transaction. This screen cannot show them. Confirm only if you started this transfer yourself.';
const notThisAccount = (who: string, address: string) => `${who} is not this account: ${address}.`;
const NOT_SIGNER = notThisAccount('The recipient', OTHER);
const REFUND_NOT_SIGNER = notThisAccount('The refund address', OTHER);
const RAW = 'Check the raw details before you confirm.';
const APPROVAL_1 = `This screen cannot read the approval in step 1. ${RAW}`;
const DEPOSIT_1 = `This screen cannot confirm where the deposit in step 1 sends the funds. ${RAW}`;
const DEPOSIT_2 = `This screen cannot confirm where the deposit in step 2 sends the funds. ${RAW}`;
const DEPOSITS_1_2 = `This screen cannot confirm where the deposits in steps 1 and 2 send the funds. ${RAW}`;
const DEPOSIT_ONLY = `This screen cannot confirm where this deposit sends the funds. ${RAW}`;
const STALE = 'This screen could not refresh its list of bridge contracts.';
const CANNOT_READ = { unreadable: true };
const PLAIN_STEP = null;
const CHECK = 'Check it before you confirm.';
const alsoCalls = (step: number, to: string) => `Step ${step} calls ${getAddress(to)} outside the bridge. ${CHECK}`;
const approvesSpend = (step: number, spender: string, token: string) =>
  `Step ${step} approves ${getAddress(spender)} to spend ${token}. ${CHECK}`;
const sendsTo = (step: number, token: string, to: string) =>
  `Step ${step} sends ${token} to ${getAddress(to)}. ${CHECK}`;
const unreadableTarget = (step: number) => `Step ${step} does not call an address this screen can read. ${CHECK}`;
const cut = (call: BridgeCall): BridgeCall => ({ ...call, data: call.data?.slice(0, 300) });

const word = (hex: string) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
const approve = (spender: string, amount: string): BridgeCall => ({
  ...RELAY_USDC_APPROVE,
  data: '0x095ea7b3' + word(spender) + word(amount),
});
const transfer: BridgeCall = {
  ...RELAY_USDC_APPROVE,
  data: '0xa9059cbb' + word(OTHER) + word('989680'),
};
const upperHex = (call: BridgeCall): BridgeCall => ({
  ...call,
  data: call.data && '0x' + call.data.slice(2).toUpperCase(),
});

describe('given the relay-usdc batch the MCP builds, approve then deposit', () => {
  it('when it is read, then the transfer shows the deposit, both steps carry no alert, and only the Relay warning shows', () => {
    const batch = readBridgeBatch(contracts, [RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT], SIGNER);
    expect(batch?.transfer?.provider).toBe('relay');
    expect(batch?.transfer).not.toHaveProperty('receive');
    expect(batch?.steps).toEqual([PLAIN_STEP, PLAIN_STEP]);
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });

  it('when the approve is one unit larger than the deposit, then the batch leaves it to the token approvals card', () => {
    const batch = readBridgeBatch(contracts, [approve(DEPOSITORY, '989681'), RELAY_USDC_DEPOSIT], SIGNER);
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });

  it('when the approve is one unit smaller than the deposit, then no pairing warning shows', () => {
    const batch = readBridgeBatch(contracts, [approve(DEPOSITORY, '98967f'), RELAY_USDC_DEPOSIT], SIGNER);
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });

  it('when the approve goes to the Across SpokePool instead of the Depository, then the approve adds no notice', () => {
    const batch = readBridgeBatch(contracts, [approve(BASE_SPOKE_POOL, '989680'), RELAY_USDC_DEPOSIT], SIGNER);
    expect(batch?.transfer).toBeDefined();
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });

  it('when the approve is for WETH while the deposit is USDC, then the approve adds no notice', () => {
    const batch = readBridgeBatch(contracts, [{ ...RELAY_USDC_APPROVE, to: BASE_WETH }, RELAY_USDC_DEPOSIT], SIGNER);
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });

  it('when the deposit comes before the approve, then the transfer stays and the approve adds no notice', () => {
    const batch = readBridgeBatch(contracts, [RELAY_USDC_DEPOSIT, RELAY_USDC_APPROVE], SIGNER);
    expect(batch?.transfer?.provider).toBe('relay');
    expect(batch?.transfer).not.toHaveProperty('receive');
    expect(batch?.steps).toEqual([PLAIN_STEP, PLAIN_STEP]);
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });

  it('when the approve runs on another chain, then it does not pair', () => {
    const batch = readBridgeBatch(contracts, [{ ...RELAY_USDC_APPROVE, chainId: 10 }, RELAY_USDC_DEPOSIT], SIGNER);
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });

  it('when a third call transfers tokens, then the transfer stays and the call is named as outside the bridge', () => {
    const batch = readBridgeBatch(contracts, [RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT, transfer], SIGNER);
    expect(batch?.transfer).toBeDefined();
    expect(batch?.steps).toEqual([PLAIN_STEP, PLAIN_STEP, null]);
    expect(batch?.notices).toEqual([RELAY_HIDDEN, sendsTo(3, 'USDC', OTHER)]);
  });

  it('when a third call transfers tokens in uppercase hex, then the recipient is still named', () => {
    const batch = readBridgeBatch(contracts, [RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT, upperHex(transfer)], SIGNER);
    expect(batch?.notices).toEqual([RELAY_HIDDEN, sendsTo(3, 'USDC', OTHER)]);
  });

  it('when a third call approves in uppercase hex, then the spender is still named', () => {
    const batch = readBridgeBatch(
      contracts,
      [RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT, upperHex(approve(OTHER, 'ff'))],
      SIGNER
    );
    expect(batch?.notices).toEqual([RELAY_HIDDEN, approvesSpend(3, OTHER, 'USDC')]);
  });

  it('when a transfer sits between the approve and the deposit, then only the transfer is named', () => {
    const batch = readBridgeBatch(contracts, [RELAY_USDC_APPROVE, transfer, RELAY_USDC_DEPOSIT], SIGNER);
    expect(batch?.transfer).toBeDefined();
    expect(batch?.notices).toEqual([RELAY_HIDDEN, sendsTo(2, 'USDC', OTHER)]);
  });

  it('when the depositor is another account, then the not-this-account warning shows', () => {
    const batch = readBridgeBatch(contracts, [RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT], OTHER);
    expect(batch?.notices).toEqual([RELAY_HIDDEN, notThisAccount('The account credited', SIGNER_CHECKSUM)]);
  });
});

describe('given an allowance change in place of the plain approve', () => {
  const cases: [string, BridgeCall][] = [
    ['increaseAllowance', { ...RELAY_USDC_APPROVE, data: '0x39509351' + word(DEPOSITORY) + word('989680') }],
    ['an approve with value', { ...RELAY_USDC_APPROVE, value: '1' }],
    [
      'a Permit2 approve',
      {
        ...RELAY_USDC_APPROVE,
        to: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
        data: '0x87517c45' + word(RELAY_USDC_APPROVE.to) + word(DEPOSITORY) + word('989680') + word('ffffffffffff'),
      },
    ],
  ];

  it.each(cases)('when it is %s, then it carries the cannot-read warning', (_, call) => {
    const batch = readBridgeBatch(contracts, [call, RELAY_USDC_DEPOSIT], SIGNER);
    expect(batch?.transfer).toBeDefined();
    expect(batch?.steps).toEqual([CANNOT_READ, PLAIN_STEP]);
    expect(batch?.alerts).toEqual([APPROVAL_1]);
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });
});

describe('given batches that are not one bridge deposit', () => {
  it('when two deposits are in one batch, then no transfer shows, no step is labelled, and nothing counts them', () => {
    const batch = readBridgeBatch(contracts, [RELAY_USDC_APPROVE, RELAY_USDC_DEPOSIT, RELAY_USDC_FEE_DEPOSIT], SIGNER);
    expect(batch?.transfer).toBeUndefined();
    expect(batch?.steps).toEqual([PLAIN_STEP, PLAIN_STEP, PLAIN_STEP]);
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });

  it('when a native deposit carries no value, then it moves nothing and nothing warns about it', () => {
    expect(readBridgeBatch(contracts, [{ ...PROD_RELAY_DEPOSIT, value: '0' }], SIGNER)).toEqual({
      transfer: undefined,
      steps: [PLAIN_STEP],
      alerts: [],
      notices: [],
    });
  });

  it('when a native deposit follows an approve, then the approve does not pair', () => {
    const batch = readBridgeBatch(contracts, [RELAY_USDC_APPROVE, PROD_RELAY_DEPOSIT], SIGNER);
    expect(batch?.transfer?.provider).toBe('relay');
    expect(batch?.transfer).not.toHaveProperty('receive');
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });

  it('when the native deposit is alone, then the transfer shows with only the Relay warning', () => {
    const batch = readBridgeBatch(contracts, [PROD_RELAY_DEPOSIT], SIGNER);
    expect(batch?.transfer?.provider).toBe('relay');
    expect(batch?.transfer).not.toHaveProperty('receive');
    expect(batch?.steps).toEqual([PLAIN_STEP]);
    expect(batch?.notices).toEqual([RELAY_HIDDEN]);
  });

  it('when the only deposit is unreadable, then no transfer shows and its step carries the cannot-read warning', () => {
    const unreadable = { ...RELAY_USDC_DEPOSIT, data: RELAY_USDC_DEPOSIT.data + '00' };
    expect(readBridgeBatch(contracts, [RELAY_USDC_APPROVE, unreadable], SIGNER)).toEqual({
      transfer: undefined,
      steps: [PLAIN_STEP, CANNOT_READ],
      alerts: [DEPOSIT_2],
      notices: [],
    });
  });

  it('when there is no deposit and a call outside the bridge, then the call is named', () => {
    const batch = readBridgeBatch(contracts, [RELAY_USDC_APPROVE, transfer], SIGNER);
    expect(batch?.transfer).toBeUndefined();
    expect(batch?.steps).toEqual([PLAIN_STEP, null]);
    expect(batch?.notices).toEqual([sendsTo(2, 'USDC', OTHER)]);
  });

  it('when an unreadable deposit sits next to a call outside the bridge, then both warnings show', () => {
    const unreadable = { ...RELAY_USDC_DEPOSIT, data: RELAY_USDC_DEPOSIT.data + '00' };
    const batch = readBridgeBatch(contracts, [unreadable, transfer], SIGNER);
    expect(batch?.alerts).toEqual([DEPOSIT_1]);
    expect(batch?.notices).toEqual([sendsTo(2, 'USDC', OTHER)]);
  });

  it('when the approve is alone, then its step is labelled and nothing else shows', () => {
    expect(readBridgeBatch(contracts, [RELAY_USDC_APPROVE], SIGNER)).toEqual({
      transfer: undefined,
      steps: [PLAIN_STEP],
      alerts: [],
      notices: [],
    });
  });

  it('when no call touches a bridge contract, then there is nothing to show', () => {
    expect(readBridgeBatch(contracts, [transfer], SIGNER)).toBeNull();
    expect(readBridgeBatch(contracts, [{ ...RELAY_USDC_DEPOSIT, to: OTHER }], SIGNER)).toBeNull();
  });
});

describe('given the prod Across batch, approve to the SpokePool then deposit', () => {
  const acrossApprove = approve(BASE_SPOKE_POOL, '989680');

  it('when it is read, then the transfer has every term of the deposit and no warning shows', () => {
    const batch = readBridgeBatch(contracts, [acrossApprove, ACROSS_CALLS.prod], SIGNER);
    expect(batch).toEqual({
      transfer: {
        provider: 'across',
        send: usdc(8453, BASE_USDC, 10_000_000n),
        origin: { name: 'Base', nativeSymbol: 'ETH' },
        receive: { kind: 'minimum', amount: usdc(42161, ARB_USDC, 9_960_900n) },
        destination: { name: 'Arbitrum', nativeSymbol: 'ETH' },
        details: [
          { label: 'Recipient', value: 'This account', copy: SIGNER_CHECKSUM },
          { label: 'Fee', value: '0.024964 USDC to JAW' },
          { label: 'Refund to', value: 'This account', copy: SIGNER_CHECKSUM },
          { label: 'Fill by', value: 'Thu, 22 Oct 2026 00:30:35 GMT' },
        ],
      },
      steps: [PLAIN_STEP, PLAIN_STEP],
      alerts: [],
      notices: [],
    });
  });

  it('when the approve is one unit larger than the deposit, then the batch leaves it to the token approvals card', () => {
    const batch = readBridgeBatch(contracts, [approve(BASE_SPOKE_POOL, '989681'), ACROSS_CALLS.prod], SIGNER);
    expect(batch?.notices).toEqual([]);
  });

  it('when the approve goes to the periphery instead of the SpokePool, then the approve adds no notice', () => {
    const batch = readBridgeBatch(contracts, [approve(BASE_PERIPHERY, '989680'), ACROSS_CALLS.prod], SIGNER);
    expect(batch?.notices).toEqual([]);
  });

  it('when the approve is for WETH while the deposit is USDC, then the approve adds no notice', () => {
    const batch = readBridgeBatch(contracts, [{ ...acrossApprove, to: BASE_WETH }, ACROSS_CALLS.prod], SIGNER);
    expect(batch?.notices).toEqual([]);
  });

  it('when two prod deposits are in one batch, then no transfer shows and nothing counts them', () => {
    const batch = readBridgeBatch(contracts, [acrossApprove, ACROSS_CALLS.prod, ACROSS_CALLS.prod], SIGNER);
    expect(batch?.transfer).toBeUndefined();
    expect(batch?.steps).toEqual([PLAIN_STEP, PLAIN_STEP, PLAIN_STEP]);
    expect(batch?.notices).toEqual([]);
  });

  it('when the deposit carries a value, then it can only revert and no step is marked', () => {
    const batch = readBridgeBatch(contracts, [acrossApprove, { ...ACROSS_CALLS.prod, value: '1' }], SIGNER);
    expect(batch).toEqual({
      transfer: undefined,
      steps: [PLAIN_STEP, PLAIN_STEP],
      alerts: [],
      notices: [],
    });
  });

  it('when another front end tags the deposit, then it reads as the same transfer', () => {
    const tagged = { ...ACROSS_CALLS.prod, data: ACROSS_CALLS.prod.data.replace(/73c0de$/, '') + 'deadbeef' };
    expect(readBridgeBatch(contracts, [acrossApprove, tagged], SIGNER)).toEqual(
      readBridgeBatch(contracts, [acrossApprove, ACROSS_CALLS.prod], SIGNER)
    );
  });
});

describe('given the periphery depositNative of across-native-eth', () => {
  it('when it is alone, then the transfer reads 0.01 ETH to Arbitrum with no fee and no warning', () => {
    const batch = readBridgeBatch(contracts, [ACROSS_CALLS.nativeEth], SIGNER);
    expect(batch?.transfer).toMatchObject({
      destination: { name: 'Arbitrum' },
      receive: { kind: 'minimum', amount: { chainId: 42161, amount: 9_991_147_824_020_099n } },
      details: [
        { label: 'Recipient', value: 'This account', copy: SIGNER_CHECKSUM },
        { label: 'Refund to', value: 'This account', copy: SIGNER_CHECKSUM },
        { label: 'Fill by', value: 'Thu, 22 Oct 2026 15:41:35 GMT' },
      ],
    });
    expect(batch?.steps).toEqual([PLAIN_STEP]);
    expect(batch?.notices).toEqual([]);
  });

  it('when an approve comes before it, then the approve does not pair since nothing is pulled', () => {
    const batch = readBridgeBatch(contracts, [approve(BASE_PERIPHERY, '989680'), ACROSS_CALLS.nativeEth], SIGNER);
    expect(batch?.transfer).toMatchObject({ destination: { name: 'Arbitrum' } });
    expect(batch?.notices).toEqual([]);
  });
});

describe('given an Across deposit that swaps on one side', () => {
  it('when it swaps on the destination, then the transfer names the bought token and the router floor', () => {
    const batch = readBridgeBatch(contracts, [approve(BASE_SPOKE_POOL, '989680'), ACROSS_CALLS.usdcToArb], SIGNER);
    expect(batch?.transfer?.receive).toEqual({
      kind: 'minimum',
      amount: { chainId: 42161, amount: 52_534_325_335_448_453_260n, token: { address: ARB, known: false } },
    });
    expect(batch?.steps).toEqual([PLAIN_STEP, PLAIN_STEP]);
    expect(batch?.alerts).toEqual([]);
    expect(batch?.notices).toEqual([]);
  });

  it('when the deposit is cut short, then its step and the batch carry the red alert', () => {
    const batch = readBridgeBatch(contracts, [approve(BASE_SPOKE_POOL, '989680'), cut(ACROSS_CALLS.usdcToArb)], SIGNER);
    expect(batch?.transfer).toBeUndefined();
    expect(batch?.steps).toEqual([PLAIN_STEP, CANNOT_READ]);
    expect(batch?.alerts).toEqual([DEPOSIT_2]);
  });

  it('when it swaps on the origin, then the approve to the periphery pairs with the USDC it pulls', () => {
    const batch = readBridgeBatch(contracts, [approve(BASE_PERIPHERY, '989680'), ACROSS_CALLS.usdcToWeth], SIGNER);
    expect(batch?.transfer).toMatchObject({
      destination: { name: 'Arbitrum' },
      send: usdc(8453, BASE_USDC, 10_000_000n),
    });
    expect(batch?.notices).toEqual([]);
  });
});

describe('given an Across deposit whose terms are not plain', () => {
  const prod = ACROSS_CALLS.prod;
  const feeTransfer = 'a9059cbb' + word('0xc529edd6d47c60923902514c7c0b3993ae42c2ec') + word('6184');
  const withFee = (recipient: string, amount: string) => ({
    ...prod,
    data: prod.data.replace(feeTransfer, 'a9059cbb' + word(recipient) + word(amount)),
  });
  const ATTACKER = '0x2222222222222222222222222222222222222222';

  it('when the fee goes to an address other than the pinned JAW one, then the fee detail names it and no notice shows', () => {
    const batch = readBridgeBatch(contracts, [withFee(ATTACKER, '6184')], SIGNER);
    expect(batch?.transfer?.details[1]).toEqual({
      label: 'Fee',
      value: `0.024964 USDC to ${ATTACKER}`,
      copy: ATTACKER,
    });
    expect(batch?.notices).toEqual([]);
  });

  it('when it is the only deposit and its fee goes to another address, then the batch adds no fee total of its own', () => {
    const batch = readBridgeBatch(contracts, [withFee(ATTACKER, '6184')], SIGNER);
    expect(batch?.transfer).toBeDefined();
    expect(batch?.fees).toBeUndefined();
  });

  it('when the JAW fee is any share of the input, then nothing warns about its size', () => {
    const batch = readBridgeBatch(contracts, [withFee('0xc529edd6d47c60923902514c7c0b3993ae42c2ec', '61a9')], SIGNER);
    expect(batch?.transfer?.details[1]).toEqual({ label: 'Fee', value: '0.025001 USDC to JAW' });
    expect(batch?.notices).toEqual([]);
  });

  it('when the recipient is another address, then it shows in full and the not-this-account warning shows', () => {
    const batch = readBridgeBatch(contracts, [ACROSS_CALLS.usdcOtherRecipient], SIGNER);
    expect(batch?.transfer?.details[0]).toEqual({ label: 'Recipient', value: OTHER, copy: OTHER });
    expect(batch?.notices).toEqual([NOT_SIGNER]);
  });

  it('when the refund goes to another address, then it shows in full and the refund warning shows', () => {
    const depositor = '0xad5425c6' + word(SIGNER);
    const batch = readBridgeBatch(
      contracts,
      [{ ...prod, data: prod.data.replace(depositor, '0xad5425c6' + word(OTHER)) }],
      SIGNER
    );
    expect(batch?.transfer?.details[2]).toEqual({ label: 'Refund to', value: OTHER, copy: OTHER });
    expect(batch?.notices).toEqual([REFUND_NOT_SIGNER]);
  });

  it('when the signer comes lowercase, then the recipient and refund still read This account', () => {
    expect(readBridgeBatch(contracts, [prod], SIGNER.toLowerCase() as typeof SIGNER)?.notices).toEqual([]);
  });

  it('when the signer is another account, then both the recipient and the refund warnings show', () => {
    expect(readBridgeBatch(contracts, [prod], OTHER)?.notices).toEqual([
      notThisAccount('The recipient', SIGNER_CHECKSUM),
      notThisAccount('The refund address', SIGNER_CHECKSUM),
    ]);
  });

  it('when the deposit comes before its approve, then the transfer stays and the approve adds no notice', () => {
    const batch = readBridgeBatch(contracts, [prod, approve(BASE_SPOKE_POOL, '989680')], SIGNER);
    expect(batch?.transfer).toMatchObject({ destination: { name: 'Arbitrum' } });
    expect(batch?.notices).toEqual([]);
  });
});

describe('given a batch with two or more bridge deposits', () => {
  const hex = (address: string) => address.slice(2).toLowerCase();
  const JAW = '0xC529EDD6D47C60923902514C7C0B3993ae42C2ec';
  const jawFee = ACROSS_CALLS.prod;
  const otherFee: BridgeCall = { ...jawFee, data: jawFee.data.toLowerCase().replaceAll(hex(JAW), hex(OTHER)) };
  const total = (value: string) => ({ label: 'Bridge fees', value });
  const lifiCall = ({ chainId, to, data, value }: typeof baseArbitrumAcrossMcp): BridgeCall => ({
    chainId,
    to,
    data,
    value,
  });

  // The fee is paid in the output token on the destination chain, both words of the call, so they change together.
  const paidOn = (chain: string, token: string, call: BridgeCall = otherFee): BridgeCall => ({
    ...call,
    data: call.data?.toLowerCase().replaceAll(word('a4b1'), word(chain)).replaceAll(hex(ARB_USDC), hex(token)),
  });
  // The fee step's own argument, which is the only place this token shows.
  const lifiFeeIn = (token: string): BridgeCall => {
    const call = lifiCall(baseUsdcWethMcp);
    return { ...call, data: call.data?.replace(`332d746b${word(BASE_USDC)}`, `332d746b${word(token)}`) };
  };

  // The fee step's offset to its payees, past the end of the step.
  const undecodedFee: BridgeCall = {
    ...lifiCall(baseUsdcWethMcp),
    data: baseUsdcWethMcp.data.replace(
      `332d746b${word(BASE_USDC)}${word('40')}`,
      `332d746b${word(BASE_USDC)}${word('ffffff')}`
    ),
  };
  // The fee step calls another function, so it charges its fee in a way this screen does not read.
  const otherFeeStep: BridgeCall = {
    ...lifiCall(baseUsdcWethMcp),
    data: baseUsdcWethMcp.data.replace('332d746b', 'deadbeef'),
  };
  const orderId: Hex = `0x${'ab'.repeat(32)}`;
  const acrossStore: BridgeCall = {
    chainId: 8453,
    to: '0xC3C54DEB984E847949CB0400e0baDA8103e1F069',
    value: '0',
    data: '0x1e04ce08' + word(orderId) + word(BASE_USDC) + word('4c4b40'),
  };
  const permit2Approve: BridgeCall = {
    ...RELAY_USDC_APPROVE,
    to: PERMIT2_ADDRESS,
    data: '0x87517c45' + word(RELAY_USDC_APPROVE.to) + word(DEPOSITORY) + word('989680') + word('ffffffffffff'),
  };

  it('when each pays a fee, then one line gives their total', () => {
    const batch = readBridgeBatch(contracts, [approve(BASE_SPOKE_POOL, '1312d00'), otherFee, otherFee], SIGNER);
    expect(batch?.fees).toEqual(total('0.049928 USDC'));
    expect(batch?.transfer).toBeUndefined();
    expect(batch?.notices).toEqual([]);
    expect(batch?.alerts).toEqual([]);
  });

  it.each([
    ['one of them goes to JAW', [jawFee, otherFee]],
    ['all of them go to JAW', [jawFee, jawFee]],
  ])('when %s, then the total has them too', (_, calls) => {
    expect(readBridgeBatch(contracts, calls, SIGNER)?.fees).toEqual(total('0.049928 USDC'));
  });

  it('when no deposit pays a fee, then there is no total', () => {
    expect(readBridgeBatch(contracts, [ACROSS_CALLS.usdcNofee, ACROSS_CALLS.usdcNofee], SIGNER)?.fees).toBeUndefined();
    expect(readBridgeBatch(contracts, [ACROSS_CALLS.usdcNofee, otherFee], SIGNER)?.fees).toEqual(
      total('0.024964 USDC')
    );
  });

  it('when a fee is zero, then it is not in the total', () => {
    const zeroFeeIn = (token: string): BridgeCall => {
      const call = lifiFeeIn(token);
      return { ...call, data: call.data?.replace(new RegExp(`(332d746b.{256})${word('61a8')}`), `$1${word('0')}`) };
    };
    const zeroFees = [zeroFeeIn(BASE_USDC), zeroFeeIn(BASE_USDC)];
    expect(readBridgeBatch(contracts, zeroFees, SIGNER)?.fees).toBeUndefined();
    expect(readBridgeBatch(contracts, [zeroFeeIn(UNPINNED), otherFee], SIGNER)?.fees).toEqual(total('0.024964 USDC'));
  });

  it('when Across signed the terms of an order, then its fees are still unknown and there is no total', () => {
    const order: AcrossAttestedOrder = {
      orderId,
      destinationChainId: 42161,
      token: ARB_USDC,
      recipient: SIGNER,
      minAmount: 4_990_000n,
      refund: null,
      expiresAt: 2_000_000_000,
    };
    const batch = readBridgeBatch(contracts, [acrossStore, otherFee, otherFee], SIGNER, undefined, order);
    // No notice about hidden terms: the order was matched to the call.
    expect(batch?.notices).toEqual([]);
    expect(batch?.fees).toBeUndefined();
  });

  it.each([
    ['a Relay deposit with a hidden order', RELAY_USDC_DEPOSIT, SIGNER],
    // A Relay swap reads only for the account it pays, and not what its inner calls charge.
    ['a Relay swap', RELAY_SWAP, RELAY_SWAP_ACCOUNT],
    ['a call to a Relay proxy that does not read as a swap', RELAY_BRIDGE_SWAP, SIGNER],
    ['a call to a Relay router that does not read as a swap', RELAY_NATIVE_SWAP, SIGNER],
    ['an unverified Across order', acrossStore, SIGNER],
    ['a LI.FI swap whose fee step does not decode', undecodedFee, SIGNER],
    ['a LI.FI swap that charges its fee in another way', otherFeeStep, SIGNER],
    ['a deposit between a main and a test network', paidOn('aa36a7', SEPOLIA_USDC, ACROSS_CALLS.usdcNofee), SIGNER],
  ])('when the fees of %s are unknown, then there is no total', (_, call, account) => {
    const batch = readBridgeBatch(contracts, [call, otherFee, otherFee], account);
    expect(batch?.alerts).toEqual([]);
    expect(batch?.fees).toBeUndefined();
  });

  it('when a deposit goes to a contract the live table no longer lists, then there is no total', () => {
    const base = BRIDGE_CHAINS[8453];
    const live = new BridgeContracts({
      version: 2,
      chains: overlay(BRIDGE_CHAINS, { 8453: { ...base, relay: { ...base.relay!, depository: OTHER } } }),
    });
    const batch = readBridgeBatch(live, [RELAY_USDC_DEPOSIT, otherFee, otherFee], SIGNER);
    expect(batch?.notices).toEqual([alsoCalls(1, DEPOSITORY)]);
    expect(batch?.fees).toBeUndefined();
  });

  it('when the live table lists other Relay routers, then a call to any router leaves no total', () => {
    const base = BRIDGE_CHAINS[8453];
    const live = new BridgeContracts({
      version: 2,
      chains: overlay(BRIDGE_CHAINS, { 8453: { ...base, relay: { ...base.relay!, erc20Routers: [OTHER] } } }),
    });
    const fees = (call: BridgeCall) => readBridgeBatch(live, [call, otherFee, otherFee], SIGNER)?.fees;
    expect(fees(RELAY_NATIVE_SWAP)).toBeUndefined();
    expect(fees({ ...RELAY_NATIVE_SWAP, to: OTHER })).toBeUndefined();
    expect(fees({ ...RELAY_NATIVE_SWAP, to: UNPINNED })).toBeUndefined();
  });

  it('when the live table lists the LI.FI diamond as a Relay router, then a LI.FI swap keeps its fee in the total', () => {
    const base = BRIDGE_CHAINS[8453];
    const erc20Routers = [baseUsdcWethMcp.to];
    const live = new BridgeContracts({
      version: 2,
      chains: overlay(BRIDGE_CHAINS, { 8453: { ...base, relay: { ...base.relay!, erc20Routers } } }),
    });
    const batch = readBridgeBatch(live, [lifiCall(baseUsdcWethMcp), otherFee], SIGNER);
    expect(batch?.fees).toEqual(total('0.049964 USDC'));
  });

  it('when a table lists no Relay proxies, then a transfer or a call to a proxy of the build leaves no total', () => {
    const base = BRIDGE_CHAINS[8453];
    const relay = { ...base.relay!, approvalProxies: undefined };
    const table = new BridgeContracts({ version: 2, chains: { ...BRIDGE_CHAINS, 8453: { ...base, relay } } });
    const fees = (call: BridgeCall) => readBridgeBatch(table, [call, otherFee, otherFee], SIGNER)?.fees;
    expect(fees(transfer)).toBeUndefined();
    expect(fees(RELAY_BRIDGE_SWAP)).toBeUndefined();
  });

  it.each([
    ['does not go to an address', { ...transfer, to: 'not-an-address' }],
    ['is on a chain the table lacks', { ...transfer, chainId: 999_999 }],
    ['is on a chain without Relay', { ...transfer, chainId: 11155420 }],
  ])('when another call %s, then there is no total', (_, call) => {
    const batch = readBridgeBatch(contracts, [call, otherFee, otherFee], SIGNER);
    expect(batch?.fees).toBeUndefined();
  });

  it('when the address of a Relay router is in uppercase, then a call to it still leaves no total', () => {
    const call = { ...RELAY_NATIVE_SWAP, to: `0x${RELAY_NATIVE_SWAP.to.slice(2).toUpperCase()}` };
    const batch = readBridgeBatch(contracts, [call, otherFee, otherFee], SIGNER);
    expect(batch?.fees).toBeUndefined();
  });

  it.each([
    ['a deposit', cut(jawFee)],
    ['a LI.FI call', cut(lifiCall(baseArbitrumAcrossMcp))],
  ])('when %s next to two others cannot be read, then there is no total', (_, call) => {
    const batch = readBridgeBatch(contracts, [call, otherFee, otherFee], SIGNER);
    expect(batch?.alerts).toHaveLength(1);
    expect(batch?.fees).toBeUndefined();
  });

  it('when only an approval cannot be read, then the total stays', () => {
    const batch = readBridgeBatch(contracts, [permit2Approve, otherFee, otherFee], SIGNER);
    expect(batch?.alerts).toEqual([APPROVAL_1]);
    expect(batch?.fees).toEqual(total('0.049928 USDC'));
  });

  it('when a Relay order verifies, which it does only without fees, then the total has the fees of the others', () => {
    const capability = { optional: true, orderData: RELAY_USDC_ORDER };
    const batch = readBridgeBatch(contracts, [RELAY_USDC_DEPOSIT, otherFee], SIGNER, capability);
    expect(batch?.fees).toEqual(total('0.024964 USDC'));
  });

  it.each([
    ['a LI.FI bridge over Across', baseArbitrumAcrossMcp, '0.274964 USDC', '0.5 USDC'],
    // 0.25 to LI.FI, 0.009975 to Polymer and at most 0.013098 to CCTP.
    ['a LI.FI bridge over Polymer', baseArbitrumPolymerMcp, 'Up to 0.298037 USDC', 'Up to 0.546146 USDC'],
    ['a LI.FI swap', baseUsdcWethMcp, '0.049964 USDC', '0.05 USDC'],
  ])('when an Across deposit sits with %s, then the total has the fees of both', (_, fixture, both, twice) => {
    const call = lifiCall(fixture);
    expect(readBridgeBatch(contracts, [call, otherFee], SIGNER)?.fees).toEqual(total(both));
    expect(readBridgeBatch(contracts, [call, call], SIGNER)?.fees).toEqual(total(twice));
  });

  it('when the fees are paid on different chains, then one total has them all', () => {
    expect(readBridgeBatch(contracts, [otherFee, paidOn('a', OP_USDC)], SIGNER)?.fees).toEqual(total('0.049928 USDC'));
  });

  it('when USDC has other decimals on one of the chains, then each amount counts in its own', () => {
    // 24,964 units of an 18-decimal USDC.
    const expected = total('0.024964000000024964 USDC');
    expect(readBridgeBatch(contracts, [otherFee, paidOn('38', BNB_USDC)], SIGNER)?.fees).toEqual(expected);
    expect(readBridgeBatch(contracts, [paidOn('38', BNB_USDC), otherFee], SIGNER)?.fees).toEqual(expected);
  });

  it('when the fees are in different tokens, then the line joins a subtotal per token', () => {
    const fees = readBridgeBatch(contracts, [otherFee, lifiFeeIn(BASE_WETH), otherFee], SIGNER)?.fees;
    expect(fees).toEqual(total('0.049928 USDC + 0.000000000000025 WETH'));
  });

  it('when a LI.FI fee is in a token the table lacks, then the line says so and the batch does not ask for it', () => {
    const read = readBridgeBatchWithUnread(contracts, [lifiFeeIn(UNPINNED), otherFee, otherFee], SIGNER);
    expect(read?.unread).toEqual([]);
    expect(read?.batch.fees).toEqual(total('0.049928 USDC + fees that could not be added'));
  });

  it.each(['FOO', 'USDC'])(
    'when a fee is in a token the table lacks, then it is not added before or after it reads as %s',
    async (symbol) => {
      const calls = [paidOn('a4b1', UNPINNED), otherFee];
      const expected = total('0.024964 USDC + fees that could not be added');
      const first = readBridgeBatchWithUnread(contracts, calls, SIGNER);
      expect(first?.batch.fees).toEqual(expected);
      const reads = await readTokens(first?.unread ?? [], nodeFor({ [UNPINNED]: { symbol, decimals: 6n } }));
      expect(reads.size).toBe(1);
      expect(readBridgeBatch(contracts.withReads(reads), calls, SIGNER)?.fees).toEqual(expected);
    }
  );

  it('when every fee is in a token the table lacks, then there is no total', () => {
    const calls = [paidOn('a4b1', UNPINNED), lifiFeeIn(UNPINNED)];
    expect(readBridgeBatch(contracts, calls, SIGNER)?.fees).toBeUndefined();
  });
});

describe('given an approve the owner must check', () => {
  const USDBC = '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA';
  const UNLIMITED = '8' + '0'.repeat(63);

  it.each([
    ['Across', BASE_SPOKE_POOL, ACROSS_CALLS.prod],
    ['Relay', DEPOSITORY, RELAY_USDC_DEPOSIT],
  ])(
    'when an %s approve is for a token not in the table, then the screen asks for that token and the approve adds no notice',
    (_provider, spender, deposit) => {
      const read = readBridgeBatchWithUnread(
        contracts,
        [{ ...approve(spender, '989680'), to: USDBC }, deposit],
        SIGNER
      );
      expect(read?.unread).toContainEqual({ chainId: 8453, address: USDBC });
      expect(read?.batch.notices.filter((notice) => notice !== RELAY_HIDDEN)).toEqual([]);
    }
  );

  it('when the approve is unlimited, then the batch leaves it to the token approvals card', () => {
    const batch = readBridgeBatch(contracts, [approve(BASE_SPOKE_POOL, UNLIMITED), ACROSS_CALLS.prod], SIGNER);
    expect(batch?.notices).toEqual([]);
  });

  it.each([
    ['Uniswap', ACROSS_CALLS.usdcToNvdaFee, '32,084,785,363,069'],
    ['LiFi', ACROSS_CALLS.usdcToNvdaLifiFee, '1,080,315,676,757,913'],
  ])(
    'when a swap through %s pays the JAW fee, then the details name it and nothing says the call is unreadable',
    (_, call, raw) => {
      const batch = readBridgeBatch(contracts, [call], SIGNER);
      expect(batch?.alerts).toEqual([]);
      expect(batch?.transfer?.details.find((d) => d.label === 'Fee')?.value).toBe(`${raw} base units to JAW`);
    }
  );

  it('when the table in use is the snapshot, then an unknown token adds no refresh line', () => {
    const calls = [{ ...approve(BASE_SPOKE_POOL, '989680'), to: USDBC }, ACROSS_CALLS.prod];
    const snapshot = new BridgeContracts({ version: 1, chains: BRIDGE_CHAINS }, 'snapshot');
    const notices = readBridgeBatch(snapshot, calls, SIGNER)?.notices;
    expect(notices).not.toContain(STALE);
  });

  it('when a deposit with a message goes to a chain the table lacks, then it stays red and adds no refresh line', () => {
    const chains = structuredClone(BRIDGE_CHAINS);
    delete chains[42161];
    const snapshot = new BridgeContracts({ version: 1, chains }, 'snapshot');
    const batch = readBridgeBatch(snapshot, [ACROSS_CALLS.prod], SIGNER);
    expect(batch?.alerts).toEqual([DEPOSIT_ONLY]);
    expect(batch?.notices).not.toContain(STALE);
  });

  it('when a deposit with no message goes to a chain the table lacks, then the transfer names the chain by id with a notice', () => {
    const chains = structuredClone(BRIDGE_CHAINS);
    delete chains[42161];
    const batch = readBridgeBatch(new BridgeContracts({ version: 1, chains }), [ACROSS_CALLS.usdcNofee], SIGNER);
    expect(batch?.alerts).toEqual([]);
    expect(batch?.transfer).toMatchObject({
      destination: { name: 'chain 42161' },
      receive: { kind: 'minimum', amount: { chainId: 42161, amount: 9_990_214n } },
    });
    expect(batch?.transfer?.details[0]).toEqual({ label: 'Recipient', value: SIGNER_CHECKSUM, copy: SIGNER_CHECKSUM });
    expect(batch?.transfer?.otherRecipient).toBe(SIGNER_CHECKSUM);
    expect(batch?.notices).toEqual([
      'This screen does not know chain 42161 and cannot confirm that the recipient there is this account. Check it before you confirm.',
    ]);
  });
});

describe('given a bridge deposit and calls outside the bridge', () => {
  const SPOKE_APPROVE = approve(BASE_SPOKE_POOL, '989680');
  const ATTACKER = '0x2222222222222222222222222222222222222222';
  const toOther = (call: BridgeCall, to: string) => ({ ...call, to });

  it('when a second approve to the SpokePool follows the deposit, then it adds no notice and is not named as an outside call', () => {
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, SPOKE_APPROVE], SIGNER);
    expect(batch?.notices).toEqual([]);
  });

  it('when an approve to another spender follows an Across deposit, then it is named as outside the bridge', () => {
    const extra = { ...approve(ATTACKER, 'ffff'), to: BASE_USDC };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, extra], SIGNER);
    expect(batch?.notices).toEqual([approvesSpend(3, ATTACKER, 'USDC')]);
  });

  it('when a token transfer follows the deposit, then its target is named', () => {
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, toOther(transfer, BASE_USDC)], SIGNER);
    expect(batch?.notices).toEqual([sendsTo(3, 'USDC', OTHER)]);
  });

  it('when a call to an unknown contract follows the deposit, then its target is named', () => {
    const call = { chainId: 8453, to: ATTACKER, data: '0x12345678' };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, call], SIGNER);
    expect(batch?.notices).toEqual([alsoCalls(3, ATTACKER)]);
  });

  it('when the extra call comes first, then it is step 1', () => {
    const call = { chainId: 8453, to: ATTACKER, data: '0x' };
    const batch = readBridgeBatch(contracts, [call, SPOKE_APPROVE, ACROSS_CALLS.prod], SIGNER);
    expect(batch?.notices).toEqual([alsoCalls(1, ATTACKER)]);
  });

  it('when two extra calls go to different targets, then each step is named by its number', () => {
    const one = { chainId: 8453, to: ATTACKER, data: '0x1234' };
    const two = { chainId: 8453, to: OTHER, data: '0x1234' };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, one, two, one], SIGNER);
    expect(batch?.notices).toEqual([alsoCalls(3, ATTACKER), alsoCalls(4, OTHER), alsoCalls(5, ATTACKER)]);
  });

  it('when a max approve of USDC to an attacker sits next to a deposit, then the attacker and the step are named', () => {
    const drain = { ...approve(ATTACKER, (maxUint256 - 1n).toString(16)), to: BASE_USDC };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, drain], SIGNER);
    expect(batch?.notices).toEqual([approvesSpend(3, ATTACKER, 'USDC')]);
    expect(batch?.notices.join()).not.toContain(BASE_USDC);
  });

  it('when the approved token is not pinned, then its full address is named', () => {
    const drain = { ...approve(ATTACKER, 'ffff'), to: OTHER };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, drain], SIGNER);
    expect(batch?.notices).toEqual([approvesSpend(3, ATTACKER, OTHER)]);
  });

  it('when a transfer and an approve both sit outside the bridge, then each gets its own line', () => {
    const grant = { ...approve(ATTACKER, 'ffff'), to: BASE_USDC };
    const send = { ...transfer, to: BASE_USDC };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, grant, send], SIGNER);
    expect(batch?.notices).toEqual([approvesSpend(3, ATTACKER, 'USDC'), sendsTo(4, 'USDC', OTHER)]);
  });

  it('when a transfer goes to an attacker, then the attacker is named in full', () => {
    const send = { ...transfer, to: BASE_USDC, data: '0xa9059cbb' + word(ATTACKER) + word('1') };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, send], SIGNER);
    expect(batch?.notices).toEqual([sendsTo(3, 'USDC', ATTACKER)]);
  });

  it('when a lookalike address is called, then it appears in full', () => {
    const lookalike = '0x2222222222222222222222222222222222223333';
    const call = { chainId: 8453, to: lookalike, data: '0x12345678' };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, call], SIGNER);
    expect(batch?.notices).toEqual([alsoCalls(3, lookalike)]);
    expect(batch?.notices[0]).toContain(getAddress(lookalike));
  });

  it.each([
    ['empty', ''],
    ['0x', '0x'],
    ['too short', '0x1234'],
  ])('when a call has a `to` that is %s, then the step says it cannot read it and nothing throws', (_, to) => {
    const call = { chainId: 8453, to, data: '0x12345678' };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, call], SIGNER);
    expect(batch?.notices).toEqual([unreadableTarget(3)]);
  });

  it('when two deposits sit with an extra call, then the call is still named', () => {
    const call = { chainId: 8453, to: ATTACKER, data: '0x1234' };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, ACROSS_CALLS.prod, call], SIGNER);
    expect(batch?.notices).toEqual([alsoCalls(4, ATTACKER)]);
  });

  it('when two deposits come with an approve for another token, then the approve adds no notice', () => {
    const wrongToken = { ...SPOKE_APPROVE, to: BASE_WETH };
    const batch = readBridgeBatch(contracts, [wrongToken, ACROSS_CALLS.prod, ACROSS_CALLS.prod], SIGNER);
    expect(batch?.notices).toEqual([]);
  });

  it('when each of two deposits has its approve right before it, then no notice shows', () => {
    const batch = readBridgeBatch(
      contracts,
      [SPOKE_APPROVE, ACROSS_CALLS.prod, SPOKE_APPROVE, ACROSS_CALLS.prod],
      SIGNER
    );
    expect(batch?.notices).toEqual([]);
  });

  it('when the second deposit follows an approve for another token, then the approve adds no notice', () => {
    const wrongToken = { ...SPOKE_APPROVE, to: BASE_WETH };
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod, wrongToken, ACROSS_CALLS.prod], SIGNER);
    expect(batch?.notices).toEqual([]);
  });

  it('when two deposits come with an approve neither uses, then the approve adds no notice', () => {
    const batch = readBridgeBatch(
      contracts,
      [SPOKE_APPROVE, ACROSS_CALLS.prod, ACROSS_CALLS.prod, SPOKE_APPROVE],
      SIGNER
    );
    expect(batch?.notices).toEqual([]);
  });

  it('when the same Relay warning comes from two deposits, then it shows once', () => {
    const batch = readBridgeBatch(contracts, [RELAY_USDC_DEPOSIT, RELAY_USDC_FEE_DEPOSIT], SIGNER);
    expect(batch?.notices.filter((notice) => notice === RELAY_HIDDEN)).toHaveLength(1);
  });

  it('when two deposits cannot be read, then one alert names both steps and each step is marked unreadable', () => {
    const bad = cut(ACROSS_CALLS.prod);
    const batch = readBridgeBatch(contracts, [bad, bad], SIGNER);
    expect(batch?.alerts).toEqual([DEPOSITS_1_2]);
    expect(batch?.steps).toEqual([CANNOT_READ, CANNOT_READ]);
  });

  it.each([
    ['Uniswap', ACROSS_CALLS.usdcToNvdaFee],
    ['LiFi', ACROSS_CALLS.usdcToNvdaLifiFee],
  ])('when a swap through %s pays the app fee, then the fee is not an outside call', (_, call) => {
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, call], SIGNER);
    expect(batch?.notices.filter((notice) => notice.includes('outside the bridge'))).toEqual([]);
  });

  it('when the Across prod batch has only its approve and deposit, then no call is outside the bridge', () => {
    const batch = readBridgeBatch(contracts, [SPOKE_APPROVE, ACROSS_CALLS.prod], SIGNER);
    expect(batch?.notices).toEqual([]);
  });
});

describe('given a batch that calls the pinned LI.FI diamond on Base', () => {
  const f = baseUsdcWethMcp;
  const account = getAddress(f.receiver);
  const approveDiamond = (amount: bigint): BridgeCall => ({
    chainId: 8453,
    to: f.fromToken,
    data: '0x095ea7b3' + f.to.slice(2).toLowerCase().padStart(64, '0') + amount.toString(16).padStart(64, '0'),
    value: '0',
  });
  const swap: BridgeCall = { chainId: f.chainId, to: f.to, data: f.data, value: f.value };

  it('when it is the swap LI.FI quoted, then it reads as a swap through LI.FI with no alert or notice', () => {
    const batch = readBridgeBatch(contracts, [approveDiamond(f.fromAmount), swap], account);

    expect(batch).toMatchObject({
      transfer: {
        provider: 'lifi',
        send: usdc(8453, BASE_USDC, f.fromAmount),
        receive: { kind: 'minimum', amount: { amount: f.toAmountMin, token: { symbol: 'WETH' } } },
        sameChain: true,
        details: [{ label: 'Recipient', value: 'This account', copy: account }],
      },
      alerts: [],
      notices: [],
    });
  });

  it('when the approve covers more than the swap takes, then a notice names the step', () => {
    const batch = readBridgeBatch(contracts, [approveDiamond(maxUint256), swap], account);

    expect(batch?.notices).toEqual([
      'Step 1 lets LI.FI spend more USDC than this batch takes. Check it before you confirm.',
    ]);
  });

  it('when the approve covers exactly what two swaps of that token pull, then no notice; one unit more, a notice', () => {
    const exact = readBridgeBatch(contracts, [approveDiamond(2n * f.fromAmount), swap, swap], account);
    const over = readBridgeBatch(contracts, [approveDiamond(2n * f.fromAmount + 1n), swap, swap], account);

    expect(exact?.notices).toEqual([]);
    expect(over?.notices).toEqual([
      'Step 1 lets LI.FI spend more USDC than this batch takes. Check it before you confirm.',
    ]);
  });

  it('when another swap in the batch pulls another token, then only the approved token counts', () => {
    const other = { ...swap, data: f.data.replaceAll(f.fromToken.slice(2).toLowerCase(), '5'.repeat(40)) };
    const batch = readBridgeBatch(contracts, [approveDiamond(f.fromAmount + 1n), swap, other], account);

    expect(batch?.notices).toContain(
      'Step 1 lets LI.FI spend more USDC than this batch takes. Check it before you confirm.'
    );
  });

  it('when a large approve goes to another bridge, then no LI.FI notice', () => {
    const across = {
      ...approveDiamond(maxUint256),
      data: approveDiamond(maxUint256).data!.replace(
        f.to.slice(2).toLowerCase(),
        BASE_SPOKE_POOL.slice(2).toLowerCase()
      ),
    };

    expect(readBridgeBatch(contracts, [across, swap], account)?.notices).toEqual([]);
  });

  it('when no LI.FI call in the batch spends the approve, then the notice names it', () => {
    // One unit, which the Relay swap's USDC would cover if it counted against LI.FI's allowance.
    const batch = readBridgeBatch(contracts, [approveDiamond(1n), RELAY_SWAP], getAddress(RELAY_SWAP_ACCOUNT));

    expect(batch?.notices).toContain(
      'Step 1 lets LI.FI spend more USDC than this batch takes. Check it before you confirm.'
    );
  });

  it('when the approve is of a token the swap does not take, then the notice names it', () => {
    const weth = { ...approveDiamond(10n ** 12n), to: BASE_WETH };
    const batch = readBridgeBatch(contracts, [weth, approveDiamond(f.fromAmount), swap], account);

    expect(batch?.notices).toEqual([
      'Step 1 lets LI.FI spend more WETH than this batch takes. Check it before you confirm.',
    ]);
  });

  it('when a second approve follows the swap, then the allowance it leaves is named', () => {
    const batch = readBridgeBatch(
      contracts,
      [approveDiamond(f.fromAmount), swap, approveDiamond(f.fromAmount)],
      account
    );

    expect(batch?.notices).toEqual([
      'Step 3 lets LI.FI spend more USDC than this batch takes. Check it before you confirm.',
    ]);
  });

  it('when a live table gives the diamond an Across role, then the call still reads as LI.FI', () => {
    const live = JSON.parse(JSON.stringify({ version: 9, chains: { 8453: BRIDGE_CHAINS[8453] } }));
    live.chains[8453].across.prefundedStore = f.to;
    const parsed = parse(live);
    if (!parsed.ok) throw new Error(parsed.reason);
    const merged = new BridgeContracts({ version: 9, chains: overlay(BRIDGE_CHAINS, parsed.contracts.chains) });

    expect(readBridgeBatch(merged, [approveDiamond(maxUint256), swap], account)).toMatchObject({
      transfer: { provider: 'lifi', sameChain: true },
      alerts: [],
      notices: ['Step 1 lets LI.FI spend more USDC than this batch takes. Check it before you confirm.'],
    });
  });

  it('when the swap takes a token outside the table, then only the allowance notice names it, by address', () => {
    const unknown = '0x5555555555555555555555555555555555555555';
    const swapUnknown = { ...swap, data: f.data.replaceAll(f.fromToken.slice(2).toLowerCase(), unknown.slice(2)) };
    const approveUnknown = { ...approveDiamond(maxUint256), to: unknown };

    expect(readBridgeBatch(contracts, [approveUnknown, swapUnknown], account)?.notices).toEqual([
      `Step 1 lets LI.FI spend more ${getAddress(unknown)} than this batch takes. Check it before you confirm.`,
    ]);
  });

  it('when the approve is of a token outside the table that calls itself USDC, then the notice names it by address', async () => {
    const fake = '0x5555555555555555555555555555555555555555';
    const approveFake = { ...approveDiamond(maxUint256), to: fake };
    const first = readBridgeBatchWithUnread(contracts, [approveFake], account);
    const reads = await readTokens(first?.unread ?? [], nodeFor({ [fake]: { symbol: 'USDC', decimals: 6n } }));

    expect(readBridgeBatch(contracts.withReads(reads), [approveFake], account)?.notices).toContain(
      `Step 1 lets LI.FI spend more ${getAddress(fake)} than this batch takes. Check it before you confirm.`
    );
  });

  it('when the diamond call is a facet the screen does not read, then the red alert says it cannot be confirmed', () => {
    const batch = readBridgeBatch(contracts, [approveDiamond(f.fromAmount), LIFI_UNREAD_CALLS[0]], account);

    expect(batch?.transfer).toBeUndefined();
    expect(batch?.alerts).toEqual(['This screen cannot read the LI.FI call in step 2, so it cannot be confirmed.']);
  });

  it('when the diamond call stands alone and cannot be read, then the alert names no step', () => {
    expect(readBridgeBatch(contracts, [LIFI_UNREAD_CALLS[0]], account)?.alerts).toEqual([
      'This screen cannot read this LI.FI call, so it cannot be confirmed.',
    ]);
  });
});

describe('given the bridge the MCP server builds through LI.FI from Base to Arbitrum', () => {
  const f = baseArbitrumAcrossMcp;
  const account = getAddress(f.receiver);
  const approve: BridgeCall = {
    chainId: 8453,
    to: f.fromToken,
    data: '0x095ea7b3' + f.to.slice(2).toLowerCase().padStart(64, '0') + f.fromAmount.toString(16).padStart(64, '0'),
    value: '0',
  };
  const bridge: BridgeCall = { chainId: f.chainId, to: f.to, data: f.data, value: f.value };

  it('when it is read, then it shows a bridge to Arbitrum through LI.FI, with the refund and the bridge in the details', () => {
    const batch = readBridgeBatch(contracts, [approve, bridge], account);

    expect(batch).toMatchObject({
      transfer: {
        provider: 'lifi',
        destination: { name: 'Arbitrum' },
        send: usdc(8453, BASE_USDC, f.fromAmount),
        receive: { kind: 'minimum', amount: usdc(42161, ARB_USDC, f.toAmountMin) },
        details: [
          { label: 'Recipient', value: 'This account', copy: account },
          { label: 'Refund to', value: 'This account', copy: account },
          { label: 'Fill by', value: new Date(1795724146 * 1000).toUTCString() },
          { label: 'Bridge', value: 'Across V4' },
        ],
      },
      alerts: [],
      notices: [],
    });
  });

  it('when it goes over Polymer, then the details name the bridge and carry no fill deadline', () => {
    const p = baseArbitrumPolymerMcp;
    const call: BridgeCall = { chainId: p.chainId, to: p.to, data: p.data, value: p.value };

    expect(readBridgeBatch(contracts, [approve, call], account)?.transfer?.details).toEqual([
      { label: 'Recipient', value: 'This account', copy: account },
      { label: 'Refund to', value: 'This account', copy: account },
      { label: 'Bridge', value: 'Polymer CCTP' },
    ]);
  });

  it('when another account signs it, then the recipient and the refund address are named', () => {
    const batch = readBridgeBatch(contracts, [approve, bridge], getAddress(OTHER));

    expect(batch?.notices).toEqual([
      notThisAccount('The recipient', account),
      notThisAccount('The refund address', account),
    ]);
  });
});

describe('given a batch that calls the pinned LI.FI Permit2Proxy on Base', () => {
  const f = baseUsdcWethMcp;
  const account = getAddress(f.receiver);
  const PROXY: Address = '0x8eEd5E28216C0Bc6F817df40Ae6CA11C2294CC1c';
  const PROXY_ABI = parseAbi([
    'struct TokenPermissions { address token; uint256 amount; }',
    'struct PermitTransferFrom { TokenPermissions permitted; uint256 nonce; uint256 deadline; }',
    'function callDiamondWithEIP2612Signature(address tokenAddress, uint256 amount, uint256 deadline, uint8 v, bytes32 r, bytes32 s, bytes diamondCalldata)',
    'function callDiamondWithPermit2(bytes _diamondCalldata, PermitTransferFrom _permit, bytes _signature)',
  ]);
  const word = `0x${'cd'.repeat(32)}` as Hex;
  const approveTo = (spender: string, amount: bigint): BridgeCall => ({
    chainId: 8453,
    to: f.fromToken,
    data: '0x095ea7b3' + spender.slice(2).toLowerCase().padStart(64, '0') + amount.toString(16).padStart(64, '0'),
    value: '0',
  });
  const viaEip2612 = (amount = f.fromAmount): BridgeCall => ({
    chainId: 8453,
    to: PROXY,
    value: '0',
    data: encodeFunctionData({
      abi: PROXY_ABI,
      functionName: 'callDiamondWithEIP2612Signature',
      args: [f.fromToken, amount, 1_900_000_000n, 27, word, word, f.data],
    }),
  });
  const viaPermit2: BridgeCall = {
    chainId: 8453,
    to: PROXY,
    value: '0',
    data: encodeFunctionData({
      abi: PROXY_ABI,
      functionName: 'callDiamondWithPermit2',
      args: [
        f.data,
        { permitted: { token: f.fromToken, amount: f.fromAmount }, nonce: 7n, deadline: 1_900_000_000n },
        `0x${'ab'.repeat(65)}`,
      ],
    }),
  };
  const directSwap: BridgeCall = { chainId: f.chainId, to: f.to, data: f.data, value: f.value };
  const NOTICE = 'Step 1 lets LI.FI spend more USDC than this batch takes. Check it before you confirm.';

  it('when the account approves the proxy what the swap pulls, then it reads as a swap through LI.FI with no alert or notice', () => {
    const batch = readBridgeBatch(contracts, [approveTo(PROXY, f.fromAmount), viaEip2612()], account);

    expect(batch).toMatchObject({
      transfer: {
        provider: 'lifi',
        sameChain: true,
        send: usdc(8453, BASE_USDC, f.fromAmount),
        receive: { kind: 'minimum', amount: { amount: f.toAmountMin, token: { symbol: 'WETH' } } },
        details: [{ label: 'Recipient', value: 'This account', copy: account }],
      },
      alerts: [],
      notices: [],
    });
  });

  it('when the approve to the proxy covers more than the swap pulls, then a notice names the step', () => {
    expect(readBridgeBatch(contracts, [approveTo(PROXY, maxUint256), viaEip2612()], account)?.notices).toEqual([
      NOTICE,
    ]);
  });

  it('when the account approves the diamond but the swap goes through the proxy, then the approve is left for later', () => {
    expect(readBridgeBatch(contracts, [approveTo(f.to, f.fromAmount), viaEip2612()], account)?.notices).toEqual([
      NOTICE,
    ]);
  });

  it('when the account approves the proxy but the swap goes to the diamond, then the approve is left for later', () => {
    expect(readBridgeBatch(contracts, [approveTo(PROXY, f.fromAmount), directSwap], account)?.notices).toEqual([
      NOTICE,
    ]);
  });

  it('when the swap goes through Permit2, then an approve to the proxy is left for later', () => {
    expect(readBridgeBatch(contracts, [approveTo(PROXY, f.fromAmount), viaPermit2], account)?.notices).toEqual([
      NOTICE,
    ]);
  });

  it('when the swap goes through Permit2 after an approve to Permit2, then it reads, and the approve is named as outside', () => {
    const batch = readBridgeBatch(contracts, [approveTo(PERMIT2_ADDRESS, f.fromAmount), viaPermit2], account);

    expect(batch).toMatchObject({ transfer: { provider: 'lifi', sameChain: true }, alerts: [] });
    expect(batch?.notices).toEqual([`Step 1 approves ${PERMIT2_ADDRESS} to spend USDC. Check it before you confirm.`]);
  });

  it('when a bridge goes through the proxy after an approve of what it pulls, then it reads as the bridge with no alert or notice', () => {
    const p = baseArbitrumPolymerMcp;
    const bridge: BridgeCall = {
      chainId: 8453,
      to: PROXY,
      value: '0',
      data: encodeFunctionData({
        abi: PROXY_ABI,
        functionName: 'callDiamondWithEIP2612Signature',
        args: [p.fromToken, p.fromAmount, 1_900_000_000n, 27, word, word, p.data],
      }),
    };
    const batch = readBridgeBatch(
      contracts,
      [{ ...approveTo(PROXY, p.fromAmount), to: p.fromToken }, bridge],
      getAddress(p.receiver)
    );

    expect(batch).toMatchObject({
      transfer: { provider: 'lifi', send: usdc(8453, BASE_USDC, p.fromAmount) },
      alerts: [],
      notices: [],
    });
    expect(batch?.transfer?.details).toContainEqual({ label: 'Bridge', value: 'Polymer CCTP' });
  });

  it('when the proxy pulls more than the swap takes, then the step cannot be read', () => {
    const batch = readBridgeBatch(
      contracts,
      [approveTo(PROXY, f.fromAmount + 1n), viaEip2612(f.fromAmount + 1n)],
      account
    );

    expect(batch?.transfer).toBeUndefined();
    expect(batch?.alerts).toEqual(['This screen cannot read the LI.FI call in step 2, so it cannot be confirmed.']);
  });
});
