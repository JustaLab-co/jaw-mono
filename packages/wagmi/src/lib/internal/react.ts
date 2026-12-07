'use client';

import { useEffect, useMemo, useRef } from 'react';
import { type Config, type ResolvedRegister, useAccount, useChainId, useConfig, useConnectors } from 'wagmi';
import { type UseMutationParameters, type UseQueryParameters, type UseQueryReturnType } from 'wagmi/query';
import {
  type QueryKey,
  type UseMutationResult,
  useMutation,
  useQuery,
  useQueryClient,
  skipToken,
} from '@tanstack/react-query';
import type { EIP1193Provider } from 'viem';
import { describeRecoveryError } from '@jaw.id/core';
import {
  connect,
  disconnect,
  grantPermissions,
  getPermissions,
  revokePermissions,
  setupRecovery,
  cancelRecovery,
  getRecovery,
  startRecovery,
  getRecoveryStatus,
  approveRecovery,
  getAssets,
  getCapabilities,
  sign,
  getCallsHistory,
  addFunds,
} from './core.js';
import {
  getPermissionsQueryKey,
  getRecoveryQueryKey,
  getRecoveryStatusQueryKey,
  getAssetsQueryKey,
  getCapabilitiesQueryKey,
  getCallsHistoryQueryKey,
} from './query.js';

/**
 * The `enabled` a query hook hands TanStack Query: off while the hook cannot
 * read yet, else what the app set, a boolean or a function of the query that
 * TanStack Query calls on each check.
 */
function gate<Enabled>(ready: boolean, enabled: Enabled | undefined): Enabled | boolean {
  if (!ready) return false;
  return enabled ?? true;
}

/** Whether a value is an object, not null and not an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The `stored` a recovery failure carries, on the error, its `data` or a `cause`; undefined when none says. */
function storedOf(error: unknown, depth = 0): boolean | null | undefined {
  if (!isRecord(error) || depth > 3) return undefined;
  for (const fields of [error, error.data]) {
    if (isRecord(fields) && 'stored' in fields && (fields.stored === null || typeof fields.stored === 'boolean')) {
      return fields.stored;
    }
  }
  return storedOf(error.cause, depth + 1);
}

/**
 * Whether a recovery change that failed may have landed anyway, so the reads
 * it touches are read again as after a success: the failure says the work was
 * kept (`stored` true, or a request open without its passkey linked), or that
 * it cannot tell (`stored` null).
 */
function mayHaveLanded(error: unknown): boolean {
  if (describeRecoveryError(error).stored === true) return true;
  return storedOf(error) === null;
}

/**
 * When the reads a recovery change touches are read again after the one made
 * at the wallet's answer, in ms from that answer. A relayed setup or cancel,
 * and a request an approval queued, land on their networks seconds after the
 * answer, so the read made at it can still show the state before them.
 */
const LANDING_READS_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000];

/**
 * Reads the given queries again over the minute after a recovery change was
 * answered, so the change shows once it lands. The reads stop after the last
 * of LANDING_READS_MS, or when the component that made the change unmounts;
 * a change answered once it unmounted schedules none.
 */
function useLandingReads(): (queryKeys: readonly QueryKey[]) => void {
  const queryClient = useQueryClient();
  const mounted = useRef(false);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());

  useEffect(() => {
    mounted.current = true;
    const scheduled = timers.current;
    return () => {
      mounted.current = false;
      for (const timer of scheduled) clearTimeout(timer);
      scheduled.clear();
    };
  }, []);

  return (queryKeys) => {
    if (!mounted.current) return;
    for (const delay of LANDING_READS_MS) {
      const timer = setTimeout(() => {
        timers.current.delete(timer);
        // A read still on its way is left to finish: the next one comes soon enough.
        for (const queryKey of queryKeys) void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
      }, delay);
      timers.current.add(timer);
    }
  };
}

// ============================================================================
// useConnect
// ============================================================================

export namespace useConnect {
  export type Parameters<config extends Config = Config, context = unknown> = {
    config?: config;
    mutation?: UseMutationParameters<connect.ReturnType, connect.ErrorType, connect.Parameters, context> | undefined;
  };

  export type ReturnType<context = unknown> = UseMutationResult<
    connect.ReturnType,
    connect.ErrorType,
    connect.Parameters,
    context
  >;
}

/**
 * Hook to connect to the wallet with optional capabilities.
 *
 * @example
 * ```tsx
 * const { mutate, data, isPending } = useConnect();
 *
 * // Basic connect
 * mutate({ connector: jawWallet({ apiKey: 'xxx' }) });
 *
 * // Connect with capabilities (subname issuance)
 * mutate({
 *   connector: jawWallet({ apiKey: 'xxx' }),
 *   capabilities: {
 *     subnameTextRecords: [
 *       { key: 'avatar', value: 'https://example.com/avatar.png' },
 *     ],
 *   },
 * });
 * ```
 */
export function useConnect<config extends Config = ResolvedRegister['config'], context = unknown>(
  parameters: useConnect.Parameters<config, context> = {}
): useConnect.ReturnType<context> {
  const { mutation } = parameters;
  const config = useConfig(parameters as { config?: Config });

  return useMutation({
    ...mutation,
    mutationFn: async (variables) => {
      return connect(config, variables);
    },
    mutationKey: ['connect'],
  }) as useConnect.ReturnType<context>;
}

// ============================================================================
// useGrantPermissions
// ============================================================================

export namespace useGrantPermissions {
  export type Parameters<config extends Config = Config, context = unknown> = {
    config?: config;
    mutation?:
      | UseMutationParameters<
          grantPermissions.ReturnType,
          grantPermissions.ErrorType,
          grantPermissions.Parameters<config>,
          context
        >
      | undefined;
  };

