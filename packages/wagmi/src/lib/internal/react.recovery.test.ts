// @vitest-environment jsdom
/**
 * The recovery hooks as an app renders them: useSetupRecovery, useCancelRecovery, useRecovery,
 * useStartRecovery, useRecoveryStatus and useApproveRecovery, inside a real WagmiProvider and a
 * real QueryClient. The wallets are wagmi connectors whose EIP-1193 provider records what it is
 * asked and answers or refuses, so each hook is held to the method and params it sends, the
 * answer it hands back, the refusal it passes through untouched, when it reads at all, the cache
 * entry it fills and the reads it refreshes after a change.
 */
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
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
import type { Address, EIP1193Parameters, Hex } from 'viem';
import {
  type Ceremony,
  type CeremonyApproval,
  type CeremonyChainStatus,
  type CreatedCeremony,
  type PendingRecoveryRequest,
  type RecoveryCancelResult,
  type RecoverySetupResult,
  type RecoveryState,
  RecoverySyncIncompleteError,
  computeRequestId,
  describeRecoveryError,
  serializeError,
} from '@jaw.id/core';

import {
  useApproveRecovery,
  useCancelRecovery,
  useRecovery,
  useRecoveryStatus,
  useSetupRecovery,
  useStartRecovery,
} from './react.js';
import { getRecoveryQueryKey, getRecoveryStatusQueryKey } from './query.js';

const ACCOUNT: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const OTHER_ACCOUNT: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const GUARDIAN: Address = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const SUBJECT: Hex = `0x${'44'.repeat(64)}`;
const SALT: Hex = `0x${'22'.repeat(32)}`;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
const OTHER_REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, `0x${'33'.repeat(32)}`);
const COMMITMENT: Hex = `0x000000000000000000000000${GUARDIAN.slice(2)}`;

/** What the JAW wallet answers each recovery method with. */
const STATE: RecoveryState = {
  chains: [{ chainId: 84_532, status: 'OK', deployed: true, enrolled: true, threshold: 1, recoveries: [] }],
  pending: [],
};
const SETUP: RecoverySetupResult = {
  door: 'relay',
  batchId: `0x${'aa'.repeat(32)}`,
  chains: [{ chainId: 84_532, status: 'PENDING', txHash: null }],
  skipped: [],
};
const CANCEL: RecoveryCancelResult = {
  door: 'relay',
  batchId: `0x${'bb'.repeat(32)}`,
  chains: [{ chainId: 84_532, status: 'PENDING', txHash: null }],
  networks: [
    { chainId: 84_532, status: 'cancel-requested' },
    { chainId: 8453, status: 'skipped', reason: 'not-owner' },
  ],
};
const STARTED: CreatedCeremony = {
  requestId: REQUEST_ID,
  account: ACCOUNT,
  subject: SUBJECT,
  salt: SALT,
  expiry: '2030-01-31T00:00:00.000Z',
};
const CEREMONY: Ceremony = {
  ...STARTED,
  createdAt: '2030-01-01T00:00:00.000Z',
  configChainId: 84_532,
  threshold: 2,
  collected: 1,
  guardians: [],
  chains: [
    { chainId: 84_532, status: 'COLLECTING', executeAt: null, requestTxHash: null, executeTxHash: null, reason: null },
  ],
};
const APPROVAL: CeremonyApproval = { collected: 2, threshold: 2, queued: true };

const ANSWERS: Record<string, unknown> = {
  wallet_getRecovery: STATE,
  wallet_setupRecovery: SETUP,
  wallet_cancelRecovery: CANCEL,
  wallet_startRecovery: STARTED,
  wallet_getRecoveryStatus: CEREMONY,
  wallet_approveRecovery: APPROVAL,
};

/**
 * What JAWProvider rejects with for a recovery backend refusal: the numeric code a JSON-RPC caller
 * matches on, and what a screen reads as `data`.
 */
const REFUSAL = {
  code: -32005,
  message: 'The recovery backend refused APPROVE_CEREMONY: quota_exceeded: account (HTTP 429)',
  data: { code: 'quota_exceeded', status: 429, detail: 'account', retry: { kind: 'later' }, stored: false },
};

/** What a wallet refuses the methods in its `refused` set with: REFUSAL unless a test says otherwise. */
let refusal: unknown = REFUSAL;

/** Answers a test gives in place of ANSWERS, worked out each time the method is asked. */
let answering: Partial<Record<string, () => unknown>> = {};

/** A refusal whose data says whether the change was kept: true, or null when it cannot be told. */
const refusalKept = (stored: boolean | null) => ({
  code: -32603,
  message: 'The recovery backend did not answer in time',
  data: { code: 'timeout', status: null, detail: null, retry: { kind: 'soon', afterMs: 2_000 }, stored },
});

/** A wallet: a wagmi connector whose provider records each request and answers it, or refuses some. */
type Wallet = { connector: Connector; requests: EIP1193Parameters[]; refused: Set<string> };

