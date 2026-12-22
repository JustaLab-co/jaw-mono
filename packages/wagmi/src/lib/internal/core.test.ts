import { expect, test } from 'vitest';
import { createConfig, http } from '@wagmi/core';
import { arbitrum, mainnet } from 'viem/chains';
import type { EIP1193Parameters } from 'viem';

import { addFunds, getPermissions, grantPermissions, sign } from './core.js';

const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;

function fakeConnection() {
  const requests: EIP1193Parameters[] = [];
  const connector = {
    getAccounts: async () => [ACCOUNT],
    // Connector sits on Arbitrum while the caller targets mainnet.
    getChainId: async () => arbitrum.id,
    getProvider: async () => ({
      request: async (args: EIP1193Parameters) => {
        requests.push(args);
        return '0xsignature';
      },
    }),
  };
  return { connector, requests };
}

const config = createConfig({
  chains: [mainnet, arbitrum],
  transports: { [mainnet.id]: http(), [arbitrum.id]: http() },
});

test('sign forwards hex chainId and address in wallet_sign params', async () => {
  const { connector, requests } = fakeConnection();

  const result = await sign(config, {
    connector: connector as never,
    address: ACCOUNT,
    chainId: mainnet.id,
    request: { type: '0x45', data: { message: 'Hello World' } },
  });

  expect(result).toBe('0xsignature');
  expect(requests).toHaveLength(1);
  expect(requests[0].method).toBe('wallet_sign');
  const params = (requests[0].params as [Record<string, unknown>])[0];
  expect(params.chainId).toBe('0x1');
  expect(params.address).toBe(ACCOUNT);
  expect(params.request).toEqual({ type: '0x45', data: { message: 'Hello World' } });
});

test('sign does not require the connector to be on the target chain', async () => {
  const { connector } = fakeConnection();

  // Before assertChainId: false this threw ConnectorChainMismatchError
  // (connector on Arbitrum, chainId targeting mainnet) before any RPC went out.
  await expect(
    sign(config, {
      connector: connector as never,
      chainId: mainnet.id,
      request: { type: '0x45', data: { message: 'Hello World' } },
    })
  ).resolves.toBe('0xsignature');
});

test('sign omits chainId from params when not provided', async () => {
  const { connector, requests } = fakeConnection();

  await sign(config, {
    connector: connector as never,
    request: { type: '0x45', data: { message: 'Hello World' } },
  });

  const params = (requests[0].params as [Record<string, unknown>])[0];
  expect(params.chainId).toBeUndefined();
});

test('getPermissions forwards hex chainId and address in wallet_getPermissions params', async () => {
  const { connector, requests } = fakeConnection();

  await getPermissions(config, {
    connector: connector as never,
    address: ACCOUNT,
    chainId: mainnet.id,
  });

  expect(requests).toHaveLength(1);
  expect(requests[0].method).toBe('wallet_getPermissions');
  const params = (requests[0].params as [Record<string, unknown>])[0];
  expect(params.address).toBe(ACCOUNT);
  // Before this test the param was silently dropped and the response spanned every chain.
  expect(params.chainId).toBe('0x1');
});

test('getPermissions omits chainId from params when not provided', async () => {
  const { connector, requests } = fakeConnection();

  await getPermissions(config, {
    connector: connector as never,
    address: ACCOUNT,
  });

  const params = (requests[0].params as [Record<string, unknown>])[0];
  expect(params.chainId).toBeUndefined();
});

test('addFunds forwards only the chain, never a destination', async () => {
  const { connector, requests } = fakeConnection();

  const result = await addFunds(config, {
    connector: connector as never,
    address: ACCOUNT,
    chainId: mainnet.id,
  });

  // Null, not the provider's answer: there is no outcome to report.
  expect(result).toBeNull();
  expect(requests).toHaveLength(1);
  expect(requests[0].method).toBe('wallet_addFunds');

  // `address` selects which connected account to act as, exactly as in the
  // other actions. It must not travel as a destination the wallet would honour.
  const params = (requests[0].params as [Record<string, unknown>])[0];
  expect(params).toEqual({ chainId: mainnet.id });
  expect(params.address).toBeUndefined();
});