  export type ReturnType<config extends Config = Config, context = unknown> = UseMutationResult<
    grantPermissions.ReturnType,
    grantPermissions.ErrorType,
    grantPermissions.Parameters<config>,
    context
  >;
}

/**
 * Hook to grant permissions to a spender address.
 *
 * @example
 * ```tsx
 * const { mutate, data, isPending } = useGrantPermissions();
 *
 * mutate({
 *   expiry: Math.floor(Date.now() / 1000) + 3600, // 1 hour
 *   spender: '0x...',
 *   permissions: {
 *     calls: [{ target: '0x...', functionSignature: 'transfer(address,uint256)' }],
 *     spends: [{ token: '0x...', allowance: '1000000000000000000', unit: 'hour', multiplier: 1 }],
 *   },
 * });
 * ```
 */
export function useGrantPermissions<config extends Config = ResolvedRegister['config'], context = unknown>(
  parameters: useGrantPermissions.Parameters<config, context> = {}
): useGrantPermissions.ReturnType<config, context> {
  const { mutation } = parameters;
  const config = useConfig(parameters as { config?: Config });

  return useMutation({
    ...mutation,
    mutationFn: async (variables) => {
      return grantPermissions(config, variables);
    },
    mutationKey: ['grantPermissions'],
  }) as useGrantPermissions.ReturnType<config, context>;
}

// ============================================================================
// useRevokePermissions
// ============================================================================

export namespace useRevokePermissions {
  export type Parameters<config extends Config = Config, context = unknown> = {
    config?: config;
    mutation?:
      | UseMutationParameters<
          revokePermissions.ReturnType,
          revokePermissions.ErrorType,
          revokePermissions.Parameters<config>,
          context
        >
      | undefined;
  };

  export type ReturnType<config extends Config = Config, context = unknown> = UseMutationResult<
    revokePermissions.ReturnType,
    revokePermissions.ErrorType,
    revokePermissions.Parameters<config>,
    context
  >;
}

/**
 * Hook to revoke a permission by its ID.
 *
 * @example
 * ```tsx
 * const { mutate, isPending } = useRevokePermissions();
 *
 * mutate({
 *   id: '0x...', // permission hash
 * });
 * ```
 */
export function useRevokePermissions<config extends Config = ResolvedRegister['config'], context = unknown>(
  parameters: useRevokePermissions.Parameters<config, context> = {}
): useRevokePermissions.ReturnType<config, context> {
  const { mutation } = parameters;
  const config = useConfig(parameters as { config?: Config });

  return useMutation({
    ...mutation,
    mutationFn: async (variables) => {
      return revokePermissions(config, variables);
    },
    mutationKey: ['revokePermissions'],
  }) as useRevokePermissions.ReturnType<config, context>;
}

// ============================================================================
// usePermissions
// ============================================================================

export namespace usePermissions {
  export type Parameters<
    config extends Config = Config,
    selectData = getPermissions.ReturnType,
  > = getPermissions.Parameters<config> & {
    config?: config;
    query?:
      | Omit<
          UseQueryParameters<
            getPermissions.ReturnType,
            getPermissions.ErrorType,
            selectData,
            getPermissionsQueryKey.Value<config>
          >,
          'gcTime' | 'staleTime'
        >
      | undefined;
  };

  export type ReturnType<selectData = getPermissions.ReturnType> = UseQueryReturnType<
    selectData,
    getPermissions.ErrorType
  >;
}

/**
 * Hook to get the current permissions for an account.
 * Automatically updates when permissions change.
 *
 * @example
 * ```tsx
 * const { data: permissions, isLoading } = usePermissions();
 *
 * // With specific address (works even when not connected)
 * const { data } = usePermissions({ address: '0x...' });
 * ```
 */
export function usePermissions<
  config extends Config = ResolvedRegister['config'],
  selectData = getPermissions.ReturnType,
>(parameters: usePermissions.Parameters<config, selectData> = {}): usePermissions.ReturnType<selectData> {
  const { query = {}, ...rest } = parameters;

  const config = useConfig(rest as { config?: Config });
  const queryClient = useQueryClient();
  const chainId = useChainId({ config });
  const { address: connectedAddress, connector, status } = useAccount({ config });
  const connectors = useConnectors({ config });
  // Use account connector if connected, otherwise find JAW connector from available connectors
  const jawConnector = connectors.find((c) => c.id === 'jaw');
  const activeConnector = parameters.connector ?? connector ?? jawConnector;

  // Use explicit address if provided, otherwise fall back to connected address
  const targetAddress = parameters.address ?? connectedAddress;

  // Enable query if:
  // 1. Connected (existing behavior), OR
  // 2. Explicit address provided AND connector available (disconnected query)
  const isConnected = status === 'connected' || (status === 'reconnecting' && activeConnector?.getProvider);
  const canQueryDisconnected = Boolean(targetAddress && activeConnector?.getProvider);

  const enabled = gate(Boolean(isConnected || canQueryDisconnected), query.enabled);

  const queryKey = useMemo(
    () =>
      getPermissionsQueryKey({
        address: targetAddress,
        chainId: parameters.chainId ?? chainId,
        connector: activeConnector,
      }),
    [targetAddress, chainId, parameters.chainId, activeConnector]
  );

  // Set up event listener for permission changes
  const providerRef = useRef<EIP1193Provider | undefined>(undefined);
  const handlerRef = useRef<((event: { type: string }) => void) | undefined>(undefined);

  useEffect(() => {
    if (!activeConnector) return;

    let mounted = true;

    void (async () => {
      const provider = (await activeConnector.getProvider?.()) as EIP1193Provider | undefined;
      if (!mounted || !provider) return;

      providerRef.current = provider;

      const handleMessage = (event: { type: string }) => {
        if (event.type !== 'permissionsChanged') return;
        queryClient.invalidateQueries({ queryKey });
      };

      handlerRef.current = handleMessage;
      provider.on('message', handleMessage as never);
    })();

    return () => {
      mounted = false;
      if (providerRef.current && handlerRef.current) {
        providerRef.current.removeListener?.('message', handlerRef.current as never);
      }
    };
  }, [activeConnector, queryClient, queryKey]);

  return useQuery({
    ...query,
    enabled,
    gcTime: 0,
    queryFn: activeConnector
      ? async () => {
          // When connected, use the standard flow
          if (isConnected) {
            return getPermissions(config, {
              ...rest,
              connector: activeConnector,
            });
          }
          // When disconnected but have address, make direct provider call
          const provider = (await activeConnector.getProvider?.()) as EIP1193Provider | undefined;
          if (!provider) throw new Error('Provider not available');
          if (!targetAddress) throw new Error('Address is required when not connected');

          return provider.request({
            method: 'wallet_getPermissions' as never,
            params: [{ address: targetAddress }] as never,
          }) as Promise<getPermissions.ReturnType>;
        }
      : skipToken,
    queryKey,
    staleTime: Number.POSITIVE_INFINITY,
  }) as usePermissions.ReturnType<selectData>;
}

