import { afterEach, beforeEach, describe, expect, expectTypeOf, test } from 'vitest';
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import {
  ConnectorNotConnectedError,
  type CreateConnectorFn,
  createConfig,
  createConnector,
  createStorage,
  http,
  serialize,
} from '@wagmi/core';
import { arbitrum, mainnet } from 'viem/chains';
import { type EIP1193Parameters, type Hex, recoverTypedDataAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  type Ceremony,
  type RecoveryCancelResult,
  RecoveryBackendError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRecoveryId,
  describeRecoveryError,
  computeRequestId,
  recoverTypedData,
  toOwnerBytes,
} from '@jaw.id/core';

import {
  addFunds,
  approveRecovery,
  cancelRecovery,
  getPermissions,
  getRecovery,
  getRecoveryStatus,
  grantPermissions,
  setupRecovery,
  sign,
  startRecovery,
} from './core.js';
import { getRecoveryQueryKey, getRecoveryStatusQueryKey } from './query.js';

const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;
const OTHER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as const;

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

test('getRecovery forwards the address and never a chainId in wallet_getRecovery params', async () => {
  const { connector, requests } = fakeConnection();

  const result = await getRecovery(config, { connector: connector as never, address: ACCOUNT });

  expect(result).toBe('0xsignature');
  expect(requests).toHaveLength(1);
  expect(requests[0].method).toBe('wallet_getRecovery');
  // Recovery is account-level: the read spans every chain, so there is no
  // chain filter to forward, unlike wallet_getPermissions.
  expect((requests[0].params as [Record<string, unknown>])[0]).toEqual({ address: ACCOUNT });
});

test('setupRecovery forwards the config and never an address or a chainId', async () => {
  const { connector, requests } = fakeConnection();
  const recoveries = [{ commitment: ACCOUNT, delay: 172_800 }];
  const capabilities = { paymasterService: { url: 'https://pm.example' } };

  await setupRecovery(config, {
    connector: connector as never,
    address: ACCOUNT,
    recoveries,
    threshold: 1,
    capabilities,
  });

  expect(requests).toHaveLength(1);
  expect(requests[0].method).toBe('wallet_setupRecovery');
  // `address` selects which connected account to act as, exactly as in the
  // other actions; the wallet acts as that account on the connected chain, so
  // neither travels in the params.
  expect((requests[0].params as [Record<string, unknown>])[0]).toStrictEqual({
    recoveries,
    threshold: 1,
    capabilities,
  });
});

test('cancelRecovery resolves with the wallet’s cancel outcome, every network of the request included', async () => {
  const outcome: RecoveryCancelResult = {
    door: 'relay',
    batchId: `0x${'bb'.repeat(32)}`,
    chains: [{ chainId: 8453, status: 'PENDING', txHash: null }],
    networks: [
      { chainId: 8453, status: 'cancel-requested' },
      { chainId: 1, status: 'skipped', reason: 'switched-off' },
    ],
  };
  const requests: EIP1193Parameters[] = [];
  const connector = {
    getAccounts: async () => [ACCOUNT],
    getChainId: async () => arbitrum.id,
    getProvider: async () => ({
      request: async (args: EIP1193Parameters) => {
        requests.push(args);
        return outcome;
      },
    }),
  };

  const result = await cancelRecovery(config, { connector: connector as never, requestId: `0x${'ab'.repeat(32)}` });

  expectTypeOf(result).toEqualTypeOf<RecoveryCancelResult>();
  expectTypeOf<cancelRecovery.ReturnType>().toEqualTypeOf<RecoveryCancelResult>();
  expect(result).toEqual(outcome);
  expect(result.networks).toEqual(outcome.networks);
  expect(requests.map((request) => request.method)).toEqual(['wallet_cancelRecovery']);
});

test('cancelRecovery forwards the request id and never an address', async () => {
  const { connector, requests } = fakeConnection();
  const requestId = `0x${'ab'.repeat(32)}` as const;

  await cancelRecovery(config, { connector: connector as never, address: ACCOUNT, requestId });

  expect(requests).toHaveLength(1);
  expect(requests[0].method).toBe('wallet_cancelRecovery');
  expect((requests[0].params as [Record<string, unknown>])[0]).toEqual({ requestId, capabilities: undefined });
});

// ============================================================================
// Recovery ceremony: startRecovery, getRecoveryStatus, approveRecovery
// ============================================================================