test('addFunds does not require the connector to be on the named chain', async () => {
  const { connector, requests } = fakeConnection();

  // The connector sits on Arbitrum. Nothing is sent, and the address is the
  // same on every chain, so naming mainnet must not be a chain mismatch.
  await expect(
    addFunds(config, { connector: connector as never, address: ACCOUNT, chainId: mainnet.id })
  ).resolves.toBeNull();
  expect(requests).toHaveLength(1);
});

test('addFunds takes no arguments at all', async () => {
  const { connector, requests } = fakeConnection();

  await expect(addFunds(config, { connector: connector as never })).resolves.toBeNull();
  expect((requests[0].params as [Record<string, unknown>])[0]).toEqual({ chainId: undefined });
});

test('addFunds forwards the token to buy by default', async () => {
  const { connector, requests } = fakeConnection();

  await addFunds(config, { connector: connector as never, chainId: mainnet.id, token: 'USDC' });

  expect((requests[0].params as [Record<string, unknown>])[0]).toEqual({ chainId: mainnet.id, token: 'USDC' });
});

const GRANT = {
  expiry: 2_000_000_000,
  spender: '0x2222222222222222222222222222222222222222' as const,
  permissions: {
    calls: [
      { target: '0x3333333333333333333333333333333333333333' as const, functionSignature: 'transfer(address,uint256)' },
    ],
  },
};

test('grantPermissions forwards the note in wallet_grantPermissions params', async () => {
  const { connector, requests } = fakeConnection();

  await grantPermissions(config, { connector: connector as never, ...GRANT, note: 'Daily DCA into ETH' });

  expect(requests[0].method).toBe('wallet_grantPermissions');
  const params = (requests[0].params as [Record<string, unknown>])[0];
  expect(params.note).toBe('Daily DCA into ETH');
});

test('grantPermissions sends no note key when the caller gives none', async () => {
  const { connector, requests } = fakeConnection();

  await grantPermissions(config, { connector: connector as never, ...GRANT });

  const params = (requests[0].params as [Record<string, unknown>])[0];
  expect(params).not.toHaveProperty('note');
});

test('grantPermissions forwards the target chain as hex, without switching the connector', async () => {
  const { connector, requests } = fakeConnection();

  await grantPermissions(config, { connector: connector as never, ...GRANT, chainId: mainnet.id });

  const params = (requests[0].params as [Record<string, unknown>])[0];
  expect(params.chainId).toBe('0x1');
});

test('grantPermissions leaves the chain to the wallet when the caller names none', async () => {
  const { connector, requests } = fakeConnection();

  await grantPermissions(config, { connector: connector as never, ...GRANT });

  const params = (requests[0].params as [Record<string, unknown>])[0];
  expect(params.chainId).toBeUndefined();
});

// useGrantPermissions hands its variables to this action as they are (react.ts), so this is
// where a call rule could be dropped on its way to the wallet, which makes the rule's checker.
test('grantPermissions forwards a call rule and its checker unchanged', async () => {
  const { connector, requests } = fakeConnection();
  const call = {
    target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const,
    functionSignature: 'transfer(address,uint256)',
    // vectors/call-rules.json in @jaw.id/core: the landlord rule and its checker.
    rule: '0xa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d020101000000000000000000000000000000000000000000000000000000000003d090' as const,
    checker: '0xa3c43d39f1C251Bc5fDA9C7676c43404924C8Ebe' as const,
  };

  await grantPermissions(config, { connector: connector as never, ...GRANT, permissions: { calls: [call] } });

  const params = (requests[0].params as [{ permissions: { calls: unknown[] } }])[0];
  expect(params.permissions.calls).toEqual([call]);
});
