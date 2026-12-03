import {
  type Config,
  type Connector,
  ConnectorNotConnectedError,
  getConnectorClient,
  disconnect as wagmiDisconnect,
} from '@wagmi/core';
import type { Address, EIP1193Provider, Hex } from 'viem';
import { numberToHex } from 'viem';
import { signTypedData } from 'viem/actions';
import {
  approveRecovery as approveRecoveryWithSigner,
  type Ceremony,
  type CeremonyApproval,
  type CreatedCeremony,
  type PermissionsDetail,
  type WalletGrantPermissionsResponse,
  type WalletGetPermissionsResponse,
  type RevokePermissionApiResponse,
  type WalletConnectCapabilities,
  type WalletGetAssetsResponse,
  type AssetType,
  type AssetFilter,
  type PersonalSignRequestData,
  type TypedDataRequestData,
  type WalletGetCallsHistoryResponse,
  type RecoveryCancelResult,
  type RecoveryMethodInput,
  type RecoverySetupResult,
  type RecoveryState,
  type RequestCapabilities,
} from '@jaw.id/core';
import type { AccountWithCapabilities } from '../Connector.js';

// ===========================================================================
// connect
// ===========================================================================

export namespace connect {
  export type Parameters = {
    /** The connector to use for connection */
    connector: Connector;
    /** Optional chain ID to connect to */
    chainId?: number;
    /**
     * Capabilities to request during connection.
     * When provided, uses wallet_connect instead of eth_requestAccounts.
     */
    capabilities?: WalletConnectCapabilities;
    /** Force reconnection even if already connected */
    force?: boolean;
  };

  export type ReturnType = {
    /** Connected accounts (with capabilities if requested) */
    accounts: readonly Address[] | readonly AccountWithCapabilities[];
    /** Connected chain ID */
    chainId: number;
  };

  export type ErrorType = Error;
}

/**
 * Connects to the wallet using the specified connector.
 *
 * @example
 * ```ts
 * // Basic connect
 * const result = await Actions.connect(config, {
 *   connector: jawWallet({ apiKey: 'xxx' }),
 * });
 *
 * // Connect with capabilities (subname issuance)
 * const result = await Actions.connect(config, {
 *   connector: jawWallet({ apiKey: 'xxx' }),
 *   capabilities: {
 *     subnameTextRecords: [
 *       { key: 'avatar', value: 'https://example.com/avatar.png' },
 *     ],
 *   },
 * });
 * ```
 */
export async function connect<config extends Config>(
  config: config,
  parameters: connect.Parameters
): Promise<connect.ReturnType> {
  const { connector, chainId, capabilities } = parameters;

  // This action reimplements @wagmi/core's connect to forward JAW's
  // `capabilities` to the connector, but previously skipped the part that
  // records the connection in wagmi's store — so useAccount()/isConnected
  // stayed false even though the provider had connected. The block below
  // mirrors @wagmi/core's connect: flip to 'connecting', wire the change/
  // disconnect emitter listeners, persist the recent connector, then register
  // the connection (connections + current + status 'connected') via setState.
  try {
    config.setState((x) => ({ ...x, status: 'connecting' }));
    connector.emitter.emit('message', { type: 'connecting' });

    // `withCapabilities` is wagmi's flag for the result shape; ask for the
    // richer one whenever we requested wallet capabilities, so the caller still
    // gets each account's capabilities (a SIWE signature, for instance) back.
    const wantsCapabilities = Boolean(capabilities && Object.keys(capabilities).length > 0);
    const result = await connector.connect({
      chainId,
      capabilities,
      withCapabilities: wantsCapabilities,
    } as never);

    connector.emitter.off('connect', config._internal.events.connect);
    connector.emitter.on('change', config._internal.events.change);
    connector.emitter.on('disconnect', config._internal.events.disconnect);
    await config.storage?.setItem('recentConnectorId', connector.id);

    const accounts = (result.accounts as ReadonlyArray<Address | AccountWithCapabilities>).map((account) =>
      typeof account === 'string' ? account : account.address
    ) as unknown as readonly [Address, ...Address[]];

    config.setState((x) => ({
      ...x,
      connections: new Map(x.connections).set(connector.uid, {
        accounts,
        chainId: result.chainId,
        connector,
      }),
      current: connector.uid,
      status: 'connected',
    }));

    return {
      accounts: result.accounts as connect.ReturnType['accounts'],
      chainId: result.chainId,
    };
  } catch (error) {
    config.setState((x) => ({
      ...x,
      // Keep an existing connection intact if this one failed.
      status: x.current ? 'connected' : 'disconnected',
    }));
    throw error;
  }
}

