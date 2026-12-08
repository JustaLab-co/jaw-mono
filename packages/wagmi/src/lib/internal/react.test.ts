// @vitest-environment jsdom
/**
 * The hooks that are not about recovery, as an app renders them: useConnect, useDisconnect,
 * useGrantPermissions, useRevokePermissions, usePermissions, useGetAssets, useCapabilities,
 * useSign, useGetCallsHistory and useAddFunds, inside a real WagmiProvider and a real QueryClient.
 * The wallets are wagmi connectors whose EIP-1193 provider records what it is asked, answers or
 * refuses, and emits the events a wallet emits, so each hook is held to the method and params it
 * sends, the answer it hands back, when it reads at all, the cache entry it fills and the reads it
 * refreshes when the wallet says something changed.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WagmiProvider } from 'wagmi';
import {
  type Config,
  type Connector,
  ConnectorNotConnectedError,
  createConfig,
  createConnector,
  http,
} from '@wagmi/core';
import { arbitrum, mainnet } from 'viem/chains';
import type { Address, EIP1193Parameters } from 'viem';

import {
  useAddFunds,
  useCapabilities,
  useConnect,
  useDisconnect,
  useGetAssets,
  useGetCallsHistory,
  useGrantPermissions,
  usePermissions,
  useRevokePermissions,
  useSign,
} from './react.js';
import {
  getAssetsQueryKey,
  getCallsHistoryQueryKey,
  getCapabilitiesQueryKey,
  getPermissionsQueryKey,
} from './query.js';

const ACCOUNT: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const OTHER_ACCOUNT: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const SPENDER: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const TOKEN: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

/** What the wallet answers each method with. */
const PERMISSIONS = [{ id: `0x${'11'.repeat(32)}` }];
const GRANTED = { id: `0x${'22'.repeat(32)}` };
const REVOKED = { id: `0x${'33'.repeat(32)}`, status: 'revoked' };
const ASSETS = { '0x1': [{ address: TOKEN, balance: '0x64', type: 'erc20' }] };
const CAPABILITIES = { '0x1': { atomic: { status: 'supported' } } };
const SIGNATURE = `0x${'5e'.repeat(65)}`;
const HISTORY = [{ id: `0x${'44'.repeat(32)}`, chainId: 1 }];

const ANSWERS: Record<string, unknown> = {
  wallet_getPermissions: PERMISSIONS,
  wallet_grantPermissions: GRANTED,
  wallet_revokePermissions: REVOKED,
  wallet_getAssets: ASSETS,
  wallet_getCapabilities: CAPABILITIES,
  wallet_sign: SIGNATURE,
  wallet_getCallsHistory: HISTORY,
  wallet_addFunds: null,
};

const REFUSAL = { code: 4001, message: 'User rejected the request.' };

/**
 * A wallet: a wagmi connector whose provider records each request and answers it, or refuses some,
 * and which records what it is asked to connect with.
 */
type Wallet = {
  connector: Connector;
  requests: EIP1193Parameters[];
  refused: Set<string>;
  connects: unknown[];
  disconnects: { count: number };
  /** The wallet's own `message` event, as a provider emits it to its listeners. */
  emit: (message: { type: string }) => void;
  /** How many `message` listeners the provider holds. */
  listeners: () => number;
};