// anvil's third default key
const GUARDIAN = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const SUBJECT = `0x${'44'.repeat(64)}` as const;
const SALT = `0x${'22'.repeat(32)}` as const;
const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
const WALLET_ANSWER = { from: 'the wallet' };

/** A wagmi connector whose provider records what it is asked */
function recordingConnector(id: string, address: Hex, answer: (args: EIP1193Parameters) => unknown) {
  const requests: EIP1193Parameters[] = [];
  const connectorFn = createConnector(
    () =>
      ({
        id,
        name: id,
        type: id,
        getAccounts: async () => [address],
        // On Arbitrum: nothing in a ceremony is chain-bound.
        getChainId: async () => arbitrum.id,
        getProvider: async () => ({
          request: async (args: EIP1193Parameters) => {
            requests.push(args);
            return answer(args);
          },
        }),
      }) as never
  ) as CreateConnectorFn;
  return { connectorFn, requests };
}

/** A config holding the JAW connector and an injected-style wallet, neither connected */
function ceremonyConfig() {
  const jaw = recordingConnector('jaw', ACCOUNT, () => WALLET_ANSWER);
  // The guardian's wallet signs for real what it is asked to sign.
  const wallet = recordingConnector('injected', GUARDIAN.address, (args) => {
    if (args.method !== 'eth_signTypedData_v4') throw new Error(`unexpected ${args.method}`);
    const [, typedData] = args.params as [Hex, string];
    return GUARDIAN.signTypedData(JSON.parse(typedData));
  });
  const ceremonyConfig = createConfig({
    chains: [mainnet, arbitrum],
    connectors: [jaw.connectorFn, wallet.connectorFn],
    transports: { [mainnet.id]: http(), [arbitrum.id]: http() },
  });
  const [jawConnector, walletConnector] = ceremonyConfig.connectors;

  /** Records the connector as wagmi's connect action does */
  const connect = (connector: typeof jawConnector) =>
    ceremonyConfig.setState((x) => ({
      ...x,
      connections: new Map(x.connections).set(connector.uid, {
        accounts: [connector.id === 'jaw' ? ACCOUNT : GUARDIAN.address],
        chainId: arbitrum.id,
        connector,
      }),
      current: connector.uid,
      status: 'connected',
    }));

  return {
    config: ceremonyConfig,
    jaw: { connector: jawConnector, requests: jaw.requests },
    wallet: { connector: walletConnector, requests: wallet.requests },
    connect,
  };
}

test('startRecovery asks the JAW provider with no connection', async () => {
  const { config, jaw, wallet } = ceremonyConfig();

  await expect(startRecovery(config, { account: ACCOUNT })).resolves.toBe(WALLET_ANSWER);
  await expect(startRecovery(config)).resolves.toBe(WALLET_ANSWER);

  expect(jaw.requests).toEqual([
    { method: 'wallet_startRecovery', params: [{ account: ACCOUNT }] },
    { method: 'wallet_startRecovery', params: [{ account: undefined }] },
  ]);
  expect(wallet.requests).toEqual([]);
});

test('startRecovery and getRecoveryStatus go to JAW even when another wallet is connected', async () => {
  const { config, jaw, wallet, connect } = ceremonyConfig();
  connect(wallet.connector);

  await startRecovery(config, { account: ACCOUNT });
  await getRecoveryStatus(config, { requestId: REQUEST_ID });

  // Only the JAW wallet serves these methods.
  expect(jaw.requests.map((r) => r.method)).toEqual(['wallet_startRecovery', 'wallet_getRecoveryStatus']);
  expect(wallet.requests).toEqual([]);
});

test('getRecoveryStatus reads the request from the JAW provider, connected or not', async () => {
  const { config, jaw, connect } = ceremonyConfig();

  await expect(getRecoveryStatus(config, { requestId: REQUEST_ID })).resolves.toBe(WALLET_ANSWER);
  connect(jaw.connector);
  await expect(getRecoveryStatus(config, { requestId: REQUEST_ID })).resolves.toBe(WALLET_ANSWER);

  expect(jaw.requests).toEqual([
    { method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] },
    { method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] },
  ]);
});

test('approveRecovery asks the JAW provider, connected or not, and nothing else', async () => {
  const { config, jaw, wallet, connect } = ceremonyConfig();

  // The JAW wallet signs the guardian in itself, so no connection is needed.
  await expect(approveRecovery(config, { requestId: REQUEST_ID })).resolves.toBe(WALLET_ANSWER);
  connect(jaw.connector);
  await expect(approveRecovery(config, { requestId: REQUEST_ID })).resolves.toBe(WALLET_ANSWER);

  expect(jaw.requests).toEqual([
    { method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] },
    { method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] },
  ]);
  expect(wallet.requests).toEqual([]);
});