// ============================================================================
// grantPermissions
// ============================================================================

export namespace grantPermissions {
  export type Parameters<config extends Config = Config> = {
    address?: Address;
    chainId?: number;
    connector?: Connector;
    /** Timestamp this permission is valid until (exclusive, unix seconds) */
    expiry: number;
    /** Spender address */
    spender: Address;
    /** Permissions details */
    permissions: PermissionsDetail;
    /**
     * What the permission is for, so the user and an agent can tell later why it exists. Plain
     * text on one line, at most 200 characters. Not signed: stored next to the permission and
     * returned by getPermissions.
     */
    note?: string;
  };

  export type ReturnType = WalletGrantPermissionsResponse;
  export type ErrorType = Error;
}

/**
 * Grants permissions to a spender address.
 * This calls wallet_grantPermissions on the connected wallet.
 */
export async function grantPermissions<config extends Config>(
  config: config,
  parameters: grantPermissions.Parameters<config>
): Promise<grantPermissions.ReturnType> {
  const { address, chainId, connector, expiry, spender, permissions, note } = parameters;

  // The wallet resolves the target chain from the hex chainId in params —
  // the connector does not need to be switched to that chain.
  const client = await getConnectorClient(config, {
    account: address,
    chainId,
    connector,
    assertChainId: false,
  });

  const result = await client.request({
    method: 'wallet_grantPermissions' as never,
    params: [
      {
        expiry,
        spender,
        permissions,
        chainId: chainId ? `0x${chainId.toString(16)}` : undefined,
        ...(note === undefined ? {} : { note }),
      },
    ] as never,
  });

  return result as grantPermissions.ReturnType;
}

// ============================================================================
// getPermissions
// ============================================================================

export namespace getPermissions {
  export type Parameters<config extends Config = Config> = {
    address?: Address;
    chainId?: number;
    connector?: Connector;
  };

  export type ReturnType = WalletGetPermissionsResponse;
  export type ErrorType = Error;
}

/**
 * Gets the current permissions for an address.
 * This calls wallet_getPermissions on the connected wallet.
 */
export async function getPermissions<config extends Config>(
  config: config,
  parameters: getPermissions.Parameters<config> = {}
): Promise<getPermissions.ReturnType> {
  const { address, chainId, connector } = parameters;

  // Chain-agnostic relay read — no need for the connector to be on chainId.
  const client = await getConnectorClient(config, {
    account: address,
    chainId,
    connector,
    assertChainId: false,
  });

  const result = await client.request({
    method: 'wallet_getPermissions' as never,
    // The relay filters by chain when chainId travels in the params; without
    // it the response spans every chain.
    params: [{ address, ...(chainId !== undefined ? { chainId: numberToHex(chainId) } : {}) }] as never,
  });

  return result as getPermissions.ReturnType;
}

// ============================================================================
// revokePermissions
// ============================================================================

export namespace revokePermissions {
  export type Parameters<config extends Config = Config> = {
    address?: Address;
    chainId?: number;
    connector?: Connector;
    /** ID of the permission to revoke (permission hash from contract) */
    id: `0x${string}`;
  };

  export type ReturnType = RevokePermissionApiResponse;
  export type ErrorType = Error;
}

/**
 * Revokes a permission by its ID.
 * This calls wallet_revokePermissions on the connected wallet.
 */
export async function revokePermissions<config extends Config>(
  config: config,
  parameters: revokePermissions.Parameters<config>
): Promise<revokePermissions.ReturnType> {
  const { address, chainId, connector, id } = parameters;

  // The wallet derives the chain from the permission record itself (fetched
  // from the relay by id), so the connector's current chain is irrelevant.
  const client = await getConnectorClient(config, {
    account: address,
    chainId,
    connector,
    assertChainId: false,
  });

  const result = await client.request({
    method: 'wallet_revokePermissions' as never,
    params: [{ address, id }] as never,
  });

  return result as revokePermissions.ReturnType;
}