// ============================================================================
// useSetupRecovery
// ============================================================================

export namespace useSetupRecovery {
  export type Parameters<config extends Config = Config, context = unknown> = {
    config?: config;
    mutation?:
      | UseMutationParameters<
          setupRecovery.ReturnType,
          setupRecovery.ErrorType,
          setupRecovery.Parameters<config>,
          context
        >
      | undefined;
  };

  export type ReturnType<config extends Config = Config, context = unknown> = UseMutationResult<
    setupRecovery.ReturnType,
    setupRecovery.ErrorType,
    setupRecovery.Parameters<config>,
    context
  >;
}

/**
 * Hook to set up or edit recovery for the connected account. The app passes
 * the whole end state, every method and the threshold; the wallet shows the
 * account's current config and the changes, and the user approves or declines.
 * Nothing on that screen is editable. The wallet answers once the change is
 * relayed, before it lands: every `useRecovery` query is invalidated then, and
 * again over the next minute while this hook stays mounted, so the new config
 * shows once it lands without the app doing anything.
 *
 * @example
 * ```tsx
 * const { mutate, data, isPending } = useSetupRecovery();
 *
 * // Two guardians, both of whom must approve
 * mutate({
 *   recoveries: [
 *     { commitment: '0x...', delay: 48 * 3600 },
 *     { commitment: '0x...', delay: 48 * 3600 },
 *   ],
 *   threshold: 2,
 * });
 * ```
 */
export function useSetupRecovery<config extends Config = ResolvedRegister['config'], context = unknown>(
  parameters: useSetupRecovery.Parameters<config, context> = {}
): useSetupRecovery.ReturnType<config, context> {
  const { mutation } = parameters;
  const config = useConfig(parameters as { config?: Config });
  const queryClient = useQueryClient();
  const readUntilLanded = useLandingReads();

  return useMutation({
    ...mutation,
    mutationFn: async (variables) => {
      return setupRecovery(config, variables);
    },
    mutationKey: ['setupRecovery'],
    // The permissions hooks wait for a `permissionsChanged` event nothing
    // emits. Invalidating here is what that listener was for.
    onSuccess: (...args) => {
      void queryClient.invalidateQueries({ queryKey: ['recovery'] });
      readUntilLanded([['recovery']]);
      return mutation?.onSuccess?.(...args);
    },
    // A change whose failure says it was kept, or cannot tell, is read again too.
    onError: (...args) => {
      if (mayHaveLanded(args[0])) {
        void queryClient.invalidateQueries({ queryKey: ['recovery'] });
        readUntilLanded([['recovery']]);
      }
      return mutation?.onError?.(...args);
    },
  }) as useSetupRecovery.ReturnType<config, context>;
}

// ============================================================================
// useCancelRecovery
// ============================================================================

export namespace useCancelRecovery {
  export type Parameters<config extends Config = Config, context = unknown> = {
    config?: config;
    mutation?:
      | UseMutationParameters<
          cancelRecovery.ReturnType,
          cancelRecovery.ErrorType,
          cancelRecovery.Parameters<config>,
          context
        >
      | undefined;
  };

  export type ReturnType<config extends Config = Config, context = unknown> = UseMutationResult<
    cancelRecovery.ReturnType,
    cancelRecovery.ErrorType,
    cancelRecovery.Parameters<config>,
    context
  >;
}

/**
 * Hook to veto a pending recovery request on every chain it reached. Its data
 * is the relayed batch and `networks`: every network of the request, with
 * whether the cancel was sent there or why it was skipped. The wallet answers
 * once the cancel is relayed, seconds before it lands. On success, or a
 * failure that says the cancel was kept or cannot tell, every `useRecovery`
 * query and the `useRecoveryStatus` query of that request are invalidated
 * then, and again over the next minute while this hook stays mounted, so the
 * request leaves `pending` once the cancel lands.
 *
 * @example
 * ```tsx
 * const { mutate, isPending } = useCancelRecovery();
 *
 * mutate({ requestId: '0x...' });
 * ```
 */
export function useCancelRecovery<config extends Config = ResolvedRegister['config'], context = unknown>(
  parameters: useCancelRecovery.Parameters<config, context> = {}
): useCancelRecovery.ReturnType<config, context> {
  const { mutation } = parameters;
  const config = useConfig(parameters as { config?: Config });
  const queryClient = useQueryClient();
  const readUntilLanded = useLandingReads();

  return useMutation({
    ...mutation,
    mutationFn: async (variables) => {
      return cancelRecovery(config, variables);
    },
    mutationKey: ['cancelRecovery'],
    onSuccess: (...args) => {
      const [, variables] = args;
      const status = getRecoveryStatusQueryKey({ requestId: variables.requestId });
      void queryClient.invalidateQueries({ queryKey: ['recovery'] });
      void queryClient.invalidateQueries({ queryKey: status });
      readUntilLanded([['recovery'], status]);
      return mutation?.onSuccess?.(...args);
    },
    onError: (...args) => {
      const [error, variables] = args;
      if (mayHaveLanded(error)) {
        const status = getRecoveryStatusQueryKey({ requestId: variables.requestId });
        void queryClient.invalidateQueries({ queryKey: ['recovery'] });
        void queryClient.invalidateQueries({ queryKey: status });
        readUntilLanded([['recovery'], status]);
      }
      return mutation?.onError?.(...args);
    },
  }) as useCancelRecovery.ReturnType<config, context>;
}