describe('approveRecovery with a wallet other than JAW', () => {
  const API_KEY = 'app-api-key';
  const APPROVAL = { collected: 1, threshold: 2, queued: false };
  const guardian = {
    recoveryId: computeRecoveryId(ACCOUNT, SIGNATURE_RECOVERY_PROVIDER_ADDRESS, toOwnerBytes(GUARDIAN.address)),
    provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
    commitment: toOwnerBytes(GUARDIAN.address),
    delay: 60,
    approvedAt: null,
    recognized: true,
  };
  const ceremony: Ceremony = {
    requestId: REQUEST_ID,
    account: ACCOUNT,
    subject: SUBJECT,
    salt: SALT,
    // Core approves only a request that ends within the 30 days a request lasts.
    expiry: new Date(Date.now() + 20 * 86_400_000).toISOString(),
    createdAt: new Date().toISOString(),
    configChainId: 84_532,
    threshold: 2,
    collected: 0,
    guardians: [guardian],
    chains: [],
  };

  // The recovery backend, at the network edge: core's own client runs unchanged.
  const original = axios.defaults.adapter;
  let sent: InternalAxiosRequestConfig[];

  beforeEach(() => {
    sent = [];
    const backend: AxiosAdapter = async (request) => {
      sent.push(request);
      const reply = (data: unknown) => ({
        data: { result: { data, error: null } },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: request,
      });
      if (request.method === 'get' && request.url === `/recovery/v2/ceremonies/${REQUEST_ID}`) return reply(ceremony);
      if (request.method === 'post' && request.url === `/recovery/v2/ceremonies/${REQUEST_ID}/approvals`) {
        return reply(APPROVAL);
      }
      throw new Error(`unexpected ${request.method} ${request.url}`);
    };
    axios.defaults.adapter = backend;
  });

  afterEach(() => {
    axios.defaults.adapter = original;
  });

  test('the connected wallet signs the ceremony typed data and the proof is posted with the key', async () => {
    const { config, jaw, wallet, connect } = ceremonyConfig();
    connect(wallet.connector);

    await expect(approveRecovery(config, { requestId: REQUEST_ID, apiKey: API_KEY })).resolves.toEqual(APPROVAL);

    // One signature, by the guardian's address, and nothing asked of JAW.
    expect(jaw.requests).toEqual([]);
    expect(wallet.requests.map((r) => r.method)).toEqual(['eth_signTypedData_v4']);
    expect((wallet.requests[0].params as [Hex, string])[0].toLowerCase()).toBe(GUARDIAN.address.toLowerCase());

    const approval = sent.find((request) => request.method === 'post');
    expect(approval?.headers['x-api-key']).toBe(API_KEY);
    const body = JSON.parse(approval?.data as string) as { recoveryId: Hex; proof: Hex };
    expect(body.recoveryId).toBe(guardian.recoveryId);
    // The proof recovers to the guardian over core's Recover typed data for this
    // ceremony, so that is exactly what the wallet was asked to sign.
    const signer = await recoverTypedDataAddress({
      ...recoverTypedData({ account: ACCOUNT, subject: SUBJECT, salt: SALT, expiry: ceremony.expiry }),
      signature: body.proof,
    });
    expect(signer).toBe(GUARDIAN.address);
  });

  test('without an apiKey it throws before anything is read or signed', async () => {
    const { config, wallet, connect } = ceremonyConfig();
    connect(wallet.connector);

    await expect(approveRecovery(config, { requestId: REQUEST_ID })).rejects.toThrow(
      'approveRecovery: apiKey is required to approve with a wallet other than JAW'
    );
    expect(wallet.requests).toEqual([]);
    expect(sent).toEqual([]);
  });

  test('a wallet given but not connected is refused before anything is read or signed', async () => {
    const { config, wallet } = ceremonyConfig();
    const disconnected = { ...wallet.connector, getAccounts: async () => [] };

    await expect(
      approveRecovery(config, { requestId: REQUEST_ID, connector: disconnected as never, apiKey: API_KEY })
    ).rejects.toThrow(ConnectorNotConnectedError);
    expect(wallet.requests).toEqual([]);
    expect(sent).toEqual([]);
  });
});