/**
 * The EIP-1193 provider of the connector a recovery method goes to: the one
 * given, else the connected one. The request goes to it rather than to the
 * viem client, which wraps a wallet's rejection in its own error class with the
 * original only as `cause`, so the error's `data` (what a recovery screen reads
 * with `describeRecoveryError`) reaches the app as the wallet sent it.
 */
async function recoveryProvider(config: Config, connector?: Connector): Promise<EIP1193Provider> {
  const target = liveConnector(config, connector) ?? connectedConnector(config);
  if (!target) throw new ConnectorNotConnectedError();
  return (await target.getProvider()) as EIP1193Provider;
}

// ============================================================================
// setupRecovery
// ============================================================================

export namespace setupRecovery {
  export type Parameters<config extends Config = Config> = {
    address?: Address;
    connector?: Connector;
    /** Every recovery method the config should hold; a method left out is removed */
    recoveries: RecoveryMethodInput[];
    /** Approvals a recovery needs, between 1 and the number of methods */
    threshold: number;
    /**
     * Optional capabilities. The change itself is relayed and costs the user nothing; a paymaster
     * service here pays for the activation transaction the wallet offers when no network can take
     * the change yet.
     */
    capabilities?: RequestCapabilities;
  };

  export type ReturnType = RecoverySetupResult;
  export type ErrorType = Error;
}

/**
 * Sets up or edits recovery for the connected account.
 * This calls wallet_setupRecovery on the connected wallet, which shows the
 * account's current config and the changes, as for a permission grant. The
 * user approves or declines; nothing on the screen is editable, so the app
 * passes the whole end state (letting its users pick guardians in its own UI
 * when it wants them to).
 *
 * Recovery is account-level, so there is no chainId here. A first setup and an
 * edit are both one owner signature, relayed by JAW to every network that can
 * take the change; nothing is sent from the account. The result carries the
 * relayed batch's id (absent when there was nothing to change) and, in
 * `skipped`, the networks the change did not go to.
 *
 * @example
 * ```ts
 * await Actions.setupRecovery(config, {
 *   recoveries: [
 *     { commitment: '0x...', delay: 48 * 3600 },
 *     { commitment: '0x...', delay: 48 * 3600 },
 *   ],
 *   threshold: 2,
 * });
 * ```
 */
export async function setupRecovery<config extends Config>(
  config: config,
  parameters: setupRecovery.Parameters<config>
): Promise<setupRecovery.ReturnType> {
  const { address, connector, recoveries, threshold, capabilities } = parameters;

  // Account-level: the wallet acts on the connected chain, so the connector is
  // never switched.
  await getConnectorClient(config, {
    account: address,
    connector: liveConnector(config, connector) ?? restoredConnector(config),
    assertChainId: false,
  });

  const provider = await recoveryProvider(config, connector);
  const result = await provider.request({
    method: 'wallet_setupRecovery' as never,
    params: [{ recoveries, threshold, capabilities }] as never,
  });

  return result as setupRecovery.ReturnType;
}

// ============================================================================
// cancelRecovery
// ============================================================================

export namespace cancelRecovery {
  export type Parameters<config extends Config = Config> = {
    address?: Address;
    connector?: Connector;
    /** The ceremony's request id, the same on every chain */
    requestId: Hex;
    /**
     * Passed to the wallet, which does not use it: the cancel is one owner signature, relayed by
     * JAW, so there is no transaction to pay for.
     */
    capabilities?: RequestCapabilities;
  };

  export type ReturnType = RecoveryCancelResult;
  export type ErrorType = Error;
}

/**
 * Vetoes a pending recovery request on every chain it reached.
 * This calls wallet_cancelRecovery on the connected wallet. The result is the
 * relayed batch and `networks`: every network of the request, with whether the
 * cancel was sent there or why it was skipped.
 *
 * @example
 * ```ts
 * await Actions.cancelRecovery(config, { requestId: '0x...' });
 * ```
 */