// ============================================================================
// useRecovery
// ============================================================================

export namespace useRecovery {
  export type Parameters<
    config extends Config = Config,
    selectData = getRecovery.ReturnType,
  > = getRecovery.Parameters<config> & {
    config?: config;
    query?:
      | Omit<
          UseQueryParameters<
            getRecovery.ReturnType,
            getRecovery.ErrorType,
            selectData,
            getRecoveryQueryKey.Value<config>
          >,
          'gcTime' | 'staleTime'
        >
      | undefined;
  };

  export type ReturnType<selectData = getRecovery.ReturnType> = UseQueryReturnType<selectData, getRecovery.ErrorType>;
}

/**
 * Hook to get the recovery state of an account: the config on every supported
 * chain, in `pending` its requests open somewhere, and in
 * `closedWithValidApprovals` those closed everywhere whose approvals have not
 * expired, which is what a veto banner needs. It reads through the JAW wallet
 * (the connector given, else the connected one when it is JAW, else the JAW
 * connector in the config) and never asks another wallet; with no JAW
 * connector and none given it stays off, and a forced read fails saying so.
 * Read again after `useSetupRecovery`, `useCancelRecovery`, `useStartRecovery`
 * and `useApproveRecovery` succeed, or fail in a way that says the change was
 * kept or cannot tell, and over the next minute after a setup, a cancel or an
 * approval that queued the request, which land after the wallet answers them.
 * A read counts as fresh for 30 seconds: within them, a window focus or
 * another component mounting the same query does not read again, and after
 * them either one does. Set `query.refetchInterval` to follow a request
 * someone else starts as it happens. `query.enabled` may be a boolean or a
 * function of the query.
 *
 * @example
 * ```tsx
 * const { data: recovery, isLoading } = useRecovery();
 *
 * // With specific address (read whichever account is connected, and even when none is)
 * const { data } = useRecovery({ address: '0x...' });
 * ```
 */
export function useRecovery<config extends Config = ResolvedRegister['config'], selectData = getRecovery.ReturnType>(
  parameters: useRecovery.Parameters<config, selectData> = {}
): useRecovery.ReturnType<selectData> {
  const { query = {}, ...rest } = parameters;

  const config = useConfig(rest as { config?: Config });
  const { address: connectedAddress, connector, status } = useAccount({ config });
  const connectors = useConnectors({ config });
  // Only the JAW wallet serves wallet_getRecovery: the connector given, else the connected one
  // when it is JAW, else the JAW connector in the config. The config's list holds the instances,
  // where a connection restored from storage holds a copy with no methods until it reconnects.
  const connected = connector
    ? (connectors.find((c) => c.uid === connector.uid) ?? connectors.find((c) => c.id === connector.id))
    : undefined;
  const activeConnector =
    parameters.connector ?? (connected?.id === 'jaw' ? connected : connectors.find((c) => c.id === 'jaw'));

  // Use explicit address if provided, otherwise fall back to connected address
  const targetAddress = parameters.address ?? connectedAddress;

  // Enable query if:
  // 1. Connected (existing behavior), OR
  // 2. Explicit address provided AND connector available (disconnected query)
  const isConnected = Boolean(
    activeConnector && (status === 'connected' || status === 'reconnecting') && connectedAddress
  );
  const canQueryDisconnected = Boolean(targetAddress && activeConnector?.getProvider);

  const enabled = gate(isConnected || canQueryDisconnected, query.enabled);

  // No chainId: recovery is account-level, so switching chains does not refetch.
  const queryKey = useMemo(
    () => getRecoveryQueryKey({ address: targetAddress, connector: activeConnector }),
    [targetAddress, activeConnector]
  );

  return useQuery({
    ...query,
    enabled,
    gcTime: 0,
    queryFn: async () => {
      if (!activeConnector) throw new Error('No JAW connector in the wagmi config');
      if (!targetAddress) throw new Error('Address is required when not connected');
      return getRecovery(config, { ...rest, address: targetAddress, connector: activeConnector });
    },
    queryKey,
    // Read again on a window focus or a new mount once 30 seconds have passed: a request someone
    // else starts shows up without a local mutation.
    staleTime: 30_000,
  }) as useRecovery.ReturnType<selectData>;
}

// ============================================================================
// useStartRecovery
// ============================================================================

export namespace useStartRecovery {
  export type Parameters<config extends Config = Config, context = unknown> = {
    config?: config;
    mutation?:
      | UseMutationParameters<
          startRecovery.ReturnType,
          startRecovery.ErrorType,
          startRecovery.Parameters<config>,
          context
        >
      | undefined;
  };

  export type ReturnType<config extends Config = Config, context = unknown> = UseMutationResult<
    startRecovery.ReturnType,
    startRecovery.ErrorType,
    startRecovery.Parameters<config>,
    context
  >;
}

/**
 * Hook to open a recovery request for an account whose passkey is lost. Needs
 * no connection. On success every `useRecovery` query is invalidated, so the
 * new request shows as pending.
 *
 * @example
 * ```tsx
 * const { mutate, data, isPending } = useStartRecovery();
 *
 * // The wallet asks which account
 * mutate({});
 *
 * // The app already knows it
 * mutate({ account: '0x...' });
 * ```
 */
