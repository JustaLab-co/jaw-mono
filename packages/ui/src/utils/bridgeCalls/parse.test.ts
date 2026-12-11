import { describe, expect, it } from 'vitest';
import type { Address } from 'viem';
import { BRIDGE_CHAINS, type BridgeChain } from './contracts';
import { parse, tableProblem } from './parse';

type Body = { version: number; chains: Record<string, BridgeChain> };

const body = (change?: (body: Body) => void): unknown => {
  const copy = JSON.parse(JSON.stringify({ version: 2, chains: BRIDGE_CHAINS })) as Body;
  change?.(copy);
  return copy;
};
const reason = (raw: unknown) => {
  const result = parse(raw);
  return result.ok ? 'ok' : result.reason;
};

const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PROXY = '0x5567954cD026CEbFE486062cb75848e0f1c12E58';
const paired = (proxy: Address) => ({ proxy, router: '0x0729E2a4716d9f7dD17858d5d504426D228697f7' as Address });
const STORE = '0x794dBdbDBFd3f8A3b887F4513bf5FF29edD04a94';
const PERIPHERY = '0x97CCDBea4632140639aD5eA9b944aa034eb15fD4';

// Approval proxies, the previous Across periphery and the LI.FI diamond come only from the build, so a
// parsed chain is the compiled one without them.
const parsedOf = (chain: BridgeChain): BridgeChain => {
  const parsed = { ...chain };
  delete parsed.lifi;
  if (chain.across) {
    const across = { ...chain.across };
    delete across.previousPeriphery;
    parsed.across = across;
  }
  if (chain.relay) {
    const relay = { ...chain.relay };
    delete relay.approvalProxies;
    parsed.relay = relay;
  }
  return parsed;
};