export async function cancelRecovery<config extends Config>(
  config: config,
  parameters: cancelRecovery.Parameters<config>
): Promise<cancelRecovery.ReturnType> {
  const { address, connector, requestId, capabilities } = parameters;

  // The veto is one signature relayed to every chain the request is pending
  // on, so the connector is never switched.
  await getConnectorClient(config, {
    account: address,
    connector: liveConnector(config, connector) ?? restoredConnector(config),
    assertChainId: false,
  });

  const provider = await recoveryProvider(config, connector);
  const result = await provider.request({
    method: 'wallet_cancelRecovery' as never,
    params: [{ requestId, capabilities }] as never,
  });

  return result as cancelRecovery.ReturnType;
}

// ============================================================================
// getRecovery
// ============================================================================

export namespace getRecovery {
  export type Parameters<config extends Config = Config> = {
    /** The account to read, whichever account is connected; the connected account when left out */
    address?: Address;
    connector?: Connector;
  };

  export type ReturnType = RecoveryState;
  export type ErrorType = Error;
}

/**
 * Gets the recovery state of an account: the config on every supported chain,
 * in `pending` its requests open somewhere (collecting approvals, waiting out
 * their delay, with a cancel that did not land, or held by a network's
 * manager whatever the backend says), and in `closedWithValidApprovals` those
 * closed everywhere whose guardian approvals have not expired; newest first.
 *
 * This calls wallet_getRecovery on the connector given, else on the JAW
 * wallet: the connected one when it is JAW, else the JAW connector in the
 * config. Another wallet does not serve the method, so it is never asked. An
 * explicit address is read as it is, whichever account is connected and even
 * when none is, including while a connection restored from storage waits for
 * `reconnect()`. With no address, the connected account is read.
 */
export async function getRecovery<config extends Config>(
  config: config,
  parameters: getRecovery.Parameters<config> = {}
): Promise<getRecovery.ReturnType> {
  const { address, connector } = parameters;

  const target = connector ? (liveConnector(config, connector) ?? connector) : jawConnector(config);

  // Account-level backend read, so there is no chain to be on. Only the
  // connected account needs a connection to be read: the JAW wallet connected
  // fills it in, and another wallet's is named.
  let account = address;
  if (!account) {
    const connected = connectedConnector(config);
    if (!connected) throw new ConnectorNotConnectedError();
    const client = await getConnectorClient(config, { connector: restoredConnector(config), assertChainId: false });
    if (connected.uid !== target.uid) account = client.account.address;
  }

  const provider = (await target.getProvider()) as EIP1193Provider;
  const result = await provider.request({
    method: 'wallet_getRecovery' as never,
    params: [{ address: account }] as never,
  });

  return result as getRecovery.ReturnType;
}

// ============================================================================
// Recovery ceremony connectors
// ============================================================================

/**
 * The connector instance the config holds for `connector`. A connection
 * restored from storage holds, until `reconnect()` runs, a plain copy of its
 * connector (its id, name, type and uid) with no methods, while the config's
 * connector list holds the instances. Matched by uid, then by id: a copy saved
 * on an earlier page load carries a uid no instance of this one has. When the
 * uid matches none and more than one instance has the id, which one the
 * connection was made with cannot be told, so this throws.
 */
function liveConnector(config: Config, connector: Connector | undefined): Connector | undefined {
  if (!connector) return undefined;
  if (typeof connector.getProvider === 'function') return connector;
  const byUid = config.connectors.find((candidate) => candidate.uid === connector.uid);
  if (byUid) return byUid;
  const byId = config.connectors.filter((candidate) => candidate.id === connector.id);
  if (byId.length > 1) {
    throw new Error(
      `More than one ${connector.name} connector is configured and none matches the connection; pass the one to use as \`connector\``
    );
  }
  return byId[0];
}

/**
 * The instance for the connected connector while the state holds its restored
 * copy, so `getConnectorClient` reaches a provider before `reconnect()` runs;
 * undefined once the state holds the instance, or with no connection.
 */
function restoredConnector(config: Config): Connector | undefined {
  const stored = config.state.current ? config.state.connections.get(config.state.current)?.connector : undefined;
  return stored && typeof stored.getProvider !== 'function' ? liveConnector(config, stored) : undefined;
}