export function useStartRecovery<config extends Config = ResolvedRegister['config'], context = unknown>(
  parameters: useStartRecovery.Parameters<config, context> = {}
): useStartRecovery.ReturnType<config, context> {
  const { mutation } = parameters;
  const config = useConfig(parameters as { config?: Config });
  const queryClient = useQueryClient();

  return useMutation({
    ...mutation,
    mutationFn: async (variables) => {
      return startRecovery(config, variables);
    },
    mutationKey: ['startRecovery'],
    onSuccess: (...args) => {
      void queryClient.invalidateQueries({ queryKey: ['recovery'] });
      return mutation?.onSuccess?.(...args);
    },
    onError: (...args) => {
      if (mayHaveLanded(args[0])) void queryClient.invalidateQueries({ queryKey: ['recovery'] });
      return mutation?.onError?.(...args);
    },
  }) as useStartRecovery.ReturnType<config, context>;
}

// ============================================================================
// useRecoveryStatus
// ============================================================================

export namespace useRecoveryStatus {
  export type Parameters<config extends Config = Config, selectData = getRecoveryStatus.ReturnType> = Omit<
    getRecoveryStatus.Parameters<config>,
    'requestId'
  > & {
    /** The request to follow; the query waits until there is one */
    requestId?: getRecoveryStatus.Parameters<config>['requestId'] | undefined;
    config?: config;
    query?:
      | Omit<
          UseQueryParameters<
            getRecoveryStatus.ReturnType,
            getRecoveryStatus.ErrorType,
            selectData,
            getRecoveryStatusQueryKey.Value<config>
          >,
          'gcTime' | 'staleTime'
        >
      | undefined;
  };

  export type ReturnType<selectData = getRecoveryStatus.ReturnType> = UseQueryReturnType<
    selectData,
    getRecoveryStatus.ErrorType
  >;
}

/**
 * Hook to follow a recovery request: the approvals collected so far and its
 * state on every chain. Needs no connection. Read again after
 * `useApproveRecovery` or `useCancelRecovery` succeeds for that request, and
 * over the next minute after a cancel or an approval that queued it, which
 * land after the wallet answers them. A read counts as fresh for 30 seconds:
 * within them, a window focus or another component mounting the same query
 * does not read again, and after them either one does. Set
 * `query.refetchInterval` to follow it live.
 *
 * @example
 * ```tsx
 * const { data: ceremony } = useRecoveryStatus({
 *   requestId: '0x...',
 *   query: { refetchInterval: 10_000 },
 * });
 * ```
 */
export function useRecoveryStatus<
  config extends Config = ResolvedRegister['config'],
  selectData = getRecoveryStatus.ReturnType,
>(parameters: useRecoveryStatus.Parameters<config, selectData> = {}): useRecoveryStatus.ReturnType<selectData> {
  const { query = {}, requestId, ...rest } = parameters;

  const config = useConfig(rest as { config?: Config });

  const enabled = gate(Boolean(requestId), query.enabled);

  const queryKey = useMemo(() => getRecoveryStatusQueryKey({ requestId }), [requestId]);

  return useQuery({
    ...query,
    enabled,
    gcTime: 0,
    queryFn: requestId ? async () => getRecoveryStatus(config, { ...rest, requestId }) : skipToken,
    queryKey,
    // Read again on a window focus or a new mount once 30 seconds have passed: approvals from
    // other guardians show up without a local mutation.
    staleTime: 30_000,
  }) as useRecoveryStatus.ReturnType<selectData>;
}

// ============================================================================
// useApproveRecovery
// ============================================================================

export namespace useApproveRecovery {
  export type Parameters<config extends Config = Config, context = unknown> = {
    config?: config;
    mutation?:
      | UseMutationParameters<
          approveRecovery.ReturnType,
          approveRecovery.ErrorType,
          approveRecovery.Parameters<config>,
          context
        >
      | undefined;
  };

  export type ReturnType<config extends Config = Config, context = unknown> = UseMutationResult<
    approveRecovery.ReturnType,
    approveRecovery.ErrorType,
    approveRecovery.Parameters<config>,
    context
  >;
}

/**
 * Hook to approve a recovery request as one of its guardians, with the JAW
 * wallet or any connected wallet. On success every `useRecovery` query and the
 * `useRecoveryStatus` query of that request are invalidated. An approval that
 * queued the request (`queued` true) is answered before the request lands on
 * its networks: those queries are invalidated again over the next minute
 * while this hook stays mounted, so the request shows once it landed.
 *
 * @example
 * ```tsx
 * const { mutate, data, isPending } = useApproveRecovery();
 *
 * // A guardian with a JAW passkey
 * mutate({ requestId: '0x...' });
 *
 * // A guardian with the connected injected wallet
 * mutate({ requestId: '0x...', apiKey: 'xxx' });
 * ```
 */
export function useApproveRecovery<config extends Config = ResolvedRegister['config'], context = unknown>(
  parameters: useApproveRecovery.Parameters<config, context> = {}
): useApproveRecovery.ReturnType<config, context> {
  const { mutation } = parameters;
  const config = useConfig(parameters as { config?: Config });
  const queryClient = useQueryClient();
  const readUntilLanded = useLandingReads();

  return useMutation({
    ...mutation,
    mutationFn: async (variables) => {
      return approveRecovery(config, variables);
    },
    mutationKey: ['approveRecovery'],
    onSuccess: (...args) => {
      const [approval, variables] = args;
      const status = getRecoveryStatusQueryKey({ requestId: variables.requestId });
      void queryClient.invalidateQueries({ queryKey: ['recovery'] });
      void queryClient.invalidateQueries({ queryKey: status });
      // Short of the threshold nothing lands later: the approval is counted at the answer.
      if (isRecord(approval) && approval.queued === true) readUntilLanded([['recovery'], status]);
      return mutation?.onSuccess?.(...args);
    },
    onError: (...args) => {
      const [error, variables] = args;
      if (mayHaveLanded(error)) {
        void queryClient.invalidateQueries({ queryKey: ['recovery'] });
        void queryClient.invalidateQueries({ queryKey: getRecoveryStatusQueryKey({ requestId: variables.requestId }) });
      }
      return mutation?.onError?.(...args);
    },
  }) as useApproveRecovery.ReturnType<config, context>;
}