function walletConnector(id: string, address: Address) {
  const requests: EIP1193Parameters[] = [];
  const refused = new Set<string>();
  const connectorFn = createConnector(
    () =>
      ({
        id,
        name: id,
        type: id,
        getAccounts: async () => [address],
        getChainId: async () => arbitrum.id,
        getProvider: async () => ({
          request: async (args: EIP1193Parameters) => {
            requests.push(args);
            if (refused.has(args.method)) throw refusal;
            const answer = answering[args.method];
            if (answer) return answer();
            if (!(args.method in ANSWERS)) throw new Error(`unexpected ${args.method}`);
            return ANSWERS[args.method];
          },
        }),
      }) as never
  );
  return { connectorFn, requests, refused };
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
  const injectedWallet = walletConnector('injected', GUARDIAN);
  config = createConfig({
    chains: [mainnet, arbitrum],
    connectors: withJaw ? [jawWallet.connectorFn, injectedWallet.connectorFn] : [injectedWallet.connectorFn],
    transports: { [mainnet.id]: http(), [arbitrum.id]: http() },
    multiInjectedProviderDiscovery: false,
    storage: null,
  });
  const injectedConnector = config.connectors.find((c) => c.id === 'injected') as Connector;
  injected = { connector: injectedConnector, requests: injectedWallet.requests, refused: injectedWallet.refused };
  const jawConnector = config.connectors.find((c) => c.id === 'jaw') as Connector;
  jaw = { connector: jawConnector, requests: jawWallet.requests, refused: jawWallet.refused };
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

const methods = (wallet: Wallet) => wallet.requests.map((request) => request.method);
const sent = (wallet: Wallet, method: string) => wallet.requests.filter((request) => request.method === method);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  refusal = REFUSAL;
  answering = {};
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

describe('useSetupRecovery', () => {
  it('sends the config to the connected wallet and hands back its answer', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useSetupRecovery());
    const recoveries = [{ commitment: COMMITMENT, delay: 172_800 }];
    const capabilities = { paymasterService: { url: 'https://pm.example' } };

    act(() => hook().mutate({ recoveries, threshold: 1, capabilities }));
    await until(() => hook().isSuccess, 'the setup to land');

    expect(hook().data).toBe(SETUP);
    expect(jaw.requests).toEqual([
      { method: 'wallet_setupRecovery', params: [{ recoveries, threshold: 1, capabilities }] },
    ]);
    expect(injected.requests).toEqual([]);
  });

  it('sends to the connector it is given', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useSetupRecovery());

    act(() =>
      hook().mutate({
        connector: injected.connector,
        recoveries: [{ commitment: COMMITMENT, delay: 60 }],
        threshold: 1,
      })
    );
    await until(() => hook().isSuccess, 'the setup to land');

    expect(methods(injected)).toEqual(['wallet_setupRecovery']);
    expect(jaw.requests).toEqual([]);
  });

  it('passes the wallet’s refusal through with its code and data', async () => {
    connect(jaw, ACCOUNT);
    jaw.refused.add('wallet_setupRecovery');
    const hook = await render(() => useSetupRecovery());

    act(() => hook().mutate({ recoveries: [{ commitment: COMMITMENT, delay: 60 }], threshold: 1 }));
    await until(() => hook().isError, 'the refusal');

    expect(hook().error).toBe(REFUSAL);
    expect(describeRecoveryError(hook().error)).toMatchObject({ kind: 'daily-limit', bucket: 'account' });
  });

  it('fails with no connection before the wallet is asked anything', async () => {
    const hook = await render(() => useSetupRecovery());

    act(() => hook().mutate({ recoveries: [{ commitment: COMMITMENT, delay: 60 }], threshold: 1 }));
    await until(() => hook().isError, 'the failure');

    expect(hook().error).toBeInstanceOf(ConnectorNotConnectedError);
    expect(jaw.requests).toEqual([]);
  });

  it('reads the account’s recovery state again once the setup lands, and still runs the app’s onSuccess', async () => {
    connect(jaw, ACCOUNT);
    const landed: unknown[] = [];
    const hook = await render(() => ({
      recovery: useRecovery(),
      setup: useSetupRecovery({ mutation: { onSuccess: (data) => void landed.push(data) } }),
    }));
    await until(() => hook().recovery.isSuccess, 'the first read');
    expect(sent(jaw, 'wallet_getRecovery')).toHaveLength(1);

    act(() => hook().setup.mutate({ recoveries: [{ commitment: COMMITMENT, delay: 60 }], threshold: 1 }));
    await until(() => sent(jaw, 'wallet_getRecovery').length === 2, 'the read after the setup');

    expect(methods(jaw)).toEqual(['wallet_getRecovery', 'wallet_setupRecovery', 'wallet_getRecovery']);
    expect(landed).toEqual([SETUP]);
  });

  it('leaves the state alone when the setup is refused', async () => {
    connect(jaw, ACCOUNT);
    jaw.refused.add('wallet_setupRecovery');
    const hook = await render(() => ({ recovery: useRecovery(), setup: useSetupRecovery() }));
    await until(() => hook().recovery.isSuccess, 'the first read');

    act(() => hook().setup.mutate({ recoveries: [{ commitment: COMMITMENT, delay: 60 }], threshold: 1 }));
    await until(() => hook().setup.isError, 'the refusal');
    await settle();

    expect(sent(jaw, 'wallet_getRecovery')).toHaveLength(1);
  });
});

describe('useCancelRecovery', () => {
  it('sends the request id and capabilities to the connected wallet and hands back its answer', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useCancelRecovery());
    const capabilities = { paymasterService: { url: 'https://pm.example' } };

    act(() => hook().mutate({ requestId: REQUEST_ID, capabilities }));
    await until(() => hook().isSuccess, 'the cancel to land');

    expect(hook().data).toBe(CANCEL);
    expect(jaw.requests).toEqual([
      { method: 'wallet_cancelRecovery', params: [{ requestId: REQUEST_ID, capabilities }] },
    ]);
  });

  it('hands back every network of the request as the wallet reports it, typed as a cancel outcome', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useCancelRecovery());

    act(() => hook().mutate({ requestId: REQUEST_ID }));
    await until(() => hook().isSuccess, 'the cancel to land');

    expectTypeOf(hook().data).toEqualTypeOf<RecoveryCancelResult | undefined>();
    expect(hook().data?.networks).toEqual([
      { chainId: 84_532, status: 'cancel-requested' },
      { chainId: 8453, status: 'skipped', reason: 'not-owner' },
    ]);
  });

  it('passes the wallet’s refusal through with its code and data', async () => {
    connect(jaw, ACCOUNT);
    jaw.refused.add('wallet_cancelRecovery');
    const hook = await render(() => useCancelRecovery());

    act(() => hook().mutate({ requestId: REQUEST_ID }));
    await until(() => hook().isError, 'the refusal');

    expect(hook().error).toBe(REFUSAL);
  });

  it('fails with no connection before the wallet is asked anything', async () => {
    const hook = await render(() => useCancelRecovery());

    act(() => hook().mutate({ requestId: REQUEST_ID }));
    await until(() => hook().isError, 'the failure');

    expect(hook().error).toBeInstanceOf(ConnectorNotConnectedError);
    expect(jaw.requests).toEqual([]);
  });

  it('reads the account’s recovery state again once the cancel lands, and still runs the app’s onSuccess', async () => {
    connect(jaw, ACCOUNT);
    const landed: unknown[] = [];
    const hook = await render(() => ({
      recovery: useRecovery(),
      cancel: useCancelRecovery({ mutation: { onSuccess: (data) => void landed.push(data) } }),
    }));
    await until(() => hook().recovery.isSuccess, 'the first read');

    act(() => hook().cancel.mutate({ requestId: REQUEST_ID }));
    await until(() => sent(jaw, 'wallet_getRecovery').length === 2, 'the read after the cancel');

    expect(methods(jaw)).toEqual(['wallet_getRecovery', 'wallet_cancelRecovery', 'wallet_getRecovery']);
    expect(landed).toEqual([CANCEL]);
  });
});