/** The connected connector, as the instance the config holds even before `reconnect()` runs. */
function connectedConnector(config: Config): Connector | undefined {
  const stored = config.state.current ? config.state.connections.get(config.state.current)?.connector : undefined;
  return liveConnector(config, stored);
}

/**
 * The connected JAW connector, for a method that needs no connection: the
 * instance the connection names, or, when its stored uid matches none and
 * more than one JAW connector is configured, the first of them, since any JAW
 * connector serves such a method. Undefined when the connection is not JAW,
 * or there is none.
 */
function connectedJawConnector(config: Config): Connector | undefined {
  const stored = config.state.current ? config.state.connections.get(config.state.current)?.connector : undefined;
  if (stored?.id !== 'jaw') return undefined;
  if (typeof stored.getProvider === 'function') return stored;
  return (
    config.connectors.find((candidate) => candidate.uid === stored.uid) ??
    config.connectors.find((candidate) => candidate.id === 'jaw')
  );
}

/**
 * The connector a ceremony method goes to: the one given, else the connected
 * one when it is JAW, else the first JAW connector in the config. The
 * recovering user and most guardians are not connected, so unlike
 * getConnectorClient this needs no connection, and a connection restored from
 * storage that matches no JAW connector by uid never makes it fail.
 */
function jawConnector(config: Config, connector?: Connector): Connector {
  if (connector) return liveConnector(config, connector) ?? connector;
  const resolved = connectedJawConnector(config) ?? config.connectors.find((c) => c.id === 'jaw');
  if (!resolved) throw new Error('No JAW connector in the wagmi config');
  return resolved;
}

async function jawProvider(config: Config, connector?: Connector): Promise<EIP1193Provider> {
  return (await jawConnector(config, connector).getProvider()) as EIP1193Provider;
}

// ============================================================================
// startRecovery
// ============================================================================

export namespace startRecovery {
  export type Parameters<config extends Config = Config> = {
    /** The account to recover, when the app knows it; absent, the wallet asks */
    account?: Address;
    connector?: Connector;
  };

  export type ReturnType = CreatedCeremony;
  export type ErrorType = Error;
}

/**
 * Opens a recovery request for an account whose passkey is lost.
 * This calls wallet_startRecovery on the JAW wallet, which creates a new
 * passkey and the request the guardians approve. Needs no connection: the
 * recovering user has no account to connect.
 *
 * @example
 * ```ts
 * const { requestId } = await Actions.startRecovery(config, { account: '0x...' });
 * ```
 */
export async function startRecovery<config extends Config>(
  config: config,
  parameters: startRecovery.Parameters<config> = {}
): Promise<startRecovery.ReturnType> {
  const { account, connector } = parameters;

  const provider = await jawProvider(config, connector);
  const result = await provider.request({
    method: 'wallet_startRecovery' as never,
    params: [{ account }] as never,
  });

  return result as startRecovery.ReturnType;
}

// ============================================================================
// getRecoveryStatus
// ============================================================================

export namespace getRecoveryStatus {
  export type Parameters<config extends Config = Config> = {
    /** The request id, the same on every chain */
    requestId: Hex;
    connector?: Connector;
  };

  export type ReturnType = Ceremony;
  export type ErrorType = Error;
}

/**
 * Gets the progress of a recovery request: the approvals collected so far and
 * its state on every chain.
 * This calls wallet_getRecoveryStatus on the JAW wallet. Needs no connection.
 *
 * @example
 * ```ts
 * const ceremony = await Actions.getRecoveryStatus(config, { requestId: '0x...' });
 * ```
 */
export async function getRecoveryStatus<config extends Config>(
  config: config,
  parameters: getRecoveryStatus.Parameters<config>
): Promise<getRecoveryStatus.ReturnType> {
  const { requestId, connector } = parameters;

  const provider = await jawProvider(config, connector);
  const result = await provider.request({
    method: 'wallet_getRecoveryStatus' as never,
    params: [{ requestId }] as never,
  });

  return result as getRecoveryStatus.ReturnType;
}

// ============================================================================
// approveRecovery
// ============================================================================