// ============================================================================
// useDisconnect
// ============================================================================

export namespace useDisconnect {
  export type Parameters<config extends Config = Config, context = unknown> = {
    config?: config;
    mutation?:
      | UseMutationParameters<disconnect.ReturnType, disconnect.ErrorType, disconnect.Parameters, context>
      | undefined;
  };

  export type ReturnType<context = unknown> = UseMutationResult<
    disconnect.ReturnType,
    disconnect.ErrorType,
    disconnect.Parameters,
    context
  >;
}

/**
 * Hook to disconnect from the wallet.
 *
 * @example
 * ```tsx
 * const { mutate: disconnectWallet, isPending } = useDisconnect();
 *
 * // Disconnect active connector
 * disconnectWallet({});
 *
 * // Disconnect specific connector
 * disconnectWallet({ connector: jawWallet({ apiKey: 'xxx' }) });
 * ```
 */
export function useDisconnect<config extends Config = ResolvedRegister['config'], context = unknown>(
  parameters: useDisconnect.Parameters<config, context> = {}
): useDisconnect.ReturnType<context> {
  const { mutation } = parameters;
  const config = useConfig(parameters as { config?: Config });

  return useMutation({
    ...mutation,
    mutationFn: async (variables) => {
      return disconnect(config, variables);
    },
    mutationKey: ['disconnect'],
  }) as useDisconnect.ReturnType<context>;
}

// ============================================================================
// useGetAssets
// ============================================================================

export namespace useGetAssets {
  export type Parameters<
    config extends Config = Config,
    selectData = getAssets.ReturnType,
  > = getAssets.Parameters<config> & {
    config?: config;
    query?:
      | Omit<
          UseQueryParameters<getAssets.ReturnType, getAssets.ErrorType, selectData, getAssetsQueryKey.Value<config>>,
          'gcTime' | 'staleTime'
        >
      | undefined;
  };

  export type ReturnType<selectData = getAssets.ReturnType> = UseQueryReturnType<selectData, getAssets.ErrorType>;
}

/**
 * Hook to get the assets for an account.
 * Automatically updates when assets change.
 *
 * @example
 * ```tsx
 * const { data: assets, isLoading } = useGetAssets();
 *
 * // With specific address (works even when not connected)
 * const { data } = useGetAssets({ address: '0x...' });
 *
 * // With chain filter
 * const { data } = useGetAssets({ chainFilter: ['0x1', '0xa'] });
 *
 * // With asset type filter
 * const { data } = useGetAssets({ assetTypeFilter: ['erc20'] });
 * ```
 */
export function useGetAssets<config extends Config = ResolvedRegister['config'], selectData = getAssets.ReturnType>(
  parameters: useGetAssets.Parameters<config, selectData> = {}
): useGetAssets.ReturnType<selectData> {
  const { query = {}, ...rest } = parameters;

  const config = useConfig(rest as { config?: Config });
  const queryClient = useQueryClient();
  const chainId = useChainId({ config });
  const { address: connectedAddress, connector, status } = useAccount({ config });
  const connectors = useConnectors({ config });
  // Use account connector if connected, otherwise find JAW connector from available connectors
  const jawConnector = connectors.find((c) => c.id === 'jaw');
  const activeConnector = parameters.connector ?? connector ?? jawConnector;

  // Use explicit address if provided, otherwise fall back to connected address
  const targetAddress = parameters.address ?? connectedAddress;

  // Enable query if:
  // 1. Connected (existing behavior), OR
  // 2. Explicit address provided AND connector available (disconnected query)
  const isConnected = status === 'connected' || (status === 'reconnecting' && activeConnector?.getProvider);
  const canQueryDisconnected = Boolean(targetAddress && activeConnector?.getProvider);

  const enabled = gate(Boolean(isConnected || canQueryDisconnected), query.enabled);

  const queryKey = useMemo(
    () =>
      getAssetsQueryKey({
        address: targetAddress,
        chainId: parameters.chainId ?? chainId,
        connector: activeConnector,
        chainFilter: parameters.chainFilter,
        assetTypeFilter: parameters.assetTypeFilter,
        assetFilter: parameters.assetFilter,
      }),
    [
      targetAddress,
      chainId,
      parameters.chainId,
      activeConnector,
      parameters.chainFilter,
      parameters.assetTypeFilter,
      parameters.assetFilter,
    ]
  );

  // Set up event listener for asset changes (e.g., after transactions)
  const providerRef = useRef<EIP1193Provider | undefined>(undefined);
  const handlerRef = useRef<((event: { type: string }) => void) | undefined>(undefined);

  useEffect(() => {
    if (!activeConnector) return;

    let mounted = true;

    void (async () => {
      const provider = (await activeConnector.getProvider?.()) as EIP1193Provider | undefined;
      if (!mounted || !provider) return;

      providerRef.current = provider;

      const handleMessage = (event: { type: string }) => {
        if (event.type !== 'assetsChanged') return;
        queryClient.invalidateQueries({ queryKey });
      };

      handlerRef.current = handleMessage;
      provider.on('message', handleMessage as never);
    })();

    return () => {
      mounted = false;
      if (providerRef.current && handlerRef.current) {
        providerRef.current.removeListener?.('message', handlerRef.current as never);
      }
    };
  }, [activeConnector, queryClient, queryKey]);

  return useQuery({
    ...query,
    enabled,
    gcTime: 0,
    queryFn: activeConnector
      ? async () => {
          // When connected, use the standard flow
          if (isConnected) {
            return getAssets(config, {
              ...rest,
              address: targetAddress,
              connector: activeConnector,
            });
          }
          // When disconnected but have address, make direct provider call
          const provider = (await activeConnector.getProvider?.()) as EIP1193Provider | undefined;
          if (!provider) throw new Error('Provider not available');
          if (!targetAddress) throw new Error('Address is required when not connected');

          return provider.request({
            method: 'wallet_getAssets' as never,
            params: [
              {
                account: targetAddress,
                chainFilter: parameters.chainFilter,
                assetTypeFilter: parameters.assetTypeFilter,
                assetFilter: parameters.assetFilter,
              },
            ] as never,
          }) as Promise<getAssets.ReturnType>;
        }
      : skipToken,
    queryKey,
    staleTime: 30_000, // Cache for 30 seconds since assets change less frequently
  }) as useGetAssets.ReturnType<selectData>;
}