function walletConnector(id: string, address: Address) {
  const requests: EIP1193Parameters[] = [];
  const refused = new Set<string>();
  const connects: unknown[] = [];
  const disconnects = { count: 0 };
  const handlers = new Set<(message: { type: string }) => void>();
  const provider = {
    request: async (args: EIP1193Parameters) => {
      requests.push(args);
      if (refused.has(args.method)) throw REFUSAL;
      if (!(args.method in ANSWERS)) throw new Error(`unexpected ${args.method}`);
      return ANSWERS[args.method];
    },
    on: (event: string, handler: (message: { type: string }) => void) => {
      if (event === 'message') handlers.add(handler);
    },
    removeListener: (event: string, handler: (message: { type: string }) => void) => {
      if (event === 'message') handlers.delete(handler);
    },
  };
  const connectorFn = createConnector(
    () =>
      ({
        id,
        name: id,
        type: id,
        connect: async (parameters: { capabilities?: Record<string, unknown>; withCapabilities?: boolean }) => {
          connects.push(parameters);
          if (refused.has('connect')) throw REFUSAL;
          return {
            accounts: parameters.withCapabilities ? [{ address, capabilities: { signInWithEthereum: {} } }] : [address],
            chainId: arbitrum.id,
          };
        },
        disconnect: async () => {
          disconnects.count += 1;
        },
        getAccounts: async () => [address],
        getChainId: async () => arbitrum.id,
        getProvider: async () => provider,
        isAuthorized: async () => false,
        onAccountsChanged: () => undefined,
        onChainChanged: () => undefined,
        onDisconnect: () => undefined,
      }) as never
  );
  return {
    connectorFn,
    requests,
    refused,
    connects,
    disconnects,
    emit: (message: { type: string }) => handlers.forEach((handler) => handler(message)),
    listeners: () => handlers.size,
  };
}

let config: Config;
let jaw: Wallet;
let injected: Wallet;
let queryClient: QueryClient;
let container: HTMLDivElement;
let root: Root;

/** A config holding the JAW wallet and an injected-style wallet, neither connected. */
function makeConfig({ withJaw = true }: { withJaw?: boolean } = {}) {
  const jawWallet = walletConnector('jaw', ACCOUNT);
  const injectedWallet = walletConnector('injected', OTHER_ACCOUNT);
  config = createConfig({
    chains: [mainnet, arbitrum],
    connectors: withJaw ? [jawWallet.connectorFn, injectedWallet.connectorFn] : [injectedWallet.connectorFn],
    transports: { [mainnet.id]: http(), [arbitrum.id]: http() },
    multiInjectedProviderDiscovery: false,
    storage: null,
  });
  const wallet = (made: ReturnType<typeof walletConnector>, connector: Connector): Wallet => ({
    connector,
    requests: made.requests,
    refused: made.refused,
    connects: made.connects,
    disconnects: made.disconnects,
    emit: made.emit,
    listeners: made.listeners,
  });
  injected = wallet(injectedWallet, config.connectors.find((c) => c.id === 'injected') as Connector);
  jaw = wallet(jawWallet, config.connectors.find((c) => c.id === 'jaw') as Connector);
}

/** Records the connection as wagmi's connect action does. */
function connect(wallet: Wallet, address: Address, chainId: number = arbitrum.id) {
  config.setState((x) => ({
    ...x,
    connections: new Map(x.connections).set(wallet.connector.uid, {
      accounts: [address],
      chainId,
      connector: wallet.connector,
    }),
    current: wallet.connector.uid,
    status: 'connected',
  }));
}

/** Renders `use` under the providers an app mounts, and returns a reader of its last result. */
async function render<T>(use: () => T): Promise<() => T> {
  const seen: { result?: T } = {};
  function Probe() {
    seen.result = use();
    return null;
  }
  const tree = createElement(
    WagmiProvider,
    { config, reconnectOnMount: false },
    createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
  );
  // react-dom's types read the workspace's @types/react and this package's code reads its own
  // newer copy, so the element crosses between the two untyped.
  await act(async () => root.render(tree as never));
  return () => {
    if (!seen.result) throw new Error('the hook never rendered');
    return seen.result;
  };
}

/** Lets the hooks run until `check` holds. */
async function until(check: () => boolean, what: string) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Lets the hooks run for a while, for asserting that nothing happens. */
async function settle() {
  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
}

const sent = (wallet: Wallet, method: string) => wallet.requests.filter((request) => request.method === method);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  makeConfig();
  // Queries fail on the first refusal, as an app that handles its own retries sets them.
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
});