describe('given the body the proxy serves for the bridge table', () => {
  it('when it is the compiled table, then it reads as a live table of that version', () => {
    const result = parse(body());
    expect(result).toMatchObject({ ok: true, contracts: { version: 2, source: 'live' } });
    if (result.ok) expect(result.contracts.chain(8453)).toEqual(parsedOf(BRIDGE_CHAINS[8453]));
  });

  it('when a chain pins a LiFi diamond, then the live table keeps it', () => {
    const result = parse(body());
    expect(result.ok && result.contracts.chain(4663)).toEqual(parsedOf(BRIDGE_CHAINS[4663]));
  });

  it('when the LiFi diamond is lowercase, then it is rejected as not checksummed', () => {
    const raw = body((b) => {
      const across = b.chains['4663'].across!;
      across.lifiDiamond = across.lifiDiamond!.toLowerCase() as typeof across.lifiDiamond;
    });
    expect(reason(raw)).toContain('not a checksummed address');
  });

  it('when a chain carries an Across v1 prefunded store, then the live table keeps it', () => {
    const result = parse(body((b) => (b.chains['8453'].across!.prefundedStore = STORE)));
    expect(result.ok && result.contracts.chain(8453)?.across?.prefundedStore).toBe(STORE);
  });

  it('when the prefunded store is lowercase, then it is rejected as not checksummed', () => {
    const raw = body((b) => (b.chains['8453'].across!.prefundedStore = STORE.toLowerCase() as typeof STORE));
    expect(reason(raw)).toContain('not a checksummed address');
  });

  it('when the LiFi diamond is also the swap router, then it is rejected', () => {
    const raw = body((b) => (b.chains['4663'].across!.lifiDiamond = b.chains['4663'].across!.swapRouter));
    expect(reason(raw)).toBe('chain 4663: an address holds two roles');
  });

  it.each([
    ['a lowercase one', (c: BridgeChain) => (c.relay!.approvalProxies = [paired(PROXY.toLowerCase() as typeof PROXY)])],
    ['one listed twice', (c: BridgeChain) => (c.relay!.approvalProxies = [paired(PROXY), paired(PROXY)])],
    ['the depository', (c: BridgeChain) => (c.relay!.approvalProxies = [paired(c.relay!.depository)])],
  ])('when it carries %s as a Relay approval proxy, then it is accepted without the proxies', (_name, change) => {
    const result = parse(body((b) => change(b.chains['8453'])));
    expect(result.ok && result.contracts.chain(8453)?.relay).not.toHaveProperty('approvalProxies');
  });

  it.each([
    ['the one of the build', () => undefined],
    [
      'a lowercase one',
      (c: BridgeChain) => (c.across!.previousPeriphery = PERIPHERY.toLowerCase() as typeof PERIPHERY),
    ],
    ['the SpokePool', (c: BridgeChain) => (c.across!.previousPeriphery = c.across!.spokePool)],
  ])('when it carries %s as the previous Across periphery, then it is accepted without it', (_name, change) => {
    const result = parse(body((b) => change(b.chains['8453'])));
    expect(result.ok).toBe(true);
    expect(result.ok && result.contracts.chain(8453)?.across).not.toHaveProperty('previousPeriphery');
  });

  it('when keys arrive in another order, then the table is the same', () => {
    const raw = body() as Body;
    raw.chains = Object.fromEntries(Object.entries(raw.chains).reverse());
    expect(parse(raw)).toMatchObject({ ok: true });
  });

  it('when a field the parser does not know comes along, then it is ignored', () => {
    expect(parse(body((b) => Object.assign(b.chains['8453'], { extra: 1 })))).toMatchObject({ ok: true });
  });

  it.each([
    ['not an object', 'text'],
    ['no version', { chains: BRIDGE_CHAINS }],
    ['a fractional version', { version: 1.5, chains: BRIDGE_CHAINS }],
    ['a negative version', { version: -1, chains: BRIDGE_CHAINS }],
    ['no chains', { version: 2 }],
    ['an empty chains map', { version: 2, chains: {} }],
  ])('when the body is %s, then it is rejected for its shape', (_name, raw) => {
    expect(reason(raw)).toMatch(/^bad shape/);
  });

  it('when a chain id is not a number, then it is rejected for its shape', () => {
    expect(reason(body((b) => (b.chains['base'] = b.chains['8453'])))).toMatch(/^bad shape/);
  });

  it.each(['042161', '99999999999999999999', '0', '+42161'])(
    'when a chain id is written as %s, then it is rejected for its shape',
    (key) => {
      expect(reason(body((b) => (b.chains[key] = b.chains['42161'])))).toMatch(/^bad shape/);
    }
  );

  it('when a chain has no name, then it is rejected for its shape', () => {
    expect(reason(body((b) => delete (b.chains['8453'] as Partial<BridgeChain>).name))).toMatch(/^bad shape/);
  });

  it.each([-1, 37, 6.5])('when a token has %s decimals, then it is rejected', (decimals) => {
    expect(reason(body((b) => (b.chains['8453'].tokens[BASE_USDC].decimals = decimals)))).toMatch(/^bad shape/);
  });

  it('when an address is lowercase, then it is rejected as not checksummed', () => {
    const raw = body((b) => {
      const across = b.chains['8453'].across!;
      across.spokePool = across.spokePool.toLowerCase() as typeof across.spokePool;
    });
    expect(reason(raw)).toContain('not a checksummed address');
  });

  it('when a token address is lowercase, then it is rejected as not checksummed', () => {
    const raw = body((b) => {
      const tokens = b.chains['8453'].tokens;
      tokens[BASE_USDC.toLowerCase() as typeof BASE_USDC] = tokens[BASE_USDC];
      delete tokens[BASE_USDC];
    });
    expect(reason(raw)).toMatch(/^bad shape.*tokens/);
  });

  it('when one address holds two roles on a chain, then it is rejected', () => {
    const raw = body((b) => {
      const chain = b.chains['8453'];
      chain.relay!.depository = chain.across!.spokePool;
    });
    expect(reason(raw)).toBe('chain 8453: an address holds two roles');
  });

  it.each([
    ['a Relay solver and the depository', (c: BridgeChain) => (c.relay!.solvers = [c.relay!.depository])],
    ['a Relay router and the depository', (c: BridgeChain) => (c.relay!.erc20Routers = [c.relay!.depository])],
    ['a Relay solver and the Across spoke pool', (c: BridgeChain) => (c.relay!.solvers = [c.across!.spokePool])],
    ['a Relay router and a Relay solver', (c: BridgeChain) => (c.relay!.erc20Routers = [...c.relay!.solvers])],
    [
      'the Across prefunded store and the spoke pool',
      (c: BridgeChain) => (c.across!.prefundedStore = c.across!.spokePool),
    ],
  ])('when one chain gives %s the same address, then it is rejected', (_name, change) => {
    expect(reason(body((b) => change(b.chains['8453'])))).toBe('chain 8453: an address holds two roles');
  });

  it('when two chains share a protocolChain, then it is rejected', () => {
    const raw = body((b) => (b.chains['10'].relay!.protocolChain = b.chains['8453'].relay!.protocolChain));
    expect(reason(raw)).toBe('two chains share a protocolChain');
  });

  it('when a mainnet Relay chain has no routers, then it is rejected', () => {
    expect(reason(body((b) => (b.chains['8453'].relay!.erc20Routers = [])))).toBe(
      'chain 8453: a Relay chain has no routers'
    );
  });

  it('when a testnet Relay chain has no routers, then it is accepted', () => {
    expect(parse(body((b) => (b.chains['11155111'].relay!.erc20Routers = [])))).toMatchObject({ ok: true });
  });

  it('when a Relay chain lists a solver twice, then it is rejected', () => {
    const raw = body((b) => {
      const { solvers } = b.chains['8453'].relay!;
      b.chains['8453'].relay!.solvers = [...solvers, solvers[0]];
    });
    expect(reason(raw)).toBe('chain 8453: a Relay solver is listed twice');
  });

  it('when a Relay chain lists no solver, then it is rejected for its shape', () => {
    expect(reason(body((b) => (b.chains['8453'].relay!.solvers = [])))).toMatch(/^bad shape/);
  });
});