// ============================================================================
// useCapabilities
// ============================================================================

export namespace useCapabilities {
  export type Parameters<
    config extends Config = Config,
    selectData = getCapabilities.ReturnType,
  > = getCapabilities.Parameters<config> & {
    config?: config;
    query?:
      | Omit<
          UseQueryParameters<
            getCapabilities.ReturnType,
            getCapabilities.ErrorType,
            selectData,
            getCapabilitiesQueryKey.Value<config>
          >,
          'gcTime' | 'staleTime'
        >
      | undefined;
  };

  export type ReturnType<selectData = getCapabilities.ReturnType> = UseQueryReturnType<
    selectData,
    getCapabilities.ErrorType
  >;
}

/**
 * Hook to get the wallet capabilities (EIP-5792).
 * Can be called without a connected account.
 *
 * @example
 * ```tsx
 * // Get capabilities (uses connected account if available)
 * const { data: capabilities, isLoading } = useCapabilities();
 *
 * // With specific address (works even when not connected)
 * const { data } = useCapabilities({ address: '0x...' });
 *
 * // With chain filter
 * const { data } = useCapabilities({ chainFilter: ['0x1', '0xa'] });
 * ```
 */
export function useCapabilities<
  config extends Config = ResolvedRegister['config'],
  selectData = getCapabilities.ReturnType,
>(parameters: useCapabilities.Parameters<config, selectData> = {}): useCapabilities.ReturnType<selectData> {
  const { query = {}, ...rest } = parameters;

  const config = useConfig(rest as { config?: Config });
  const chainId = useChainId({ config });
  const { address: connectedAddress, connector, status } = useAccount({ config });
  const connectors = useConnectors({ config });
  // Use account connector if connected, otherwise find JAW connector from available connectors
  const jawConnector = connectors.find((c) => c.id === 'jaw');
  const activeConnector = parameters.connector ?? connector ?? jawConnector;

  // Use explicit address if provided, otherwise fall back to connected address
  const targetAddress = parameters.address ?? connectedAddress;

  // Enable query if:
  // 1. Connected (existing behavior), OR
  // 2. Connector available (can query capabilities without connection)
  const isConnected = status === 'connected' || (status === 'reconnecting' && activeConnector?.getProvider);
  const canQueryDisconnected = Boolean(activeConnector?.getProvider);

  const enabled = gate(Boolean(isConnected || canQueryDisconnected), query.enabled);

  const queryKey = useMemo(
    () =>
      getCapabilitiesQueryKey({
        address: targetAddress,
        chainId: parameters.chainId ?? chainId,
        connector: activeConnector,
        chainFilter: parameters.chainFilter,
      }),
    [targetAddress, chainId, parameters.chainId, activeConnector, parameters.chainFilter]
  );

  return useQuery({
    ...query,
    enabled,
    gcTime: 0,
    queryFn: activeConnector
      ? async () => {
          // When connected, use the standard flow
          if (isConnected) {
            return getCapabilities(config, {
              ...rest,
              address: targetAddress,
              connector: activeConnector,
            });
          }
          // When disconnected, make direct provider call
          const provider = (await activeConnector.getProvider?.()) as EIP1193Provider | undefined;
          if (!provider) throw new Error('Provider not available');

          return provider.request({
            method: 'wallet_getCapabilities' as never,
            params: [targetAddress, parameters.chainFilter] as never,
          }) as Promise<getCapabilities.ReturnType>;
        }
      : skipToken,
    queryKey,
    staleTime: 60_000, // Cache for 60 seconds since capabilities don't change often
  }) as useCapabilities.ReturnType<selectData>;
}

// ============================================================================
// useSign
// ============================================================================

export namespace useSign {
  export type Parameters<config extends Config = Config, context = unknown> = {
    config?: config;
    mutation?: UseMutationParameters<sign.ReturnType, sign.ErrorType, sign.Parameters<config>, context> | undefined;
  };

  export type ReturnType<config extends Config = Config, context = unknown> = UseMutationResult<
    sign.ReturnType,
    sign.ErrorType,
    sign.Parameters<config>,
    context
  >;
}

/**
 * Hook to sign messages using the unified wallet_sign method (ERC-7871).
 * This combines the functionality of useSignMessage and useSignTypedData.
 *
 * @example
 * ```tsx
 * const { mutate: signMessage, data: signature, isPending } = useSign();
 *
 * // Personal sign (EIP-191)
 * signMessage({
 *   request: {
 *     type: '0x45',
 *     data: { message: 'Hello World' },
 *   },
 * });
 *
 * // Typed data sign (EIP-712)
 * signMessage({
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
 *
 * // Sign on a specific chain (useful for smart accounts)
 * signMessage({
 *   chainId: 8453, // Base
 *   request: {
 *     type: '0x45',
 *     data: { message: 'Hello from Base' },
 *   },
 * });
 * ```
 */