describe('useConnect', () => {
  it('connects through the connector it is given, records the connection, and hands back its accounts', async () => {
    const hook = await render(() => useConnect());

    act(() => hook().mutate({ connector: jaw.connector }));
    await until(() => hook().isSuccess, 'the connection');

    expect(hook().data).toEqual({ accounts: [ACCOUNT], chainId: arbitrum.id });
    expect(jaw.connects).toEqual([{ chainId: undefined, capabilities: undefined, withCapabilities: false }]);
    expect(config.state.status).toBe('connected');
    expect(config.state.current).toBe(jaw.connector.uid);
    expect(config.state.connections.get(jaw.connector.uid)?.accounts).toEqual([ACCOUNT]);
  });

  it('asks for the capabilities the app sends, and hands back each account with its own', async () => {
    const hook = await render(() => useConnect());
    const capabilities = { signInWithEthereum: { nonce: 'abc', chainId: '0x1' } };

    act(() => hook().mutate({ connector: jaw.connector, chainId: mainnet.id, capabilities }));
    await until(() => hook().isSuccess, 'the connection');

    expect(jaw.connects).toEqual([{ chainId: mainnet.id, capabilities, withCapabilities: true }]);
    expect(hook().data?.accounts).toEqual([{ address: ACCOUNT, capabilities: { signInWithEthereum: {} } }]);
    // The connection records the address alone.
    expect(config.state.connections.get(jaw.connector.uid)?.accounts).toEqual([ACCOUNT]);
  });

  it('leaves the app disconnected when the wallet refuses, and passes the refusal through', async () => {
    jaw.refused.add('connect');
    const hook = await render(() => useConnect());

    act(() => hook().mutate({ connector: jaw.connector }));
    await until(() => hook().isError, 'the refusal');

    expect(hook().error).toBe(REFUSAL);
    expect(config.state.status).toBe('disconnected');
    expect(config.state.connections.size).toBe(0);
  });

  it('keeps an existing connection when another connect is refused', async () => {
    connect(injected, OTHER_ACCOUNT);
    jaw.refused.add('connect');
    const hook = await render(() => useConnect());

    act(() => hook().mutate({ connector: jaw.connector }));
    await until(() => hook().isError, 'the refusal');

    expect(config.state.status).toBe('connected');
    expect(config.state.current).toBe(injected.connector.uid);
  });
});

describe('useDisconnect', () => {
  it('disconnects the connected wallet', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useDisconnect());

    act(() => hook().mutate({}));
    await until(() => hook().isSuccess, 'the disconnection');

    expect(jaw.disconnects.count).toBe(1);
    expect(injected.disconnects.count).toBe(0);
    expect(config.state.status).toBe('disconnected');
    expect(config.state.connections.size).toBe(0);
  });

  it('disconnects the connector it is given', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useDisconnect());

    act(() => hook().mutate({ connector: injected.connector }));
    await until(() => hook().isSuccess, 'the disconnection');

    expect(injected.disconnects.count).toBe(1);
    expect(jaw.disconnects.count).toBe(0);
  });
});

describe('useGrantPermissions', () => {
  const permissions = {
    calls: [{ target: TOKEN, functionSignature: 'transfer(address,uint256)' }],
    spends: [{ token: TOKEN, allowance: '1000000', unit: 'day' as const, multiplier: 1 }],
  };

  it('sends the permission and its chain in hex to the connected wallet, and hands back its answer', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useGrantPermissions());

    act(() =>
      hook().mutate({ expiry: 2_000_000_000, spender: SPENDER, permissions, chainId: mainnet.id, note: 'Payroll' })
    );
    await until(() => hook().isSuccess, 'the grant');

    expect(hook().data).toBe(GRANTED);
    expect(jaw.requests).toEqual([
      {
        method: 'wallet_grantPermissions',
        params: [{ expiry: 2_000_000_000, spender: SPENDER, permissions, chainId: '0x1', note: 'Payroll' }],
      },
    ]);
  });

  it('sends no chain and no note when the app names neither', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useGrantPermissions());

    act(() => hook().mutate({ expiry: 2_000_000_000, spender: SPENDER, permissions }));
    await until(() => hook().isSuccess, 'the grant');

    expect(jaw.requests[0].params).toEqual([
      { expiry: 2_000_000_000, spender: SPENDER, permissions, chainId: undefined },
    ]);
  });

  it('fails with no connection before the wallet is asked anything', async () => {
    const hook = await render(() => useGrantPermissions());

    act(() => hook().mutate({ expiry: 2_000_000_000, spender: SPENDER, permissions }));
    await until(() => hook().isError, 'the failure');

    expect(hook().error).toBeInstanceOf(ConnectorNotConnectedError);
    expect(jaw.requests).toEqual([]);
  });
});