describe('given a merged table whose Relay approval proxies come from the build', () => {
  const problem = (change: (chain: BridgeChain) => void) => {
    const chains = JSON.parse(JSON.stringify(BRIDGE_CHAINS)) as Record<string, BridgeChain>;
    change(chains['8453']);
    return tableProblem(chains);
  };

  it('when a proxy is also the depository, then it is rejected', () => {
    expect(problem((c) => (c.relay!.approvalProxies = [paired(c.relay!.depository)]))).toBe(
      'chain 8453: an address holds two roles'
    );
  });

  it('when a proxy is also a Relay router, then it is rejected', () => {
    expect(problem((c) => (c.relay!.approvalProxies = c.relay!.erc20Routers.map(paired)))).toBe(
      'chain 8453: an address holds two roles'
    );
  });

  it('when a proxy is listed twice, then it is rejected as a repeated proxy', () => {
    expect(problem((c) => (c.relay!.approvalProxies = [paired(PROXY), paired(PROXY)]))).toBe(
      'chain 8453: a Relay approval proxy is listed twice'
    );
  });
});

describe('given a merged table whose LI.FI Permit2Proxy comes from the build', () => {
  const problem = (change: (chain: BridgeChain) => void) => {
    const chains = JSON.parse(JSON.stringify(BRIDGE_CHAINS)) as Record<string, BridgeChain>;
    change(chains['8453']);
    return tableProblem(chains);
  };
  const proxy = BRIDGE_CHAINS[8453].lifi!.permit2Proxy!;

  it('when the build table is merged as it is, then it is accepted', () => {
    expect(problem(() => undefined)).toBeUndefined();
  });

  it('when a live table names the proxy as the Across periphery, then it is rejected', () => {
    expect(problem((c) => (c.across!.periphery = proxy))).toBe('chain 8453: an address holds two roles');
  });

  it('when a live table names the proxy as the Relay depository, then it is rejected', () => {
    expect(problem((c) => (c.relay!.depository = proxy))).toBe('chain 8453: an address holds two roles');
  });

  it('when the proxy is the diamond, then it is rejected', () => {
    expect(problem((c) => (c.lifi!.permit2Proxy = c.lifi!.diamond))).toBe('chain 8453: an address holds two roles');
  });
});