// ============================================================================
// Recovery failures reach the app as the wallet sent them
// ============================================================================

describe('a recovery failure the wallet answers with', () => {
  // What JAWProvider rejects with for a recovery backend refusal: the numeric code a JSON-RPC
  // caller matches on, and what a screen reads as `data`.
  const REFUSAL = {
    code: -32005,
    message: 'The recovery backend refused APPROVE_CEREMONY: quota_exceeded: account (HTTP 429)',
    data: { code: 'quota_exceeded', status: 429, detail: 'account', retry: { kind: 'later' }, stored: false },
  };

  /** A config whose JAW wallet refuses every request with REFUSAL, connected or not */
  function refusingConfig() {
    const jaw = recordingConnector('jaw', ACCOUNT, () => Promise.reject(REFUSAL));
    const refusing = createConfig({
      chains: [mainnet, arbitrum],
      connectors: [jaw.connectorFn],
      transports: { [mainnet.id]: http(), [arbitrum.id]: http() },
    });
    const [connector] = refusing.connectors;
    const connect = () =>
      refusing.setState((x) => ({
        ...x,
        connections: new Map(x.connections).set(connector.uid, {
          accounts: [ACCOUNT],
          chainId: arbitrum.id,
          connector,
        }),
        current: connector.uid,
        status: 'connected',
      }));
    return { config: refusing, connector, requests: jaw.requests, connect };
  }

  /** The rejection of `run`, which must reject */
  async function rejectionOf(run: () => Promise<unknown>): Promise<unknown> {
    return await run().then(
      () => {
        throw new Error('expected the action to reject');
      },
      (error: unknown) => error
    );
  }

  function expectRefusalPassedThrough(rejection: unknown) {
    // The very object the wallet rejected with, not a wrapper around it.
    expect(rejection).toBe(REFUSAL);
    expect(describeRecoveryError(rejection)).toEqual({
      kind: 'daily-limit',
      bucket: 'account',
      retry: { kind: 'later' },
      stored: false,
    });
  }

  test('setupRecovery rejects with what the connected wallet rejected with', async () => {
    const { config: refusing, connect, requests } = refusingConfig();
    connect();

    const rejection = await rejectionOf(() =>
      setupRecovery(refusing, { recoveries: [{ commitment: toOwnerBytes(GUARDIAN.address), delay: 60 }], threshold: 1 })
    );

    expectRefusalPassedThrough(rejection);
    expect(requests.map((r) => r.method)).toEqual(['wallet_setupRecovery']);
  });

  test('setupRecovery rejects with what a connector it is given rejected with', async () => {
    const { config: refusing, connect, connector, requests } = refusingConfig();
    connect();

    const rejection = await rejectionOf(() =>
      setupRecovery(refusing, {
        connector,
        recoveries: [{ commitment: toOwnerBytes(GUARDIAN.address), delay: 60 }],
        threshold: 1,
      })
    );

    expectRefusalPassedThrough(rejection);
    expect(requests).toHaveLength(1);
  });

  test('cancelRecovery rejects with what the connected wallet rejected with', async () => {
    const { config: refusing, connect, requests } = refusingConfig();
    connect();

    const rejection = await rejectionOf(() => cancelRecovery(refusing, { requestId: REQUEST_ID }));

    expectRefusalPassedThrough(rejection);
    expect(requests.map((r) => r.method)).toEqual(['wallet_cancelRecovery']);
  });

  test('getRecovery rejects with what the connected wallet rejected with', async () => {
    const { config: refusing, connect, requests } = refusingConfig();
    connect();

    const rejection = await rejectionOf(() => getRecovery(refusing, { address: ACCOUNT }));

    expectRefusalPassedThrough(rejection);
    expect(requests.map((r) => r.method)).toEqual(['wallet_getRecovery']);
  });

  test('startRecovery rejects with what the JAW wallet rejected with', async () => {
    const { config: refusing, requests } = refusingConfig();

    const rejection = await rejectionOf(() => startRecovery(refusing, { account: ACCOUNT }));

    expectRefusalPassedThrough(rejection);
    expect(requests.map((r) => r.method)).toEqual(['wallet_startRecovery']);
  });

  test('getRecoveryStatus rejects with what the JAW wallet rejected with', async () => {
    const { config: refusing, requests } = refusingConfig();

    const rejection = await rejectionOf(() => getRecoveryStatus(refusing, { requestId: REQUEST_ID }));

    expectRefusalPassedThrough(rejection);
    expect(requests.map((r) => r.method)).toEqual(['wallet_getRecoveryStatus']);
  });

  test('approveRecovery with JAW rejects with what the JAW wallet rejected with', async () => {
    const { config: refusing, requests } = refusingConfig();

    const rejection = await rejectionOf(() => approveRecovery(refusing, { requestId: REQUEST_ID }));

    expectRefusalPassedThrough(rejection);
    expect(requests.map((r) => r.method)).toEqual(['wallet_approveRecovery']);
  });

  test('setupRecovery still refuses with no connection before anything is asked', async () => {
    const { config: refusing, requests } = refusingConfig();

    await expect(
      setupRecovery(refusing, { recoveries: [{ commitment: toOwnerBytes(GUARDIAN.address), delay: 60 }], threshold: 1 })
    ).rejects.toThrow(ConnectorNotConnectedError);
    expect(requests).toEqual([]);
  });
});