describe('useRevokePermissions', () => {
  it('sends the permission id to the connected wallet and hands back its answer', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useRevokePermissions());

    act(() => hook().mutate({ id: REVOKED.id as `0x${string}` }));
    await until(() => hook().isSuccess, 'the revoke');

    expect(hook().data).toBe(REVOKED);
    expect(jaw.requests).toEqual([
      { method: 'wallet_revokePermissions', params: [{ address: undefined, id: REVOKED.id }] },
    ]);
  });

  it('passes the wallet’s refusal through', async () => {
    connect(jaw, ACCOUNT);
    jaw.refused.add('wallet_revokePermissions');
    const hook = await render(() => useRevokePermissions());

    act(() => hook().mutate({ id: REVOKED.id as `0x${string}` }));
    await until(() => hook().isError, 'the refusal');

    expect(hook().error).toMatchObject({ code: 4001 });
  });
});

describe('usePermissions', () => {
  it('reads the connected wallet’s permissions and caches them under the connected account and chain', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => usePermissions());
    await until(() => hook().isSuccess, 'the read');

    expect(hook().data).toBe(PERMISSIONS);
    // The wallet fills in the connected account.
    expect(jaw.requests).toEqual([{ method: 'wallet_getPermissions', params: [{ address: undefined }] }]);
    expect(
      queryClient.getQueryData(
        getPermissionsQueryKey({ address: ACCOUNT, chainId: arbitrum.id, connector: jaw.connector })
      )
    ).toBe(PERMISSIONS);
  });

  it('narrows the read to the chain the app names', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => usePermissions({ address: ACCOUNT, chainId: mainnet.id }));
    await until(() => hook().isSuccess, 'the read');

    expect(jaw.requests).toEqual([{ method: 'wallet_getPermissions', params: [{ address: ACCOUNT, chainId: '0x1' }] }]);
  });

  it('reads an address it is given with no connection, through the JAW wallet in the config', async () => {
    const hook = await render(() => usePermissions({ address: OTHER_ACCOUNT }));
    await until(() => hook().isSuccess, 'the read');

    expect(hook().data).toBe(PERMISSIONS);
    expect(jaw.requests).toEqual([{ method: 'wallet_getPermissions', params: [{ address: OTHER_ACCOUNT }] }]);
    expect(injected.requests).toEqual([]);
  });

  it('reads again when the wallet says the permissions changed, and not for another event', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => usePermissions());
    await until(() => hook().isSuccess && jaw.listeners() > 0, 'the read and the listener');

    act(() => jaw.emit({ type: 'assetsChanged' }));
    await settle();
    expect(sent(jaw, 'wallet_getPermissions')).toHaveLength(1);

    act(() => jaw.emit({ type: 'permissionsChanged' }));
    await until(() => sent(jaw, 'wallet_getPermissions').length === 2, 'the read after the change');
  });

  it('stops listening to the wallet once the app unmounts', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => usePermissions());
    await until(() => hook().isSuccess && jaw.listeners() > 0, 'the read and the listener');

    act(() => root.unmount());
    root = createRoot(container);

    expect(jaw.listeners()).toBe(0);
  });

  it('reads nothing with no connection and no address', async () => {
    const hook = await render(() => usePermissions());
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    expect(jaw.requests).toEqual([]);
  });

  it('fails a refetch the app forces with no connection and no address, without asking the wallet', async () => {
    const hook = await render(() => usePermissions());

    const result = await act(async () => await hook().refetch());

    expect(result.isError).toBe(true);
    expect((result.error as Error).message).toBe('Address is required when not connected');
    expect(jaw.requests).toEqual([]);
  });
});

