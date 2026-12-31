import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { BRIDGE_CHAINS, JAW_FEE_RECIPIENT } from './contracts';
import { parse, tableProblem } from './parse';

const chains = Object.entries(BRIDGE_CHAINS).map(([id, chain]) => ({ id: Number(id), ...chain }));

describe('given the pinned bridge table of the signing screen', () => {
  it('then it lists every chain a swap can start or end on, testnets included', () => {
    expect(chains.map((c) => c.id).sort((a, b) => a - b)).toEqual([
      1, 10, 56, 100, 130, 137, 143, 1868, 4663, 5042, 8453, 42161, 42220, 43114, 57073, 59144, 84532, 421614, 11155111,
      11155420,
    ]);
  });

  it('then Base reads to the reviewed SpokePool, periphery, handler, emitter, depository and tokens', () => {
    expect(BRIDGE_CHAINS[8453]).toEqual({
      name: 'Base',
      nativeSymbol: 'ETH',
      lifi: {
        diamond: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
        permit2Proxy: '0x8eEd5E28216C0Bc6F817df40Ae6CA11C2294CC1c',
      },
      across: {
        spokePool: '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64',
        periphery: '0x4E9eF0a5fe749079Dd11e68AAd5d75FCcfaAf9Af',
        previousPeriphery: '0x97CCDBea4632140639aD5eA9b944aa034eb15fD4',
        multicallHandler: '0x0F7Ae28dE1C8532170AD4ee566B5801485c13a0E',
        eventEmitter: '0xBF75133b48b0a42AB9374027902E83C5E2949034',
        wrappedNative: '0x4200000000000000000000000000000000000006',
        swapRouter: '0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40',
        prefundedStore: '0xC3C54DEB984E847949CB0400e0baDA8103e1F069',
      },
      relay: {
        depository: '0x4cD00E387622C35bDDB9b4c962C136462338BC31',
        protocolChain: 'base',
        erc20Routers: ['0x0729E2a4716d9f7dD17858d5d504426D228697f7', '0xb92fe925DC43a0ECdE6c8b1a2709c170Ec4fFf4f'],
        approvalProxies: [
          { proxy: '0x5567954cD026CEbFE486062cb75848e0f1c12E58', router: '0x0729E2a4716d9f7dD17858d5d504426D228697f7' },
          { proxy: '0xCcC88a9d1B4ED6b0EABA998850414b24f1c315bE', router: '0xb92fe925DC43a0ECdE6c8b1a2709c170Ec4fFf4f' },
        ],
        solvers: expect.arrayContaining(['0xf70da97812CB96acDF810712Aa562db8dfA3dbEF']),
      },
      tokens: {
        '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913': { symbol: 'USDC', decimals: 6 },
        '0x4200000000000000000000000000000000000006': { symbol: 'WETH', decimals: 18 },
      },
    });
  });

  it('then each SpokePool is pinned to its own chain, so the Base address is not the Optimism one', () => {
    expect(BRIDGE_CHAINS[1]?.across?.spokePool).toBe('0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5');
    expect(BRIDGE_CHAINS[10]?.across?.spokePool).toBe('0x6f26Bf09B1C792e3228e5467807a900A503c0281');
    expect(BRIDGE_CHAINS[42161]?.across?.spokePool).toBe('0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A');
    expect(BRIDGE_CHAINS[130]?.across?.spokePool).toBe('0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64');
    expect(BRIDGE_CHAINS[84532]?.across?.spokePool).toBe('0x82B564983aE7274c86695917BBf8C99ECb6F0F8F');
  });

  it('then each Across mainnet reads the periphery Across lists and the previous one its quotes still call', () => {
    const peripheries = Object.fromEntries(
      chains.flatMap((c) =>
        c.across?.previousPeriphery ? [[c.id, [c.across.periphery, c.across.previousPeriphery]]] : []
      )
    );
    const periphery = '0x4E9eF0a5fe749079Dd11e68AAd5d75FCcfaAf9Af';
    const previous = '0x97CCDBea4632140639aD5eA9b944aa034eb15fD4';
    expect(peripheries).toEqual({
      ...Object.fromEntries(
        [1, 10, 56, 130, 137, 143, 1868, 4663, 8453, 42161, 43114, 57073, 59144].map((id) => [
          id,
          [periphery, previous],
        ])
      ),
      5042: [periphery, '0xE791A2669bef779Ff7A4A9CF789F8Ee2CA20a32c'],
    });
  });

  it('then no address holds two roles in the build, the previous periphery included', () => {
    expect(tableProblem(BRIDGE_CHAINS)).toBeUndefined();
  });

  it('then the Relay depository is the production one on mainnets and the testnet one on Sepolia', () => {
    expect(BRIDGE_CHAINS[42161]?.relay?.depository).toBe('0x4cD00E387622C35bDDB9b4c962C136462338BC31');
    expect(BRIDGE_CHAINS[59144]?.relay?.depository).toBe('0x59916DA825D2D2eC1BF878D71c88826F6633ecca');
    expect(BRIDGE_CHAINS[11155111]?.relay?.depository).toBe('0x5Feab8dB4534F9F7E2669Bb260c57a01aD1c12e3');
  });

  it('then each Relay chain carries the protocol chain name Relay uses in its orders', () => {
    const names = Object.fromEntries(chains.flatMap((c) => (c.relay ? [[c.id, c.relay.protocolChain]] : [])));
    expect(names).toEqual({
      1: 'ethereum',
      10: 'optimism',
      56: 'bnb',
      100: 'gnosis',
      130: 'unichain',
      137: 'polygon',
      143: 'monad',
      1868: 'soneium',
      4663: 'robinhood',
      5042: 'arc',
      8453: 'base',
      42161: 'arbitrum',
      42220: 'celo',
      43114: 'avalanche',
      57073: 'ink',
      59144: 'linea',
      84532: 'base-sepolia',
      11155111: 'sepolia',
    });
  });

  it('then Linea and the testnets fill through their own routers', () => {
    expect(BRIDGE_CHAINS[59144]?.relay?.erc20Routers).toEqual([
      '0x6328ea02d28131e58B28E55c6258258A30d90E05',
      '0x9EF6d3c2F60d7b9008D74CAb1FC0F899c957C819',
    ]);
    expect(BRIDGE_CHAINS[11155111]?.relay).toMatchObject({
      erc20Routers: ['0xA1BEa5fe917450041748Dbbbe7E9AC57A4bBEBaB'],
      solvers: ['0x3e34b27a9bf37D8424e1a58aC7fc4D06914B76B9'],
      testnet: true,
    });
    expect(BRIDGE_CHAINS[8453]?.relay?.testnet).toBeUndefined();
  });

  it('then Relay chains pull same-chain swaps through the v3.2 and v3 approval proxies, Linea and the testnets through their own', () => {
    const proxies = Object.fromEntries(chains.flatMap((c) => (c.relay ? [[c.id, c.relay.approvalProxies]] : [])));
    // Each proxy with the router api.relay.link/chains pairs it with, under v3.2 and v3.
    const shared = [
      { proxy: '0x5567954cD026CEbFE486062cb75848e0f1c12E58', router: '0x0729E2a4716d9f7dD17858d5d504426D228697f7' },
      { proxy: '0xCcC88a9d1B4ED6b0EABA998850414b24f1c315bE', router: '0xb92fe925DC43a0ECdE6c8b1a2709c170Ec4fFf4f' },
    ];
    for (const id of [1, 10, 56, 100, 130, 137, 143, 1868, 4663, 5042, 8453, 42161, 42220, 43114, 57073]) {
      expect(proxies[id], String(id)).toEqual(shared);
    }
    expect(proxies[59144]).toEqual([
      { proxy: '0xE4DfBd5E6784dB1058124E2c87554C0591f0Fb7B', router: '0x6328ea02d28131e58B28E55c6258258A30d90E05' },
      { proxy: '0x8754Bc615047de01228a7527B712806A71A8dc9a', router: '0x9EF6d3c2F60d7b9008D74CAb1FC0F899c957C819' },
    ]);
    expect(proxies[11155111]).toEqual([
      { proxy: '0x77A917df7A084b7B3E43517Ae28373C2a5492625', router: '0xA1BEa5fe917450041748Dbbbe7E9AC57A4bBEBaB' },
    ]);
    expect(proxies[84532]).toEqual([
      { proxy: '0xBBbfD134E9b44BfB5123898BA36b01dE7ab93d98', router: '0xF5042e6ffaC5a625D4E7848e0b01373D8eB9e222' },
    ]);
  });

  it("then every proxy's router is one of the routers its chain lists", () => {
    for (const { id, relay } of chains) {
      for (const { router } of relay?.approvalProxies ?? []) expect(relay!.erc20Routers, String(id)).toContain(router);
    }
  });

  it('then BSC USDC has 18 decimals and Arc pays gas in USDC with no wrapped native', () => {
    expect(BRIDGE_CHAINS[56]?.tokens['0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d']).toEqual({
      symbol: 'USDC',
      decimals: 18,
    });
    expect(BRIDGE_CHAINS[5042]?.nativeSymbol).toBe('USDC');
    expect(BRIDGE_CHAINS[5042]?.across?.wrappedNative).toBeUndefined();
  });

  it('then only Robinhood Chain pins a LiFi diamond', () => {
    const pinned = chains.filter((c) => c.across?.lifiDiamond).map((c) => [c.id, c.across?.lifiDiamond]);
    expect(pinned).toEqual([[4663, '0xB477751B76CF82d00a686A1232f5fCD772414Af3']]);
  });

  it('then the JAW fee recipient is the address the backend sends fees to', () => {
    expect(JAW_FEE_RECIPIENT).toBe('0xC529EDD6D47C60923902514C7C0B3993ae42C2ec');
  });

  it('then the table passes every invariant of the parser the live table passes', () => {
    const result = parse({ version: 1, chains: BRIDGE_CHAINS });
    expect(result.ok ? 'ok' : result.reason).toBe('ok');
  });

  it('then the JAW fee recipient is checksummed', () => {
    expect(JAW_FEE_RECIPIENT).toBe(getAddress(JAW_FEE_RECIPIENT));
  });

  it('then USDC, USDG and USDT have 6 decimals except USDC on BSC, and EURe and every wrapped native token have 18', () => {
    for (const chain of chains) {
      for (const [address, token] of Object.entries(chain.tokens)) {
        const expected =
          token.symbol === 'WETH' || token.symbol === 'EURe' || (token.symbol === 'USDC' && chain.id === 56) ? 18 : 6;
        expect(token.decimals, `${chain.id} ${address}`).toBe(expected);
        expect(['USDC', 'USDG', 'USDT', 'EURe', 'WETH'], `${chain.id} ${address}`).toContain(token.symbol);
      }
    }
  });

  it('then USDT on Optimism and both EURe contracts on Ethereum are pinned, and the Robinhood stock tokens are not', () => {
    expect(BRIDGE_CHAINS[10]?.tokens['0x94b008aA00579c1307B0EF2c499aD98a8ce58e58']).toEqual({
      symbol: 'USDT',
      decimals: 6,
    });
    for (const address of [
      '0x3231Cb76718CDeF2155FC47b5286d82e6eDA273f',
      '0x39b8B6385416f4cA36a20319F70D28621895279D',
    ] as const) {
      expect(BRIDGE_CHAINS[1]?.tokens[address]).toEqual({ symbol: 'EURe', decimals: 18 });
    }
    expect(BRIDGE_CHAINS[4663]?.tokens['0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9']).toBeUndefined();
  });

  it('then the wrapped native of an ETH chain is a known WETH token', () => {
    for (const chain of chains.filter((c) => c.nativeSymbol === 'ETH')) {
      const wrapped = chain.across?.wrappedNative;
      if (wrapped) expect(chain.tokens[wrapped], `chain ${chain.id}`).toEqual({ symbol: 'WETH', decimals: 18 });
    }
  });

  it('then bridged USDC variants are left out, so they read as unknown tokens instead of USDC', () => {
    const bridged = {
      8453: '0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA',
      10: '0x7F5c764cBc14f9669B88837ca1490cCa17c31607',
      42161: '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8',
      137: '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174',
      43114: '0xA7D7079b0FEaD91F3e65f86E8915Cb59c1a4C664',
    };
    for (const [id, address] of Object.entries(bridged)) {
      expect(BRIDGE_CHAINS[Number(id)]?.tokens, `chain ${id}`).not.toHaveProperty([address]);
    }
  });

  it('then the Across v1 prefunded store is pinned on every chain Across v1 serves, and nowhere else', () => {
    const pinned = chains.filter((c) => c.across?.prefundedStore).map((c) => c.id);
    expect(pinned.sort((a, b) => a - b)).toEqual([
      1, 10, 56, 130, 137, 143, 4663, 5042, 8453, 42161, 43114, 57073, 59144,
    ]);
  });

  it('then a LI.FI diamond is pinned on every chain the MCP server takes LI.FI quotes on, Arc, Base Sepolia and Robinhood Chain', () => {
    const pinned = Object.fromEntries(chains.filter((c) => c.lifi).map((c) => [c.id, c.lifi?.diamond]));
    const main = '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE';
    const v2 = '0x864b314D4C5a0399368609581d3E8933a63b9232';
    expect(pinned).toEqual({
      1: main,
      10: main,
      56: main,
      100: main,
      130: v2,
      137: main,
      143: '0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37',
      1868: v2,
      4663: '0xB477751B76CF82d00a686A1232f5fCD772414Af3',
      5042: '0xA4072583658Fae592A3506A42431cb6316a8d40b',
      8453: main,
      42161: main,
      42220: main,
      43114: main,
      57073: v2,
      59144: '0xDE1E598b81620773454588B85D6b5D4eEC32573e',
      84532: '0x816Fc6EeE47e3157A666827a0C06205294C81770',
    });
  });

  // From lifinance/contracts deployments/<network>.json, each checked on chain to forward to the diamond above.
  it('then each pinned Permit2Proxy sits next to the diamond it calls', () => {
    // LIFI_DIAMOND() of each pinned proxy, read on chain on 2026-12-04, Base Sepolia's on 2026-12-06,
    // Arc's on 2026-12-31. The proxy calls only that diamond, and its calldata does not name one, so a
    // diamond pinned next to another proxy would be read in place of the one called.
    const calls: Record<number, string> = {
      1: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
      10: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
      56: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
      100: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
      130: '0x864b314D4C5a0399368609581d3E8933a63b9232',
      137: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
      143: '0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37',
      1868: '0x864b314D4C5a0399368609581d3E8933a63b9232',
      4663: '0xB477751B76CF82d00a686A1232f5fCD772414Af3',
      5042: '0xA4072583658Fae592A3506A42431cb6316a8d40b',
      8453: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
      42161: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
      42220: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
      43114: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE',
      57073: '0x864b314D4C5a0399368609581d3E8933a63b9232',
      59144: '0xDE1E598b81620773454588B85D6b5D4eEC32573e',
      84532: '0x816Fc6EeE47e3157A666827a0C06205294C81770',
    };
    const pinned = Object.fromEntries(chains.filter((c) => c.lifi?.permit2Proxy).map((c) => [c.id, c.lifi?.diamond]));

    expect(pinned).toEqual(calls);
  });

  it('then a LI.FI Permit2Proxy is pinned on every chain with a diamond', () => {
    const pinned = Object.fromEntries(chains.filter((c) => c.lifi).map((c) => [c.id, c.lifi?.permit2Proxy]));
    const main = '0x8eEd5E28216C0Bc6F817df40Ae6CA11C2294CC1c';
    const v2 = '0xAF39813d05CB1667c91A830E634bD7C7274199Cf';
    expect(pinned).toEqual({
      1: main,
      10: main,
      56: main,
      100: main,
      130: v2,
      137: main,
      143: v2,
      1868: v2,
      4663: '0x60f93734a7555ab6dAa272afA0C5FedFc4062fba',
      5042: '0x9048Ab4E896aF38E2C3d001Aa1D7FB7668739e1d',
      8453: main,
      42161: main,
      42220: main,
      43114: main,
      57073: v2,
      59144: '0x9bC676E8ef3DF0873422137EF96155C5B869e68C',
      84532: '0xC55CB7741da5519f0AdF5f13E9609311e7097A24',
    });
  });

  it('then the table matches the reviewed digest, so any changed literal updates this test', () => {
    const digest = createHash('sha256').update(JSON.stringify({ BRIDGE_CHAINS, JAW_FEE_RECIPIENT })).digest('hex');
    expect(digest).toBe('ca3dc8ca04d7e8ced093f1036f476c7245477dad0e386244e5322cfd9c320372');
  });
});