describe('useRecovery', () => {
  it('reads the connected account from the connected wallet and caches it under its query key', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useRecovery());
    await until(() => hook().isSuccess, 'the read');

    expect(hook().data).toBe(STATE);
    expect(jaw.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] }]);
    expect(queryClient.getQueryData(getRecoveryQueryKey({ address: ACCOUNT, connector: jaw.connector }))).toBe(STATE);
  });

  it('reads an address it is given with no connection, through the JAW wallet in the config', async () => {
    const hook = await render(() => useRecovery({ address: OTHER_ACCOUNT }));
    await until(() => hook().isSuccess, 'the read');

    expect(hook().data).toBe(STATE);
    expect(jaw.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: OTHER_ACCOUNT }] }]);
    expect(injected.requests).toEqual([]);
  });

  // wallet_getRecovery reads whichever account it is given, and with no connection this hook
  // reads the address it is given. Connected as another account, it reads that address the same way.
  it('reads an address it is given while another account is connected', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useRecovery({ address: OTHER_ACCOUNT }));
    await until(() => hook().isSuccess || hook().isError, 'the read');

    expect(hook().error).toBeNull();
    expect(hook().data).toBe(STATE);
    expect(jaw.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: OTHER_ACCOUNT }] }]);
  });

  // Only the JAW wallet serves wallet_getRecovery: another connected wallet is never asked it.
  it('reads an address it is given through the JAW wallet in the config while another wallet is connected', async () => {
    connect(injected, GUARDIAN);
    const hook = await render(() => useRecovery({ address: ACCOUNT }));
    await until(() => hook().isSuccess || hook().isError, 'the read');

    expect(hook().error).toBeNull();
    expect(jaw.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] }]);
    expect(injected.requests).toEqual([]);
    expect(queryClient.getQueryData(getRecoveryQueryKey({ address: ACCOUNT, connector: jaw.connector }))).toBe(STATE);
  });

  it('reads the account another connected wallet holds through the JAW wallet in the config', async () => {
    connect(injected, GUARDIAN);
    const hook = await render(() => useRecovery());
    await until(() => hook().isSuccess || hook().isError, 'the read');

    expect(jaw.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: GUARDIAN }] }]);
    expect(injected.requests).toEqual([]);
  });

  it('stays off with another wallet connected and no JAW wallet in the config, and a forced read says why', async () => {
    makeConfig({ withJaw: false });
    connect(injected, GUARDIAN);
    const hook = await render(() => useRecovery());
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    const result = await act(async () => await hook().refetch());
    expect((result.error as Error).message).toBe('No JAW connector in the wagmi config');
    expect(injected.requests).toEqual([]);
  });

  it('reads nothing while the app turns the query off with a function', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useRecovery({ query: { enabled: () => false } }));
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    expect(jaw.requests).toEqual([]);
  });

  it('reads when the app turns the query on with a function', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useRecovery({ query: { enabled: () => true } }));
    await until(() => hook().isSuccess, 'the read');

    expect(methods(jaw)).toEqual(['wallet_getRecovery']);
  });

  it('reads through the connector it is given', async () => {
    const hook = await render(() => useRecovery({ address: ACCOUNT, connector: injected.connector }));
    await until(() => hook().isSuccess, 'the read');

    expect(injected.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] }]);
    expect(jaw.requests).toEqual([]);
  });

  it('reads the connected account while the connection is restored', async () => {
    connect(jaw, ACCOUNT);
    config.setState((x) => ({ ...x, status: 'reconnecting' }));
    const hook = await render(() => useRecovery());
    await until(() => hook().isSuccess, 'the read');

    expect(jaw.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] }]);
  });

  it('reads nothing with no connection and no address', async () => {
    const hook = await render(() => useRecovery());
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    expect(hook().data).toBeUndefined();
    expect(jaw.requests).toEqual([]);
  });

  it('fails a refetch the app forces with no connection and no address, without asking the wallet', async () => {
    const hook = await render(() => useRecovery());

    const result = await act(async () => await hook().refetch());

    expect(result.isError).toBe(true);
    expect((result.error as Error).message).toBe('Address is required when not connected');
    expect(jaw.requests).toEqual([]);
  });

  it('reads nothing with an address but no JAW wallet in the config and no connector given', async () => {
    makeConfig({ withJaw: false });
    const hook = await render(() => useRecovery({ address: ACCOUNT }));
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    expect(injected.requests).toEqual([]);
  });

  it('reads nothing while the app turns the query off', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useRecovery({ query: { enabled: false } }));
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    expect(jaw.requests).toEqual([]);
  });

  it('hands the app’s select the wallet’s answer', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useRecovery({ query: { select: (state) => state.chains.length } }));
    await until(() => hook().isSuccess, 'the read');

    expect(hook().data).toBe(1);
  });

  it('does not read again when the connection switches chains', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => useRecovery());
    await until(() => hook().isSuccess, 'the read');

    await act(async () => connect(jaw, ACCOUNT, mainnet.id));
    await settle();

    expect(sent(jaw, 'wallet_getRecovery')).toHaveLength(1);
  });

  it('passes the connected wallet’s refusal through with its code and data', async () => {
    connect(jaw, ACCOUNT);
    jaw.refused.add('wallet_getRecovery');
    const hook = await render(() => useRecovery());
    await until(() => hook().isError, 'the refusal');

    expect(hook().error).toBe(REFUSAL);
    expect(describeRecoveryError(hook().error)).toMatchObject({ kind: 'daily-limit', bucket: 'account' });
  });

  it('passes the JAW wallet’s refusal through with no connection', async () => {
    jaw.refused.add('wallet_getRecovery');
    const hook = await render(() => useRecovery({ address: ACCOUNT }));
    await until(() => hook().isError, 'the refusal');

    expect(hook().error).toBe(REFUSAL);
  });
});