describe('approveRecovery with another wallet, when the backend refuses', () => {
  const API_KEY = 'app-api-key';
  const commitment = toOwnerBytes(GUARDIAN.address);
  const ceremony: Ceremony = {
    requestId: REQUEST_ID,
    account: ACCOUNT,
    subject: SUBJECT,
    salt: SALT,
    expiry: new Date(Date.now() + 20 * 86_400_000).toISOString(),
    createdAt: new Date().toISOString(),
    configChainId: 84_532,
    threshold: 1,
    collected: 0,
    guardians: [
      {
        recoveryId: computeRecoveryId(ACCOUNT, SIGNATURE_RECOVERY_PROVIDER_ADDRESS, commitment),
        provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
        commitment,
        delay: 60,
        approvedAt: null,
        recognized: true,
      },
    ],
    chains: [],
  };

  const original = axios.defaults.adapter;

  beforeEach(() => {
    // The recovery backend at the network edge: the ceremony reads, and the approval is held by
    // a daily limit after it was stored (429 in the backend's envelope).
    axios.defaults.adapter = (async (request) => {
      if (request.method === 'get') {
        return {
          data: { result: { data: ceremony, error: null } },
          status: 200,
          statusText: 'OK',
          headers: {},
          config: request,
        };
      }
      const data = { statusCode: 429, result: { data: null, error: 'quota_exceeded: account' } };
      throw new AxiosError(
        'Request failed with status code 429',
        AxiosError.ERR_BAD_REQUEST,
        request,
        {},
        {
          status: 429,
          statusText: '',
          headers: {},
          config: request,
          data,
        }
      );
    }) as AxiosAdapter;
  });

  afterEach(() => {
    axios.defaults.adapter = original;
  });

  test('rejects with the RecoveryBackendError core read, its fields intact', async () => {
    const { config: wallets, wallet, connect } = ceremonyConfig();
    connect(wallet.connector);

    const rejection = await approveRecovery(wallets, { requestId: REQUEST_ID, apiKey: API_KEY }).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(rejection).toBeInstanceOf(RecoveryBackendError);
    expect(rejection).toMatchObject({
      code: 'quota_exceeded',
      status: 429,
      detail: 'account',
      route: 'APPROVE_CEREMONY',
      retry: { kind: 'later' },
      stored: true,
    });
    expect(describeRecoveryError(rejection)).toMatchObject({ kind: 'already-approved-held', bucket: 'account' });
  });
});

test('getRecoveryStatusQueryKey carries only the request id', () => {
  expect(getRecoveryStatusQueryKey({ requestId: REQUEST_ID })).toEqual(['recoveryStatus', { requestId: REQUEST_ID }]);
  expect(getRecoveryStatusQueryKey({})).toEqual(['recoveryStatus', { requestId: undefined }]);
});

test('getRecoveryQueryKey carries the address and the connector, never a chain', () => {
  const { jaw } = ceremonyConfig();

  expect(getRecoveryQueryKey({ address: ACCOUNT, connector: jaw.connector })).toEqual([
    'recovery',
    { address: ACCOUNT, connectorUid: jaw.connector.uid },
  ]);
  expect(getRecoveryQueryKey({})).toEqual(['recovery', { address: undefined, connectorUid: undefined }]);
});

test('getRecovery reads an address it is given while another account is connected, from the connected wallet', async () => {
  const { config: ceremonies, jaw, wallet, connect } = ceremonyConfig();
  connect(jaw.connector);

  await expect(getRecovery(ceremonies, { address: GUARDIAN.address })).resolves.toBe(WALLET_ANSWER);

  expect(jaw.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: GUARDIAN.address }] }]);
  expect(wallet.requests).toEqual([]);
});

