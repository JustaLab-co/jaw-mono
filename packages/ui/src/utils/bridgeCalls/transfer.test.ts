import { describe, expect, it } from 'vitest';
import { readAcrossCall } from './across';
import { BRIDGE_CHAINS } from './contracts';
import { ACROSS_CALLS, RELAY_USDC_DEPOSIT, RELAY_USDC_ORDER, SIGNER } from './fixtures';
import { readRelayCall } from './relay';
import { readRelayOrder } from './relayOrder';
import { BridgeContracts } from './table';
import { transferOf } from './transfer';

const contracts = new BridgeContracts({ version: 1, chains: BRIDGE_CHAINS });

describe('given a deposit that pays no fee', () => {
  it('when it is an Across deposit, then its fees are known and empty', () => {
    const deposit = readAcrossCall(contracts, ACROSS_CALLS.usdcNofee);
    if (deposit?.kind !== 'deposit') throw new Error('the deposit does not read');
    expect(transferOf(contracts, deposit, SIGNER).fees).toEqual([]);
  });

  it('when it is a Relay deposit, then its fees are empty with a verified order and unknown without one', () => {
    const deposit = readRelayCall(contracts, RELAY_USDC_DEPOSIT);
    if (deposit?.kind !== 'deposit') throw new Error('the deposit does not read');
    const order = readRelayOrder(contracts, { optional: true, orderData: RELAY_USDC_ORDER }, deposit);
    expect(transferOf(contracts, deposit, SIGNER, order).fees).toEqual([]);
    expect(transferOf(contracts, deposit, SIGNER).fees).toBeUndefined();
  });
});