export namespace approveRecovery {
  export type Parameters<config extends Config = Config> = {
    /** The request id, from the link the recovering user shared */
    requestId: Hex;
    connector?: Connector;
    /**
     * API key for the recovery backend. Required when the guardian approves
     * with a wallet other than JAW; the JAW wallet uses its own.
     */
    apiKey?: string;
  };

  export type ReturnType = CeremonyApproval;
  export type ErrorType = Error;
}

/**
 * Approves a recovery request as one of its guardians.
 *
 * With the JAW connector (the one given, else the connected one, else the
 * first one in the config), this calls wallet_approveRecovery, which signs the
 * guardian in when needed and needs no connection. With any other wallet, that
 * wallet must be connected: it signs the request's typed data and the approval
 * is posted with `apiKey`.
 *
 * @example
 * ```ts
 * // A guardian with a JAW passkey
 * await Actions.approveRecovery(config, { requestId: '0x...' });
 *
 * // A guardian with the connected injected wallet
 * await Actions.approveRecovery(config, { requestId: '0x...', apiKey: 'xxx' });
 * ```
 */
export async function approveRecovery<config extends Config>(
  config: config,
  parameters: approveRecovery.Parameters<config>
): Promise<approveRecovery.ReturnType> {
  const { requestId, connector, apiKey } = parameters;

  // The JAW wallet approves with no connection, so a stored JAW connection goes to a JAW connector
  // whatever uid it carries; another wallet signs through its connection, which must name its own.
  const target =
    (connector ? liveConnector(config, connector) : undefined) ??
    connector ??
    connectedJawConnector(config) ??
    connectedConnector(config) ??
    jawConnector(config);
  if (target.id === 'jaw') {
    const provider = (await target.getProvider()) as EIP1193Provider;
    const result = await provider.request({
      method: 'wallet_approveRecovery' as never,
      params: [{ requestId }] as never,
    });
    return result as approveRecovery.ReturnType;
  }

  // The recovery backend needs a key, and only the JAW wallet carries its own.
  if (!apiKey) throw new Error('approveRecovery: apiKey is required to approve with a wallet other than JAW');

  // The typed data's domain has no chainId, so the wallet's chain does not matter.
  const client = await getConnectorClient(config, { connector: target, assertChainId: false });
  const account = client.account;
  if (!account) throw new ConnectorNotConnectedError();

  return await approveRecoveryWithSigner({
    requestId,
    apiKey,
    signer: {
      address: account.address,
      signTypedData: (typedData) => signTypedData(client, { ...typedData, account }),
    },
  });
}

// ============================================================================
// disconnect
// ============================================================================

export namespace disconnect {
  export type Parameters = {
    /** Specific connector to disconnect from. If omitted, disconnects active connector. */
    connector?: Connector;
  };

  export type ReturnType = void;
  export type ErrorType = Error;
}

/**
 * Disconnects from the wallet.
 *
 * @example
 * ```ts
 * // Disconnect active connector
 * await Actions.disconnect(config);
 *
 * // Disconnect specific connector
 * await Actions.disconnect(config, { connector: jawWallet({ apiKey: 'xxx' }) });
 * ```
 */
export async function disconnect<config extends Config>(
  config: config,
  parameters: disconnect.Parameters = {}
): Promise<disconnect.ReturnType> {
  const { connector } = parameters;
  await wagmiDisconnect(config, { connector });
}

// ============================================================================
// getAssets
// ============================================================================

export namespace getAssets {
  export type Parameters<config extends Config = Config> = {
    /** Address of the account to get assets for */
    address?: Address;
    chainId?: number;
    connector?: Connector;
    /** Narrows results to specified chain IDs (hex format like "0x1") */
    chainFilter?: string[];
    /** Restricts results by asset category */
    assetTypeFilter?: AssetType[];
    /** Filters by specific assets per chain */
    assetFilter?: AssetFilter;
  };

  export type ReturnType = WalletGetAssetsResponse;
  export type ErrorType = Error;
}

/**
 * Gets the assets for an address.
 * This calls wallet_getAssets on the connected wallet.
 *
 * @example
 * ```ts
 * const assets = await Actions.getAssets(config, {
 *   chainFilter: ['0x1', '0xa'], // Mainnet and Optimism
 * });
 * ```
 */