describe('useGetAssets', () => {
  const filters = { chainFilter: ['0x1'], assetTypeFilter: ['erc20' as const] };

  it('reads the connected account’s assets with the app’s filters, and caches them under their key', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useGetAssets(filters));
    await until(() => hook().isSuccess, 'the read');

    expect(hook().data).toBe(ASSETS);
    expect(jaw.requests).toEqual([
      {
        method: 'wallet_getAssets',
        params: [{ account: ACCOUNT, chainFilter: ['0x1'], assetTypeFilter: ['erc20'], assetFilter: undefined }],
      },
    ]);
    expect(
      queryClient.getQueryData(
        getAssetsQueryKey({ address: ACCOUNT, chainId: arbitrum.id, connector: jaw.connector, ...filters })
      )
    ).toBe(ASSETS);
  });

  it('reads an address it is given with no connection, through the JAW wallet in the config', async () => {
    const hook = await render(() => useGetAssets({ address: OTHER_ACCOUNT, ...filters }));
    await until(() => hook().isSuccess, 'the read');

    expect(jaw.requests).toEqual([
      {
        method: 'wallet_getAssets',
        params: [{ account: OTHER_ACCOUNT, chainFilter: ['0x1'], assetTypeFilter: ['erc20'], assetFilter: undefined }],
      },
    ]);
  });

  it('reads again when the wallet says the assets changed', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useGetAssets());
    await until(() => hook().isSuccess && jaw.listeners() > 0, 'the read and the listener');

    act(() => jaw.emit({ type: 'permissionsChanged' }));
    await settle();
    expect(sent(jaw, 'wallet_getAssets')).toHaveLength(1);

    act(() => jaw.emit({ type: 'assetsChanged' }));
    await until(() => sent(jaw, 'wallet_getAssets').length === 2, 'the read after the change');
  });

  it('reads nothing with no connection and no address, and fails a forced refetch without asking', async () => {
    const hook = await render(() => useGetAssets());
    await settle();
    expect(hook().fetchStatus).toBe('idle');

    const result = await act(async () => await hook().refetch());

    expect((result.error as Error).message).toBe('Address is required when not connected');
    expect(jaw.requests).toEqual([]);
  });

  it('reads nothing with an address but no JAW wallet in the config and no connector given', async () => {
    makeConfig({ withJaw: false });
    const hook = await render(() => useGetAssets({ address: ACCOUNT }));
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    expect(injected.requests).toEqual([]);
  });
});

describe('useCapabilities', () => {
  it('reads the wallet’s capabilities with no connection, through the JAW wallet in the config', async () => {
    const hook = await render(() => useCapabilities());
    await until(() => hook().isSuccess, 'the read');

    expect(hook().data).toBe(CAPABILITIES);
    expect(jaw.requests).toEqual([{ method: 'wallet_getCapabilities', params: [undefined, undefined] }]);
  });

  it('reads the connected account’s capabilities on the chains the app names, and caches them under their key', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useCapabilities({ chainFilter: ['0x1'] }));
    await until(() => hook().isSuccess, 'the read');

    expect(jaw.requests).toEqual([{ method: 'wallet_getCapabilities', params: [ACCOUNT, ['0x1']] }]);
    expect(
      queryClient.getQueryData(
        getCapabilitiesQueryKey({
          address: ACCOUNT,
          chainId: arbitrum.id,
          connector: jaw.connector,
          chainFilter: ['0x1'],
        })
      )
    ).toBe(CAPABILITIES);
  });

  it('reads an address it is given with no connection', async () => {
    const hook = await render(() => useCapabilities({ address: OTHER_ACCOUNT, chainFilter: ['0xa'] }));
    await until(() => hook().isSuccess, 'the read');

    expect(jaw.requests).toEqual([{ method: 'wallet_getCapabilities', params: [OTHER_ACCOUNT, ['0xa']] }]);
  });

  it('reads nothing while the app turns the query off', async () => {
    const hook = await render(() => useCapabilities({ query: { enabled: false } }));
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    expect(jaw.requests).toEqual([]);
  });
});

