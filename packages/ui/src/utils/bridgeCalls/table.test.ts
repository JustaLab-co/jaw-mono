import { describe, expect, it } from 'vitest';
import { BRIDGE_CHAINS } from './contracts';
import { BridgeContracts, isBridgeTarget, isRelayApprovalProxy, snapshotContracts } from './table';

const contracts = snapshotContracts();
const relayChains = Object.entries(BRIDGE_CHAINS).flatMap(([id, chain]) =>
  chain.relay ? [{ id: Number(id), relay: chain.relay }] : []
);

describe('given the table compiled into the build', () => {
  it('when it is snapshotted twice, then the same table comes back at version 3', () => {
    expect(snapshotContracts()).toBe(contracts);
    expect(contracts.version).toBe(3);
  });

  it('when a pinned chain id is asked for, then its entry comes back', () => {
    expect(contracts.chain(8453)).toBe(BRIDGE_CHAINS[8453]);
  });

  it('when an unknown chain id is asked for, then nothing comes back', () => {
    expect(contracts.chain(999)).toBeUndefined();
  });

  it.each(relayChains)('when Relay chain $id is asked for by its protocol name, then it resolves', ({ id, relay }) => {
    const found = contracts.relayByProtocolChain(relay.protocolChain);
    expect(found?.chainId).toBe(id);
    expect(found?.relay).toBe(relay);
  });

  it('when a name no chain uses is asked for, then nothing comes back', () => {
    expect(contracts.relayByProtocolChain('nowhere')).toBeUndefined();
    expect(contracts.relayByProtocolChain('')).toBeUndefined();
  });

  it('when two chains share a protocol name, then the first one in table order wins', () => {
    const { 1: first, 10: second } = BRIDGE_CHAINS;
    const shared = { ...first.relay!, protocolChain: 'twin' };
    const table = new BridgeContracts({
      version: 7,
      chains: { 1: { ...first, relay: shared }, 10: { ...second, relay: { ...shared } } },
    });
    expect(table.version).toBe(7);
    expect(table.relayByProtocolChain('twin')?.chainId).toBe(1);
  });
});

describe('given a call target, whether it is a pinned bridge contract an account calls', () => {
  const contracts = snapshotContracts();
  const targets = Object.entries(BRIDGE_CHAINS).flatMap(([id, chain]) =>
    [
      chain.across?.spokePool,
      chain.across?.periphery,
      chain.across?.previousPeriphery,
      chain.across?.prefundedStore,
      chain.relay?.depository,
      ...(chain.relay?.erc20Routers ?? []),
      ...(chain.relay?.approvalProxies ?? []).map(({ proxy }) => proxy),
      chain.lifi?.diamond,
      chain.lifi?.permit2Proxy,
    ].flatMap((address) => (address ? [[Number(id), address] as const] : []))
  );

  it.each(targets)('when it is %i %s, then it is one, in any letter case', (chainId, address) => {
    expect(isBridgeTarget(contracts, chainId, address)).toBe(true);
    expect(isBridgeTarget(contracts, chainId, address.toLowerCase())).toBe(true);
  });

  it('when it is a Relay approval proxy, then it is one in any letter case, and no other bridge target is', () => {
    const proxies = relayChains.flatMap(({ id, relay }) =>
      (relay.approvalProxies ?? []).map(({ proxy }) => [id, proxy] as const)
    );
    expect(proxies.length).toBeGreaterThan(0);
    for (const [chainId, proxy] of proxies) {
      expect(isRelayApprovalProxy(contracts, chainId, proxy)).toBe(true);
      expect(isRelayApprovalProxy(contracts, chainId, proxy.toLowerCase())).toBe(true);
    }
    const base = BRIDGE_CHAINS[8453];
    for (const other of [base.relay?.depository, base.across?.spokePool, base.lifi?.diamond, 'not an address'])
      expect(isRelayApprovalProxy(contracts, 8453, other as string)).toBe(false);
    expect(isRelayApprovalProxy(contracts, 999_999, proxies[0][1])).toBe(false);
  });

  it('when it is a pinned token, the multicall handler or the event emitter, then it is not', () => {
    const base = BRIDGE_CHAINS[8453];
    const others = [
      ...Object.keys(base.tokens),
      base.across?.multicallHandler,
      base.across?.eventEmitter,
      '0x1111111111111111111111111111111111111111',
    ].filter((a): a is string => !!a);
    for (const address of others) expect(isBridgeTarget(contracts, 8453, address)).toBe(false);
  });

  it('when it is pinned on another chain only, or the chain is not in the table, then it is not', () => {
    const diamond = BRIDGE_CHAINS[84532].lifi?.diamond as string;
    expect(isBridgeTarget(contracts, 11155111, diamond)).toBe(false);
    expect(isBridgeTarget(contracts, 999_999, diamond)).toBe(false);
  });

  it('when the chain has no Relay or LI.FI, then an address outside Across is not one', () => {
    expect(isBridgeTarget(contracts, 421614, '0x1111111111111111111111111111111111111111')).toBe(false);
    expect(isBridgeTarget(contracts, 421614, BRIDGE_CHAINS[421614].across?.spokePool as string)).toBe(true);
  });

  it('when its letter case breaks the checksum, then it is still one', () => {
    const diamond = (BRIDGE_CHAINS[8453].lifi?.diamond as string).replace(/[a-f]/, (c) => c.toUpperCase());
    expect(isBridgeTarget(contracts, 8453, diamond)).toBe(true);
  });

  it('when it is not an address, then it is not', () => {
    expect(isBridgeTarget(contracts, 8453, 'not an address')).toBe(false);
    expect(isBridgeTarget(contracts, 8453, '')).toBe(false);
  });
});