export async function getAssets<config extends Config>(
  config: config,
  parameters: getAssets.Parameters<config> = {}
): Promise<getAssets.ReturnType> {
  const { address, chainId, connector, chainFilter, assetTypeFilter, assetFilter } = parameters;

  // Multi-chain read scoped by chainFilter — no need for the connector to be
  // on chainId.
  const client = await getConnectorClient(config, {
    account: address,
    chainId,
    connector,
    assertChainId: false,
  });

  const result = await client.request({
    method: 'wallet_getAssets' as never,
    params: [
      {
        account: address,
        chainFilter,
        assetTypeFilter,
        assetFilter,
      },
    ] as never,
  });

  return result as getAssets.ReturnType;
}

// ============================================================================
// getCapabilities
// ============================================================================

/** Response type for wallet_getCapabilities (EIP-5792) */
export type WalletGetCapabilitiesResponse = Record<Hex, Record<string, unknown>>;

export namespace getCapabilities {
  export type Parameters<config extends Config = Config> = {
    /** Address of the account to get capabilities for (optional) */
    address?: Address;
    chainId?: number;
    connector?: Connector;
    /** Filter by specific chain IDs (hex format like "0x1") */
    chainFilter?: Hex[];
  };

  export type ReturnType = WalletGetCapabilitiesResponse;
  export type ErrorType = Error;
}

/**
 * Gets the wallet capabilities for an address.
 * This calls wallet_getCapabilities on the wallet (EIP-5792).
 * Can be called without a connected account.
 *
 * @example
 * ```ts
 * // Get capabilities for all chains
 * const capabilities = await Actions.getCapabilities(config, {});
 *
 * // Get capabilities for specific address
 * const capabilities = await Actions.getCapabilities(config, {
 *   address: '0x...',
 * });
 *
 * // Get capabilities filtered by chains
 * const capabilities = await Actions.getCapabilities(config, {
 *   chainFilter: ['0x1', '0xa'], // Mainnet and Optimism
 * });
 * ```
 */
export async function getCapabilities<config extends Config>(
  config: config,
  parameters: getCapabilities.Parameters<config> = {}
): Promise<getCapabilities.ReturnType> {
  const { address, chainId, connector, chainFilter } = parameters;

  // Multi-chain read scoped by chainFilter — no need for the connector to be
  // on chainId.
  const client = await getConnectorClient(config, {
    account: address,
    chainId,
    connector,
    assertChainId: false,
  });

  const result = await client.request({
    method: 'wallet_getCapabilities' as never,
    params: [address, chainFilter] as never,
  });

  return result as getCapabilities.ReturnType;
}

// ============================================================================
// sign
// ============================================================================

export namespace sign {
  export type Parameters<config extends Config = Config> = {
    address?: Address;
    chainId?: number;
    connector?: Connector;
    /** The signing request - supports personal sign (0x45) and typed data (0x01) */
    request: PersonalSignRequestData | TypedDataRequestData;
  };

  export type ReturnType = Hex;
  export type ErrorType = Error;
}

/**
 * Signs a message using the wallet_sign method (ERC-7871).
 * This is a unified signing method that combines personal_sign and eth_signTypedData_v4.
 *
 * @example
 * ```ts
 * // Personal sign (EIP-191)
 * const signature = await Actions.sign(config, {
 *   request: {
 *     type: '0x45',
 *     data: { message: 'Hello World' },
 *   },
 * });
 *
 * // Typed data sign (EIP-712)
 * const signature = await Actions.sign(config, {
 *   request: {
 *     type: '0x01',
 *     data: {
 *       types: { ... },
 *       primaryType: 'Mail',
 *       domain: { ... },
 *       message: { ... },
 *     },
 *   },
 * });
 * ```
 */
export async function sign<config extends Config>(
  config: config,
  parameters: sign.Parameters<config>
): Promise<sign.ReturnType> {
  const { address, chainId, connector, request } = parameters;

  // The wallet resolves the target chain from the hex chainId in params
  // (ERC-7871) — the connector does not need to be switched to that chain.
  const client = await getConnectorClient(config, {
    account: address,
    chainId,
    connector,
    assertChainId: false,
  });

  const result = await client.request({
    method: 'wallet_sign' as never,
    params: [
      {
        request,
        address,
        chainId: chainId ? `0x${chainId.toString(16)}` : undefined,
      },
    ] as never,
  });

  return result as sign.ReturnType;
}