describe('useStartRecovery', () => {
  it('asks the JAW wallet with no connection and hands back the request it opened', async () => {
    const hook = await render(() => useStartRecovery());

    act(() => hook().mutate({ account: ACCOUNT }));
    await until(() => hook().isSuccess, 'the start');

    expect(hook().data).toBe(STARTED);
    expect(jaw.requests).toEqual([{ method: 'wallet_startRecovery', params: [{ account: ACCOUNT }] }]);
  });

  it('lets the JAW wallet ask which account when the app does not know it', async () => {
    const hook = await render(() => useStartRecovery());

    act(() => hook().mutate({}));
    await until(() => hook().isSuccess, 'the start');

    expect(jaw.requests).toEqual([{ method: 'wallet_startRecovery', params: [{ account: undefined }] }]);
  });

  it('asks the JAW wallet even while another wallet is connected', async () => {
    connect(injected, GUARDIAN);
    const hook = await render(() => useStartRecovery());

    act(() => hook().mutate({ account: ACCOUNT }));
    await until(() => hook().isSuccess, 'the start');

    expect(methods(jaw)).toEqual(['wallet_startRecovery']);
    expect(injected.requests).toEqual([]);
  });

  it('passes the JAW wallet’s refusal through with its code and data', async () => {
    jaw.refused.add('wallet_startRecovery');
    const hook = await render(() => useStartRecovery());

    act(() => hook().mutate({ account: ACCOUNT }));
    await until(() => hook().isError, 'the refusal');

    expect(hook().error).toBe(REFUSAL);
  });

  it('fails when the config holds no JAW wallet', async () => {
    makeConfig({ withJaw: false });
    const hook = await render(() => useStartRecovery());

    act(() => hook().mutate({ account: ACCOUNT }));
    await until(() => hook().isError, 'the failure');

    expect((hook().error as Error).message).toBe('No JAW connector in the wagmi config');
    expect(injected.requests).toEqual([]);
  });

  it('reads the account’s recovery state again once the request is open, and still runs the app’s onSuccess', async () => {
    const landed: unknown[] = [];
    const hook = await render(() => ({
      recovery: useRecovery({ address: ACCOUNT }),
      start: useStartRecovery({ mutation: { onSuccess: (data) => void landed.push(data) } }),
    }));
    await until(() => hook().recovery.isSuccess, 'the first read');

    act(() => hook().start.mutate({ account: ACCOUNT }));
    await until(() => sent(jaw, 'wallet_getRecovery').length === 2, 'the read after the start');

    expect(methods(jaw)).toEqual(['wallet_getRecovery', 'wallet_startRecovery', 'wallet_getRecovery']);
    expect(landed).toEqual([STARTED]);
  });
});

describe('useRecoveryStatus', () => {
  it('reads nothing until there is a request id', async () => {
    const hook = await render(() => useRecoveryStatus());
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    expect(jaw.requests).toEqual([]);
  });

  it('reads the request from the JAW wallet with no connection and caches it under its query key', async () => {
    const hook = await render(() => useRecoveryStatus({ requestId: REQUEST_ID }));
    await until(() => hook().isSuccess, 'the read');

    expect(hook().data).toBe(CEREMONY);
    expect(jaw.requests).toEqual([{ method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] }]);
    expect(queryClient.getQueryData(getRecoveryStatusQueryKey({ requestId: REQUEST_ID }))).toBe(CEREMONY);
  });

  it('reads from the JAW wallet even while another wallet is connected', async () => {
    connect(injected, GUARDIAN);
    const hook = await render(() => useRecoveryStatus({ requestId: REQUEST_ID }));
    await until(() => hook().isSuccess, 'the read');

    expect(methods(jaw)).toEqual(['wallet_getRecoveryStatus']);
    expect(injected.requests).toEqual([]);
  });

  // The request id names the request, so the read takes no account: any account may be connected.
  it('reads a request of another account while the JAW wallet is connected as someone else', async () => {
    connect(jaw, OTHER_ACCOUNT);
    const hook = await render(() => useRecoveryStatus({ requestId: REQUEST_ID }));
    await until(() => hook().isSuccess || hook().isError, 'the read');

    expect(hook().error).toBeNull();
    expect(hook().data).toBe(CEREMONY);
    expect(jaw.requests).toEqual([{ method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] }]);
  });

  it('reads through the connector it is given', async () => {
    const hook = await render(() => useRecoveryStatus({ requestId: REQUEST_ID, connector: injected.connector }));
    await until(() => hook().isSuccess, 'the read');

    expect(injected.requests).toEqual([{ method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] }]);
    expect(jaw.requests).toEqual([]);
  });

  it('reads nothing while the app turns the query off', async () => {
    const hook = await render(() => useRecoveryStatus({ requestId: REQUEST_ID, query: { enabled: false } }));
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    expect(jaw.requests).toEqual([]);
  });

  it('reads nothing while the app turns the query off with a function', async () => {
    const hook = await render(() => useRecoveryStatus({ requestId: REQUEST_ID, query: { enabled: () => false } }));
    await settle();

    expect(hook().fetchStatus).toBe('idle');
    expect(jaw.requests).toEqual([]);
  });

  it('follows the request live when the app sets a refetch interval', async () => {
    const hook = await render(() => useRecoveryStatus({ requestId: REQUEST_ID, query: { refetchInterval: 10 } }));
    await until(() => sent(jaw, 'wallet_getRecoveryStatus').length >= 3, 'the reads that follow');

    expect(hook().data).toBe(CEREMONY);
  });

  it('reads through the JAW wallet of the config it is given', async () => {
    const outer = { config, jaw };
    makeConfig();
    const given = { config, jaw };
    config = outer.config;
    const hook = await render(() => useRecoveryStatus({ requestId: REQUEST_ID, config: given.config }));
    await until(() => hook().isSuccess, 'the read');

    expect(given.jaw.requests).toEqual([{ method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] }]);
    expect(outer.jaw.requests).toEqual([]);
  });

  it('passes the JAW wallet’s refusal through with its code and data', async () => {
    jaw.refused.add('wallet_getRecoveryStatus');
    const hook = await render(() => useRecoveryStatus({ requestId: REQUEST_ID }));
    await until(() => hook().isError, 'the refusal');

    expect(hook().error).toBe(REFUSAL);
    expect(describeRecoveryError(hook().error)).toMatchObject({ kind: 'daily-limit', bucket: 'account' });
  });
});