describe('useSign', () => {
  it('signs with the connected wallet on the chain the app names, in hex, and hands back the signature', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useSign());
    const request = { type: '0x45' as const, data: { message: 'Hello from Base' } };

    act(() => hook().mutate({ chainId: 8453, request }));
    await until(() => hook().isSuccess, 'the signature');

    expect(hook().data).toBe(SIGNATURE);
    expect(jaw.requests).toEqual([
      { method: 'wallet_sign', params: [{ request, address: undefined, chainId: '0x2105' }] },
    ]);
  });

  it('passes the wallet’s refusal through', async () => {
    connect(jaw, ACCOUNT);
    jaw.refused.add('wallet_sign');
    const hook = await render(() => useSign());

    act(() => hook().mutate({ request: { type: '0x45', data: { message: 'Hello' } } }));
    await until(() => hook().isError, 'the refusal');

    expect(hook().error).toMatchObject({ code: 4001 });
  });
});

describe('useGetCallsHistory', () => {
  it('reads the connected account’s history with the app’s paging, and caches it under its key', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useGetCallsHistory({ index: 4, limit: 10, sort: 'asc' }));
    await until(() => hook().isSuccess, 'the read');

    expect(hook().data).toBe(HISTORY);
    expect(jaw.requests).toEqual([
      {
        method: 'wallet_getCallsHistory',
        params: [{ address: ACCOUNT, chainId: undefined, index: 4, limit: 10, sort: 'asc' }],
      },
    ]);
    expect(
      queryClient.getQueryData(
        getCallsHistoryQueryKey({
          address: ACCOUNT,
          chainId: arbitrum.id,
          connector: jaw.connector,
          index: 4,
          limit: 10,
          sort: 'asc',
        })
      )
    ).toBe(HISTORY);
  });

  it('reads an address it is given with no connection, on the chain the app names', async () => {
    const hook = await render(() => useGetCallsHistory({ address: OTHER_ACCOUNT, chainId: mainnet.id }));
    await until(() => hook().isSuccess, 'the read');

    expect(jaw.requests).toEqual([
      {
        method: 'wallet_getCallsHistory',
        params: [{ address: OTHER_ACCOUNT, chainId: mainnet.id, index: undefined, limit: undefined, sort: undefined }],
      },
    ]);
  });

  it('reads nothing with no connection and no address, and fails a forced refetch without asking', async () => {
    const hook = await render(() => useGetCallsHistory());
    await settle();
    expect(hook().fetchStatus).toBe('idle');

    const result = await act(async () => await hook().refetch());

    expect((result.error as Error).message).toBe('Address is required when not connected');
    expect(jaw.requests).toEqual([]);
  });
});

describe('useAddFunds', () => {
  it('opens the connected wallet’s receive screen on the chains the app names, and resolves null', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useAddFunds());

    act(() => hook().mutate({ chains: [8453, 1] }));
    await until(() => hook().isSuccess, 'the screen to close');

    expect(hook().data).toBeNull();
    expect(jaw.requests).toEqual([{ method: 'wallet_addFunds', params: [{ chainId: undefined, chains: [8453, 1] }] }]);
  });

  it('fails with no connection before the wallet is asked anything', async () => {
    const hook = await render(() => useAddFunds());

    act(() => hook().mutate({}));
    await until(() => hook().isError, 'the failure');

    expect(hook().error).toBeInstanceOf(ConnectorNotConnectedError);
    expect(jaw.requests).toEqual([]);
  });
});