// ============================================================================
// getCallsHistory
// ============================================================================

export namespace getCallsHistory {
  export type Parameters<config extends Config = Config> = {
    /** Address of the account to get calls history for (required when not connected) */
    address?: Address;
    chainId?: number;
    connector?: Connector;
    /** Optional index cursor for pagination */
    index?: number;
    /** Maximum number of bundles to return (default: 20) */
    limit?: number;
    /** Sort direction based on index (default: 'desc' - newest first) */
    sort?: 'asc' | 'desc';
  };

  export type ReturnType = WalletGetCallsHistoryResponse;
  export type ErrorType = Error;
}

/**
 * Gets the calls history for an address.
 * This calls wallet_getCallsHistory on the wallet.
 * Can be called without a connected account if address is provided.
 *
 * @example
 * ```ts
 * // Get calls history for connected account
 * const history = await Actions.getCallsHistory(config, {});
 *
 * // Get calls history for specific address (works without connection)
 * const history = await Actions.getCallsHistory(config, {
 *   address: '0x...',
 * });
 *
 * // With pagination
 * const history = await Actions.getCallsHistory(config, {
 *   address: '0x...',
 *   limit: 10,
 *   sort: 'desc',
 * });
 * ```
 */
export async function getCallsHistory<config extends Config>(
  config: config,
  parameters: getCallsHistory.Parameters<config> = {}
): Promise<getCallsHistory.ReturnType> {
  const { address, chainId, connector, index, limit, sort } = parameters;

  // chainId here is a history filter, not a routing target — no need for the
  // connector to be on that chain.
  const client = await getConnectorClient(config, {
    account: address,
    chainId,
    connector,
    assertChainId: false,
  });

  const result = await client.request({
    method: 'wallet_getCallsHistory' as never,
    params: [
      {
        address,
        chainId,
        index,
        limit,
        sort,
      },
    ] as never,
  });

  return result as getCallsHistory.ReturnType;
}

// ============================================================================
// addFunds
// ============================================================================

export namespace addFunds {
  export type Parameters<config extends Config = Config> = {
    address?: Address;
    connector?: Connector;
    /**
     * Chain the receive QR pins via EIP-681. Defaults to the first entry of
     * `chains`, then the connected chain. Not a routing target: nothing is
     * sent, so the connector does not have to be on it.
     */
    chainId?: number;
    /**
     * Chains your app accepts deposits on, narrowing the chain row on the
     * screen to these. Defaults to every chain the address works on.
     *
     * Worth sending whenever your app only credits deposits on certain
     * networks: the default is true of a smart account, but it invites a
     * deposit your app will not see. Order it with your primary chain first —
     * that is the one the QR pins when no `chainId` comes with it.
     */
    chains?: number[];
  };

  /**
   * Always null. Deposits land off-app, so the wallet has no outcome to report
   * and the user closing the screen is the normal finish.
   */
  export type ReturnType = null;
  export type ErrorType = Error;
}

/**
 * Opens the wallet's receive screen: the chains the account accepts deposits on,
 * an EIP-681 QR, and the address itself.
 *
 * The destination is always the connected account, resolved by the wallet. It
 * cannot be passed in — `address` here selects which connected account to act
 * as, exactly as in the other actions.
 *
 * @example
 * ```ts
 * await Actions.addFunds(config);
 * ```
 */
export async function addFunds<config extends Config>(
  config: config,
  parameters: addFunds.Parameters<config> = {}
): Promise<addFunds.ReturnType> {
  const { address, chainId, chains, connector } = parameters;

  // chainId picks which chain the QR names, so the connector does not need to
  // be on it — the address is the same on every chain either way.
  const client = await getConnectorClient(config, {
    account: address,
    // Not `chainId ?? chains?.[0]`: this selects the client, and `chains` names
    // where deposits are accepted, not where to act. The wallet picks the QR's
    // chain from the list itself.
    chainId,
    connector,
    assertChainId: false,
  });

  await client.request({
    method: 'wallet_addFunds' as never,
    params: [{ chainId, chains }] as never,
  });

  return null;
}