describe('useApproveRecovery', () => {
  it('asks the JAW wallet with only the request id and hands back the approval', async () => {
    const hook = await render(() => useApproveRecovery());

    // The key is for approving with another wallet; the JAW wallet uses its own.
    act(() => hook().mutate({ requestId: REQUEST_ID, apiKey: 'app-api-key' }));
    await until(() => hook().isSuccess, 'the approval');

    expect(hook().data).toBe(APPROVAL);
    expect(jaw.requests).toEqual([{ method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] }]);
  });

  it('asks the JAW connector it is given even while another wallet is connected', async () => {
    connect(injected, GUARDIAN);
    const hook = await render(() => useApproveRecovery());

    act(() => hook().mutate({ requestId: REQUEST_ID, connector: jaw.connector }));
    await until(() => hook().isSuccess, 'the approval');

    expect(methods(jaw)).toEqual(['wallet_approveRecovery']);
    expect(injected.requests).toEqual([]);
  });

  it('refuses another connected wallet with no api key before anything is signed', async () => {
    connect(injected, GUARDIAN);
    const hook = await render(() => useApproveRecovery());

    act(() => hook().mutate({ requestId: REQUEST_ID }));
    await until(() => hook().isError, 'the failure');

    expect((hook().error as Error).message).toBe(
      'approveRecovery: apiKey is required to approve with a wallet other than JAW'
    );
    expect(injected.requests).toEqual([]);
    expect(jaw.requests).toEqual([]);
  });

  it('passes the JAW wallet’s refusal through with its code and data', async () => {
    jaw.refused.add('wallet_approveRecovery');
    const hook = await render(() => useApproveRecovery());

    act(() => hook().mutate({ requestId: REQUEST_ID }));
    await until(() => hook().isError, 'the refusal');

    expect(hook().error).toBe(REFUSAL);
    expect(describeRecoveryError(hook().error)).toMatchObject({ kind: 'daily-limit', bucket: 'account' });
  });

  it('reads that request’s status and the account’s recovery state again once approved, and no other request', async () => {
    const approved: unknown[] = [];
    const hook = await render(() => ({
      recovery: useRecovery({ address: ACCOUNT }),
      status: useRecoveryStatus({ requestId: REQUEST_ID }),
      other: useRecoveryStatus({ requestId: OTHER_REQUEST_ID }),
      approve: useApproveRecovery({
        mutation: { onSuccess: (data, variables) => void approved.push([data, variables]) },
      }),
    }));
    await until(
      () => hook().recovery.isSuccess && hook().status.isSuccess && hook().other.isSuccess,
      'the first reads'
    );
    const statusReads = (requestId: Hex) =>
      sent(jaw, 'wallet_getRecoveryStatus').filter(
        (request) => (request.params as [{ requestId: Hex }])[0].requestId === requestId
      );
    expect(statusReads(REQUEST_ID)).toHaveLength(1);
    expect(statusReads(OTHER_REQUEST_ID)).toHaveLength(1);

    act(() => hook().approve.mutate({ requestId: REQUEST_ID }));
    await until(
      () => statusReads(REQUEST_ID).length === 2 && sent(jaw, 'wallet_getRecovery').length === 2,
      'the reads after the approval'
    );
    await settle();

    expect(statusReads(OTHER_REQUEST_ID)).toHaveLength(1);
    expect(approved).toEqual([[APPROVAL, { requestId: REQUEST_ID }]]);
  });
});