test('getRecovery reads the connected account when it is given no address', async () => {
  const { config: ceremonies, jaw, connect } = ceremonyConfig();
  connect(jaw.connector);

  await expect(getRecovery(ceremonies)).resolves.toBe(WALLET_ANSWER);

  // The wallet fills in the connected account.
  expect(jaw.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: undefined }] }]);
});

test('getRecovery refuses with no connection and no address before anything is asked', async () => {
  const { config: ceremonies, jaw } = ceremonyConfig();

  await expect(getRecovery(ceremonies)).rejects.toThrow(ConnectorNotConnectedError);
  expect(jaw.requests).toEqual([]);
});

test('cancelRecovery refuses with no connection before anything is asked', async () => {
  const { config: ceremonies, jaw, wallet } = ceremonyConfig();

  await expect(cancelRecovery(ceremonies, { requestId: REQUEST_ID })).rejects.toThrow(ConnectorNotConnectedError);
  expect(jaw.requests).toEqual([]);
  expect(wallet.requests).toEqual([]);
});

// The read names its account, so it needs no connection: only the JAW wallet serves it.
test('getRecovery reads an address it is given with no connection, through the JAW connector in the config', async () => {
  const { config: ceremonies, jaw, wallet } = ceremonyConfig();

  await expect(getRecovery(ceremonies, { address: ACCOUNT })).resolves.toBe(WALLET_ANSWER);

  expect(jaw.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] }]);
  expect(wallet.requests).toEqual([]);
});

test('getRecovery reads through the JAW connector in the config, never another connected wallet, naming that wallet’s account', async () => {
  const { config: ceremonies, jaw, wallet, connect } = ceremonyConfig();
  connect(wallet.connector);

  await expect(getRecovery(ceremonies)).resolves.toBe(WALLET_ANSWER);
  await expect(getRecovery(ceremonies, { address: ACCOUNT })).resolves.toBe(WALLET_ANSWER);

  expect(jaw.requests).toEqual([
    { method: 'wallet_getRecovery', params: [{ address: GUARDIAN.address }] },
    { method: 'wallet_getRecovery', params: [{ address: ACCOUNT }] },
  ]);
  expect(wallet.requests).toEqual([]);
});