export function useSign<config extends Config = ResolvedRegister['config'], context = unknown>(
  parameters: useSign.Parameters<config, context> = {}
): useSign.ReturnType<config, context> {
  const { mutation } = parameters;
  const config = useConfig(parameters as { config?: Config });

  return useMutation({
    ...mutation,
    mutationFn: async (variables) => {
      return sign(config, variables);
    },
    mutationKey: ['sign'],
  }) as useSign.ReturnType<config, context>;
}

// ============================================================================
// useGetCallsHistory
// ============================================================================

export namespace useGetCallsHistory {
  export type Parameters<
    config extends Config = Config,
    selectData = getCallsHistory.ReturnType,
  > = getCallsHistory.Parameters<config> & {
    config?: config;
    query?:
      | Omit<
          UseQueryParameters<
            getCallsHistory.ReturnType,
            getCallsHistory.ErrorType,
            selectData,
            getCallsHistoryQueryKey.Value<config>
          >,
          'gcTime' | 'staleTime'
        >
      | undefined;
  };

  export type ReturnType<selectData = getCallsHistory.ReturnType> = UseQueryReturnType<
    selectData,
    getCallsHistory.ErrorType
  >;
}

/**
 * Hook to get the calls history for an account.
 * Can be called without a connected account if address is provided.
 *
 * @example
 * ```tsx
 * // Get calls history for connected account
 * const { data: history, isLoading } = useGetCallsHistory();
 *
 * // With specific address (works even when not connected)
 * const { data } = useGetCallsHistory({ address: '0x...' });
 *
 * // With pagination
 * const { data } = useGetCallsHistory({
 *   address: '0x...',
 *   limit: 10,
 *   sort: 'desc',
 * });
 * ```
 */
export function useGetCallsHistory<
  config extends Config = ResolvedRegister['config'],
  selectData = getCallsHistory.ReturnType,
>(parameters: useGetCallsHistory.Parameters<config, selectData> = {}): useGetCallsHistory.ReturnType<selectData> {
  const { query = {}, ...rest } = parameters;

  const config = useConfig(rest as { config?: Config });
  const chainId = useChainId({ config });
  const { address: connectedAddress, connector, status } = useAccount({ config });
  const connectors = useConnectors({ config });
  // Use account connector if connected, otherwise find JAW connector from available connectors
  const jawConnector = connectors.find((c) => c.id === 'jaw');
  const activeConnector = parameters.connector ?? connector ?? jawConnector;

  // Use explicit address if provided, otherwise fall back to connected address
  const targetAddress = parameters.address ?? connectedAddress;

  // Enable query if:
  // 1. Connected (existing behavior), OR
  // 2. Explicit address provided AND connector available (disconnected query)
  const isConnected = status === 'connected' || (status === 'reconnecting' && activeConnector?.getProvider);
  const canQueryDisconnected = Boolean(targetAddress && activeConnector?.getProvider);

  const enabled = gate(Boolean(isConnected || canQueryDisconnected), query.enabled);

  const queryKey = useMemo(
    () =>
      getCallsHistoryQueryKey({
        address: targetAddress,
        chainId: parameters.chainId ?? chainId,
        connector: activeConnector,
        index: parameters.index,
        limit: parameters.limit,
        sort: parameters.sort,
      }),
    [targetAddress, chainId, parameters.chainId, activeConnector, parameters.index, parameters.limit, parameters.sort]
  );

  return useQuery({
    ...query,
    enabled,
    gcTime: 0,
    queryFn: activeConnector
      ? async () => {
          // When connected, use the standard flow
          if (isConnected) {
            return getCallsHistory(config, {
              ...rest,
              address: targetAddress,
              connector: activeConnector,
            });
          }
          // When disconnected but have address, make direct provider call
          const provider = (await activeConnector.getProvider?.()) as EIP1193Provider | undefined;
          if (!provider) throw new Error('Provider not available');
          if (!targetAddress) throw new Error('Address is required when not connected');

          return provider.request({
            method: 'wallet_getCallsHistory' as never,
            params: [
              {
                address: targetAddress,
                chainId: parameters.chainId,
                index: parameters.index,
                limit: parameters.limit,
                sort: parameters.sort,
              },
            ] as never,
          }) as Promise<getCallsHistory.ReturnType>;
        }
      : skipToken,
    queryKey,
    staleTime: 30_000, // Cache for 30 seconds
  }) as useGetCallsHistory.ReturnType<selectData>;
}

// ============================================================================
// useAddFunds
// ============================================================================

export namespace useAddFunds {
  export type Parameters<config extends Config = Config, context = unknown> = {
    config?: config;
    mutation?:
      | UseMutationParameters<addFunds.ReturnType, addFunds.ErrorType, addFunds.Parameters<config>, context>
      | undefined;
  };

  export type ReturnType<config extends Config = Config, context = unknown> = UseMutationResult<
    addFunds.ReturnType,
    addFunds.ErrorType,
    addFunds.Parameters<config>,
    context
  >;
}

/**
 * Hook to open the wallet's receive screen.
 *
 * Resolves null when the user closes it. There is no success outcome to branch
 * on: deposits land off-app, so a `mutate` that resolves only means the screen
 * was shown and dismissed.
 *
 * @example
 * ```tsx
 * const { mutate, isPending } = useAddFunds();
 *
 * mutate({});
 * ```
 */
export function useAddFunds<config extends Config = ResolvedRegister['config'], context = unknown>(
  parameters: useAddFunds.Parameters<config, context> = {}
): useAddFunds.ReturnType<config, context> {
  const { mutation } = parameters;
  const config = useConfig(parameters as { config?: Config });

  return useMutation({
    ...mutation,
    mutationFn: async (variables) => {
      return addFunds(config, variables);
    },
    mutationKey: ['addFunds'],
  }) as useAddFunds.ReturnType<config, context>;
}