describe('a recovery change whose failure says it may have landed', () => {
  it.each([
    ['was kept', true],
    ['cannot tell whether it was kept', null],
  ] as const)('reads the recovery state again when a setup fails saying it %s', async (_, stored) => {
    connect(jaw, ACCOUNT);
    jaw.refused.add('wallet_setupRecovery');
    refusal = refusalKept(stored);
    const hook = await render(() => ({ recovery: useRecovery(), setup: useSetupRecovery() }));
    await until(() => hook().recovery.isSuccess, 'the first read');

    act(() => hook().setup.mutate({ recoveries: [{ commitment: COMMITMENT, delay: 60 }], threshold: 1 }));
    await until(() => sent(jaw, 'wallet_getRecovery').length === 2, 'the read after the failure');

    expect(hook().setup.error).toBe(refusal);
  });

  it('reads the recovery state again when a repair stops on a declined signature after relaying a batch', async () => {
    connect(jaw, ACCOUNT);
    jaw.refused.add('wallet_setupRecovery');
    // What JAWProvider rejects with when the user declines the second group's signature: the
    // repair's error, serialized as JSON-RPC, its first group already relayed.
    const declined = Object.assign(new Error('User rejected the request'), { code: 4001 });
    const stopped = new RecoverySyncIncompleteError(
      [{ batchId: SETUP.batchId as Hex, chainIds: [84_532], chains: SETUP.chains }],
      declined
    );
    refusal = JSON.parse(JSON.stringify(serializeError(stopped)));
    const failed: unknown[] = [];
    const hook = await render(() => ({
      recovery: useRecovery(),
      setup: useSetupRecovery({ mutation: { onError: (error) => void failed.push(error) } }),
    }));
    await until(() => hook().recovery.isSuccess, 'the first read');

    act(() => hook().setup.mutate({ recoveries: [{ commitment: COMMITMENT, delay: 60 }], threshold: 1 }));
    await until(() => sent(jaw, 'wallet_getRecovery').length === 2, 'the read after the failure');

    expect(hook().setup.error).toMatchObject({ code: 4001, data: { name: 'RecoverySyncIncompleteError' } });
    expect(failed).toEqual([refusal]);
  });

  it('reads the request’s status and the recovery state again when a cancel fails saying it cannot tell', async () => {
    connect(jaw, ACCOUNT);
    jaw.refused.add('wallet_cancelRecovery');
    refusal = refusalKept(null);
    const hook = await render(() => ({
      recovery: useRecovery(),
      status: useRecoveryStatus({ requestId: REQUEST_ID }),
      cancel: useCancelRecovery(),
    }));
    await until(() => hook().recovery.isSuccess && hook().status.isSuccess, 'the first reads');

    act(() => hook().cancel.mutate({ requestId: REQUEST_ID }));
    await until(
      () => sent(jaw, 'wallet_getRecovery').length === 2 && sent(jaw, 'wallet_getRecoveryStatus').length === 2,
      'the reads after the failure'
    );
  });

  it('reads the request’s status and the recovery state again when an approval fails saying it was kept', async () => {
    jaw.refused.add('wallet_approveRecovery');
    refusal = refusalKept(true);
    const hook = await render(() => ({
      recovery: useRecovery({ address: ACCOUNT }),
      status: useRecoveryStatus({ requestId: REQUEST_ID }),
      approve: useApproveRecovery(),
    }));
    await until(() => hook().recovery.isSuccess && hook().status.isSuccess, 'the first reads');

    act(() => hook().approve.mutate({ requestId: REQUEST_ID }));
    await until(
      () => sent(jaw, 'wallet_getRecovery').length === 2 && sent(jaw, 'wallet_getRecoveryStatus').length === 2,
      'the reads after the failure'
    );
  });

  it('reads the recovery state again when a start fails with the request open and its passkey not linked', async () => {
    jaw.refused.add('wallet_startRecovery');
    refusal = {
      code: -32603,
      message: 'Recovery request is open, but the new passkey could not be linked',
      data: {
        name: 'RecoveryPasskeyNotLinkedError',
        requestId: REQUEST_ID,
        account: ACCOUNT,
        credentialId: 'cred-2',
        publicKey: SUBJECT,
        cause: null,
      },
    };
    const hook = await render(() => ({ recovery: useRecovery({ address: ACCOUNT }), start: useStartRecovery() }));
    await until(() => hook().recovery.isSuccess, 'the first read');

    act(() => hook().start.mutate({ account: ACCOUNT }));
    await until(() => sent(jaw, 'wallet_getRecovery').length === 2, 'the read after the failure');
  });

  it('runs the app’s own onError, and reads nothing again, when the failure says nothing was kept', async () => {
    connect(jaw, ACCOUNT);
    jaw.refused.add('wallet_setupRecovery');
    const failed: unknown[] = [];
    const hook = await render(() => ({
      recovery: useRecovery(),
      setup: useSetupRecovery({ mutation: { onError: (error) => void failed.push(error) } }),
    }));
    await until(() => hook().recovery.isSuccess, 'the first read');

    act(() => hook().setup.mutate({ recoveries: [{ commitment: COMMITMENT, delay: 60 }], threshold: 1 }));
    await until(() => hook().setup.isError, 'the refusal');
    await settle();

    expect(failed).toEqual([REFUSAL]);
    expect(sent(jaw, 'wallet_getRecovery')).toHaveLength(1);
  });
});

describe('useCancelRecovery and the request’s status', () => {
  it('reads that request’s status again once the cancel lands, and no other request’s', async () => {
    connect(jaw, ACCOUNT);
    const hook = await render(() => ({
      status: useRecoveryStatus({ requestId: REQUEST_ID }),
      other: useRecoveryStatus({ requestId: OTHER_REQUEST_ID }),
      cancel: useCancelRecovery(),
    }));
    await until(() => hook().status.isSuccess && hook().other.isSuccess, 'the first reads');
    const statusReads = (requestId: Hex) =>
      sent(jaw, 'wallet_getRecoveryStatus').filter(
        (request) => (request.params as [{ requestId: Hex }])[0].requestId === requestId
      );

    act(() => hook().cancel.mutate({ requestId: REQUEST_ID }));
    await until(() => statusReads(REQUEST_ID).length === 2, 'the read after the cancel');
    await settle();

    expect(statusReads(OTHER_REQUEST_ID)).toHaveLength(1);
  });
});