describe('a connection restored from storage, before reconnect() runs', () => {
  /**
   * A config whose storage holds a JAW connection from an earlier page load: until reconnect()
   * runs, its state holds a copy of the connector with no methods, under the uid it had then.
   */
  async function restoredConfig() {
    const jaw = recordingConnector('jaw', ACCOUNT, () => WALLET_ANSWER);
    const wallet = recordingConnector('injected', GUARDIAN.address, () => WALLET_ANSWER);
    const saved = new Map<string, string>();
    const storage = createStorage({
      storage: {
        getItem: (key) => saved.get(key) ?? null,
        setItem: (key, value) => void saved.set(key, value),
        removeItem: (key) => void saved.delete(key),
      },
    });
    saved.set(
      'wagmi.store',
      serialize({
        state: {
          connections: new Map([
            [
              'uid-from-the-last-page-load',
              {
                accounts: [ACCOUNT],
                chainId: arbitrum.id,
                connector: { id: 'jaw', name: 'jaw', type: 'jaw', uid: 'uid-from-the-last-page-load' },
              },
            ],
          ]),
          chainId: arbitrum.id,
          current: 'uid-from-the-last-page-load',
        },
        version: 3,
      })
    );
    const restored = createConfig({
      chains: [mainnet, arbitrum],
      connectors: [jaw.connectorFn, wallet.connectorFn],
      transports: { [mainnet.id]: http(), [arbitrum.id]: http() },
      storage,
    });
    // The config reads its storage as it is created; wait for that read to land.
    for (let tick = 0; tick < 50 && restored.state.current === null; tick++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return { config: restored, jaw, wallet };
  }

  test('holds a copy of the connector that cannot be asked anything', async () => {
    const { config: restored } = await restoredConfig();

    const copy = restored.state.connections.get('uid-from-the-last-page-load')?.connector;
    expect(copy?.id).toBe('jaw');
    expect(typeof copy?.getProvider).not.toBe('function');
  });

  test('startRecovery, getRecoveryStatus and approveRecovery reach the JAW connector the config holds', async () => {
    const { config: restored, jaw, wallet } = await restoredConfig();

    await expect(startRecovery(restored, { account: ACCOUNT })).resolves.toBe(WALLET_ANSWER);
    await expect(getRecoveryStatus(restored, { requestId: REQUEST_ID })).resolves.toBe(WALLET_ANSWER);
    await expect(approveRecovery(restored, { requestId: REQUEST_ID })).resolves.toBe(WALLET_ANSWER);

    expect(jaw.requests.map(({ method }) => method)).toEqual([
      'wallet_startRecovery',
      'wallet_getRecoveryStatus',
      'wallet_approveRecovery',
    ]);
    expect(wallet.requests).toEqual([]);
  });

  test('getRecovery reads an address it is given through the JAW connector the config holds', async () => {
    const { config: restored, jaw } = await restoredConfig();

    await expect(getRecovery(restored, { address: OTHER })).resolves.toBe(WALLET_ANSWER);

    expect(jaw.requests).toEqual([{ method: 'wallet_getRecovery', params: [{ address: OTHER }] }]);
  });

  test('setupRecovery and cancelRecovery reach the connected wallet through the instance the config holds', async () => {
    const { config: restored, jaw } = await restoredConfig();

    await setupRecovery(restored, {
      recoveries: [{ commitment: toOwnerBytes(GUARDIAN.address), delay: 60 }],
      threshold: 1,
    });
    await cancelRecovery(restored, { requestId: REQUEST_ID });

    expect(jaw.requests.map(({ method }) => method)).toEqual(['wallet_setupRecovery', 'wallet_cancelRecovery']);
  });
});

describe('two JAW connectors and a connection restored from storage, before reconnect() runs', () => {
  const TWO_JAW = /^More than one JAW connector is configured and none matches the connection/;
  const RECOVERIES = { recoveries: [{ commitment: toOwnerBytes(GUARDIAN.address), delay: 60 }], threshold: 1 };

  /** A config holding two JAW connectors, as an app offering two JAW wallets has, neither connected */
  function twoJawConfig() {
    const first = recordingConnector('jaw', ACCOUNT, () => WALLET_ANSWER);
    const second = recordingConnector('jaw', ACCOUNT, () => WALLET_ANSWER);
    const twoJaw = createConfig({
      chains: [mainnet, arbitrum],
      connectors: [first.connectorFn, second.connectorFn],
      transports: { [mainnet.id]: http(), [arbitrum.id]: http() },
    });
    const [firstConnector, secondConnector] = twoJaw.connectors;

    /** Leaves the state as storage restores it: a copy of the JAW connector under `uid`, with no methods */
    const restore = (uid: string) =>
      twoJaw.setState((x) => ({
        ...x,
        connections: new Map([
          [
            uid,
            {
              accounts: [ACCOUNT],
              chainId: arbitrum.id,
              connector: { id: 'jaw', name: 'JAW', type: 'jaw', uid } as never,
            },
          ],
        ]),
        current: uid,
      }));

    return {
      config: twoJaw,
      first: { connector: firstConnector, requests: first.requests },
      second: { connector: secondConnector, requests: second.requests },
      restore,
    };
  }

  test('every recovery method goes to the one whose uid the connection carries, never to the first', async () => {
    const { config: twoJaw, first, second, restore } = twoJawConfig();
    restore(second.connector.uid);

    await setupRecovery(twoJaw, RECOVERIES);
    await cancelRecovery(twoJaw, { requestId: REQUEST_ID });
    await getRecovery(twoJaw);
    await startRecovery(twoJaw, { account: ACCOUNT });
    await getRecoveryStatus(twoJaw, { requestId: REQUEST_ID });
    await approveRecovery(twoJaw, { requestId: REQUEST_ID });

    expect(second.requests.map(({ method }) => method)).toEqual([
      'wallet_setupRecovery',
      'wallet_cancelRecovery',
      'wallet_getRecovery',
      'wallet_startRecovery',
      'wallet_getRecoveryStatus',
      'wallet_approveRecovery',
    ]);
    expect(first.requests).toEqual([]);
  });

  test('a recovery method that needs the connected account refuses, before either is asked, when the uid matches neither', async () => {
    const { config: twoJaw, first, second, restore } = twoJawConfig();
    restore('uid-from-the-last-page-load');

    await expect(setupRecovery(twoJaw, RECOVERIES)).rejects.toThrow(TWO_JAW);
    await expect(cancelRecovery(twoJaw, { requestId: REQUEST_ID })).rejects.toThrow(TWO_JAW);
    await expect(getRecovery(twoJaw)).rejects.toThrow(TWO_JAW);

    expect(first.requests).toEqual([]);
    expect(second.requests).toEqual([]);
  });

  test('a recovery method that needs no connection goes to the first JAW connector when the uid matches neither', async () => {
    const { config: twoJaw, first, second, restore } = twoJawConfig();
    restore('uid-from-the-last-page-load');

    await expect(startRecovery(twoJaw, { account: ACCOUNT })).resolves.toBe(WALLET_ANSWER);
    await expect(getRecoveryStatus(twoJaw, { requestId: REQUEST_ID })).resolves.toBe(WALLET_ANSWER);
    await expect(approveRecovery(twoJaw, { requestId: REQUEST_ID })).resolves.toBe(WALLET_ANSWER);
    await expect(getRecovery(twoJaw, { address: OTHER })).resolves.toBe(WALLET_ANSWER);

    expect(first.requests.map(({ method }) => method)).toEqual([
      'wallet_startRecovery',
      'wallet_getRecoveryStatus',
      'wallet_approveRecovery',
      'wallet_getRecovery',
    ]);
    expect(second.requests).toEqual([]);
  });

  test('a recovery method goes to the JAW connector it is given when the uid matches neither', async () => {
    const { config: twoJaw, first, second, restore } = twoJawConfig();
    restore('uid-from-the-last-page-load');

    await setupRecovery(twoJaw, { ...RECOVERIES, connector: second.connector });
    await startRecovery(twoJaw, { account: ACCOUNT, connector: second.connector });
    await approveRecovery(twoJaw, { requestId: REQUEST_ID, connector: second.connector });

    expect(second.requests.map(({ method }) => method)).toEqual([
      'wallet_setupRecovery',
      'wallet_startRecovery',
      'wallet_approveRecovery',
    ]);
    expect(first.requests).toEqual([]);
  });
});

test('the ceremony methods fail when the config holds no JAW connector and none is given', async () => {
  const wallet = recordingConnector('injected', GUARDIAN.address, () => WALLET_ANSWER);
  const withoutJaw = createConfig({
    chains: [mainnet, arbitrum],
    connectors: [wallet.connectorFn],
    transports: { [mainnet.id]: http(), [arbitrum.id]: http() },
  });

  await expect(startRecovery(withoutJaw, { account: ACCOUNT })).rejects.toThrow('No JAW connector in the wagmi config');
  await expect(getRecoveryStatus(withoutJaw, { requestId: REQUEST_ID })).rejects.toThrow(
    'No JAW connector in the wagmi config'
  );
  await expect(approveRecovery(withoutJaw, { requestId: REQUEST_ID })).rejects.toThrow(
    'No JAW connector in the wagmi config'
  );
  expect(wallet.requests).toEqual([]);
});

test('startRecovery and getRecoveryStatus go to the connector they are given', async () => {
  const { config: ceremonies, jaw, wallet } = ceremonyConfig();
  const { connectorFn, requests } = recordingConnector('jaw', ACCOUNT, () => WALLET_ANSWER);
  const [another] = createConfig({
    chains: [mainnet, arbitrum],
    connectors: [connectorFn],
    transports: { [mainnet.id]: http(), [arbitrum.id]: http() },
  }).connectors;

  await startRecovery(ceremonies, { account: ACCOUNT, connector: another });
  await getRecoveryStatus(ceremonies, { requestId: REQUEST_ID, connector: another });

  expect(requests).toEqual([
    { method: 'wallet_startRecovery', params: [{ account: ACCOUNT }] },
    { method: 'wallet_getRecoveryStatus', params: [{ requestId: REQUEST_ID }] },
  ]);
  expect(jaw.requests).toEqual([]);
  expect(wallet.requests).toEqual([]);
});

test('approveRecovery goes to the JAW connector it is given, while another wallet is connected', async () => {
  const { config: ceremonies, jaw, wallet, connect } = ceremonyConfig();
  connect(wallet.connector);

  await expect(approveRecovery(ceremonies, { requestId: REQUEST_ID, connector: jaw.connector })).resolves.toBe(
    WALLET_ANSWER
  );

  expect(jaw.requests).toEqual([{ method: 'wallet_approveRecovery', params: [{ requestId: REQUEST_ID }] }]);
  expect(wallet.requests).toEqual([]);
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