describe('a recovery change that lands after the wallet answers', () => {
  /** How long a relayed cancel took to land after the wallet answered, in a run against the real backend. */
  const LANDS_AFTER_MS = 3_800;
  /** How long an app that does nothing itself waits, at most, to see a landed change. */
  const SHOWN_WITHIN_MS = 10_000;
  const EXECUTE_AT = '2030-01-03T00:00:00.000Z';

  /** CEREMONY with its one network in `status`. */
  const ceremonyAt = (status: CeremonyChainStatus, executeAt: string | null = null): Ceremony => ({
    ...CEREMONY,
    collected: 2,
    chains: [{ ...CEREMONY.chains[0], status, executeAt }],
  });
  /** The request as wallet_getRecovery lists it in `pending`, its one network in `status`. */
  const openAt = (status: CeremonyChainStatus, executeAt: string | null = null): PendingRecoveryRequest => ({
    requestId: REQUEST_ID,
    account: ACCOUNT,
    subject: SUBJECT,
    expiry: STARTED.expiry,
    createdAt: CEREMONY.createdAt,
    chains: [{ ...CEREMONY.chains[0], status, executeAt }],
    onChain: [{ chainId: 84_532, pending: executeAt !== null, executeAt }],
  });
  const OPEN = openAt('REQUESTED', EXECUTE_AT);
  const UPDATED: RecoveryState = {
    chains: [{ chainId: 84_532, status: 'OK', deployed: true, enrolled: true, threshold: 2, recoveries: [] }],
    pending: [],
  };

  /** When the change the wallet answered lands: unset until the wallet answers it. */
  let landsAt: number | undefined;
  /** Before the wallet answers, after it answered, and once the change landed. */
  const stage = <T>(before: T, answered: T, landed: T): T =>
    landsAt === undefined ? before : Date.now() < landsAt ? answered : landed;
  /** The wallet's answer to a change, which lands LANDS_AFTER_MS after it. */
  const answerThenLand = (answer: unknown) => () => {
    landsAt = Date.now() + LANDS_AFTER_MS;
    return answer;
  };

  /** Moves the clock on by `ms`, letting the hooks run on the way. */
  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  /** Lets the hooks run on the clock until `check` holds. */
  async function advanceUntil(check: () => boolean, what: string) {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await advance(5);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  /** Renders `use` in a tree of its own, as a dialog an app closes, under the same providers. */
  async function renderApart<T>(use: () => T) {
    const seen: { result?: T } = {};
    function Probe() {
      seen.result = use();
      return null;
    }
    const element = document.createElement('div');
    document.body.appendChild(element);
    const apart = createRoot(element);
    const tree = createElement(
      WagmiProvider,
      { config, reconnectOnMount: false },
      createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
    );
    await act(async () => apart.render(tree as never));
    return {
      read: () => {
        if (!seen.result) throw new Error('the hook never rendered');
        return seen.result;
      },
      unmount: () => {
        act(() => apart.unmount());
        element.remove();
      },
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    landsAt = undefined;
  });

  afterEach(() => {
    // Unmounted while the clock is still fake, so what the hooks set on it is cleared there.
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it('takes a cancelled request out of pending and shows it cancelled once the cancel lands, with nothing done by the app', async () => {
    connect(jaw, ACCOUNT);
    answering = {
      wallet_cancelRecovery: answerThenLand(CANCEL),
      wallet_getRecovery: () => stage({ ...STATE, pending: [OPEN] }, { ...STATE, pending: [OPEN] }, STATE),
      wallet_getRecoveryStatus: () =>
        stage(ceremonyAt('REQUESTED', EXECUTE_AT), ceremonyAt('REQUESTED', EXECUTE_AT), ceremonyAt('CANCELLED')),
    };
    const hook = await render(() => ({
      recovery: useRecovery(),
      status: useRecoveryStatus({ requestId: REQUEST_ID }),
      cancel: useCancelRecovery(),
    }));
    await advanceUntil(() => hook().recovery.isSuccess && hook().status.isSuccess, 'the first reads');
    // Read before the change, as a screen that shows it does: a hook's result renders again only
    // for what was read from it.
    expect(hook().recovery.data?.pending).toEqual([OPEN]);
    expect(hook().status.data?.chains.map((chain) => chain.status)).toEqual(['REQUESTED']);

    act(() => hook().cancel.mutate({ requestId: REQUEST_ID }));
    await advanceUntil(() => hook().cancel.isSuccess, 'the cancel to be sent');
    await advance(SHOWN_WITHIN_MS);

    expect(hook().recovery.data?.pending).toEqual([]);
    expect(hook().status.data?.chains.map((chain) => chain.status)).toEqual(['CANCELLED']);
  });

  it('takes a cancelled request out of pending once it lands after a failure that cannot tell whether the cancel was kept', async () => {
    connect(jaw, ACCOUNT);
    answering = {
      wallet_cancelRecovery: () => {
        landsAt = Date.now() + LANDS_AFTER_MS;
        throw refusalKept(null);
      },
      wallet_getRecovery: () => stage({ ...STATE, pending: [OPEN] }, { ...STATE, pending: [OPEN] }, STATE),
    };
    const hook = await render(() => ({ recovery: useRecovery(), cancel: useCancelRecovery() }));
    await advanceUntil(() => hook().recovery.isSuccess, 'the first read');
    expect(hook().recovery.data?.pending).toEqual([OPEN]);

    act(() => hook().cancel.mutate({ requestId: REQUEST_ID }));
    await advanceUntil(() => hook().cancel.isError, 'the failure');
    await advance(SHOWN_WITHIN_MS);

    expect(hook().recovery.data?.pending).toEqual([]);
  });

  it('stops reading again within minutes when the cancel never lands', async () => {
    connect(jaw, ACCOUNT);
    answering = { wallet_getRecovery: () => ({ ...STATE, pending: [OPEN] }) };
    const hook = await render(() => ({
      recovery: useRecovery(),
      status: useRecoveryStatus({ requestId: REQUEST_ID }),
      cancel: useCancelRecovery(),
    }));
    await advanceUntil(() => hook().recovery.isSuccess && hook().status.isSuccess, 'the first reads');

    act(() => hook().cancel.mutate({ requestId: REQUEST_ID }));
    await advanceUntil(() => hook().cancel.isSuccess, 'the cancel to be sent');
    await advance(5 * 60_000);
    const reads = jaw.requests.length;
    await advance(60 * 60_000);

    expect(jaw.requests).toHaveLength(reads);
    expect(hook().recovery.data?.pending).toEqual([OPEN]);
  });

  it('reads nothing more once the component that cancelled unmounts, though the state is still on screen', async () => {
    connect(jaw, ACCOUNT);
    answering = { wallet_getRecovery: () => ({ ...STATE, pending: [OPEN] }) };
    const shown = await render(() => ({
      recovery: useRecovery(),
      status: useRecoveryStatus({ requestId: REQUEST_ID }),
    }));
    const dialog = await renderApart(() => useCancelRecovery());
    await advanceUntil(() => shown().recovery.isSuccess && shown().status.isSuccess, 'the first reads');

    act(() => dialog.read().mutate({ requestId: REQUEST_ID }));
    await advanceUntil(() => dialog.read().isSuccess, 'the cancel to be sent');
    await advanceUntil(() => sent(jaw, 'wallet_getRecovery').length === 2, 'the read at the answer');
    dialog.unmount();
    const reads = jaw.requests.length;
    await advance(5 * 60_000);

    expect(jaw.requests).toHaveLength(reads);
  });

  it('reads nothing later for a cancel answered once the component that sent it unmounted', async () => {
    connect(jaw, ACCOUNT);
    let answer: () => void = () => undefined;
    answering = {
      wallet_getRecovery: () => ({ ...STATE, pending: [OPEN] }),
      wallet_cancelRecovery: () => new Promise((resolve) => (answer = () => resolve(CANCEL))),
    };
    const shown = await render(() => useRecovery());
    const dialog = await renderApart(() => useCancelRecovery());
    await advanceUntil(() => shown().isSuccess, 'the first read');

    act(() => dialog.read().mutate({ requestId: REQUEST_ID }));
    await advanceUntil(() => sent(jaw, 'wallet_cancelRecovery').length === 1, 'the cancel to reach the wallet');
    dialog.unmount();
    answer();
    await advanceUntil(() => sent(jaw, 'wallet_getRecovery').length === 2, 'the read at the answer');
    await advance(5 * 60_000);

    expect(sent(jaw, 'wallet_getRecovery')).toHaveLength(2);
  });

  it('shows the request an approval queued as waiting on its network once it lands, with nothing done by the app', async () => {
    answering = {
      wallet_approveRecovery: answerThenLand(APPROVAL),
      wallet_getRecovery: () =>
        stage(
          { ...STATE, pending: [openAt('COLLECTING')] },
          { ...STATE, pending: [openAt('PENDING')] },
          { ...STATE, pending: [OPEN] }
        ),
      wallet_getRecoveryStatus: () =>
        stage(ceremonyAt('COLLECTING'), ceremonyAt('PENDING'), ceremonyAt('REQUESTED', EXECUTE_AT)),
    };
    const hook = await render(() => ({
      recovery: useRecovery({ address: ACCOUNT }),
      status: useRecoveryStatus({ requestId: REQUEST_ID }),
      approve: useApproveRecovery(),
    }));
    await advanceUntil(() => hook().recovery.isSuccess && hook().status.isSuccess, 'the first reads');
    expect(hook().status.data?.chains.map((chain) => chain.status)).toEqual(['COLLECTING']);
    expect(hook().recovery.data?.pending).toEqual([openAt('COLLECTING')]);

    act(() => hook().approve.mutate({ requestId: REQUEST_ID }));
    await advanceUntil(() => hook().approve.isSuccess, 'the approval');
    await advance(SHOWN_WITHIN_MS);

    expect(hook().approve.data).toEqual({ collected: 2, threshold: 2, queued: true });
    expect(hook().status.data?.chains).toEqual([{ ...CEREMONY.chains[0], status: 'REQUESTED', executeAt: EXECUTE_AT }]);
    expect(hook().recovery.data?.pending).toEqual([OPEN]);
  });

  it('reads the request once, at the answer, after an approval that queues nothing', async () => {
    answering = { wallet_approveRecovery: () => ({ collected: 1, threshold: 2, queued: false }) };
    const hook = await render(() => ({
      status: useRecoveryStatus({ requestId: REQUEST_ID }),
      approve: useApproveRecovery(),
    }));
    await advanceUntil(() => hook().status.isSuccess, 'the first read');

    act(() => hook().approve.mutate({ requestId: REQUEST_ID }));
    await advanceUntil(() => hook().approve.isSuccess, 'the approval');
    await advance(5 * 60_000);

    expect(sent(jaw, 'wallet_getRecoveryStatus')).toHaveLength(2);
  });

  it('shows the new config once the setup lands, with nothing done by the app', async () => {
    connect(jaw, ACCOUNT);
    answering = {
      wallet_setupRecovery: answerThenLand(SETUP),
      wallet_getRecovery: () => stage(STATE, STATE, UPDATED),
    };
    const hook = await render(() => ({ recovery: useRecovery(), setup: useSetupRecovery() }));
    await advanceUntil(() => hook().recovery.isSuccess, 'the first read');
    expect(hook().recovery.data).toEqual(STATE);

    act(() =>
      hook().setup.mutate({
        recoveries: [
          { commitment: COMMITMENT, delay: 60 },
          { commitment: `0x${'55'.repeat(64)}`, delay: 60 },
        ],
        threshold: 2,
      })
    );
    await advanceUntil(() => hook().setup.isSuccess, 'the setup to be sent');
    await advance(SHOWN_WITHIN_MS);

    expect(hook().recovery.data).toEqual(UPDATED);
  });
});
