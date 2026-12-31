import type { Address, Hex } from 'viem';
import type { ViemRPCReturnType, ViemRPCParams, RequestCapabilities, PermissionsCapability } from '@jaw.id/core';
import type { TransactionRequestData } from '../components/TransactionModal';
import { getChainNameFromId } from './chain-handlers';

// ==========================================
// Transaction Type Definitions
// ==========================================

// Type-safe parameter extraction from Viem
export type WalletSendCallsParams = ViemRPCParams<'wallet_sendCalls'>;
export type EthSendTransactionParams = ViemRPCParams<'eth_sendTransaction'>;

// Type-safe return types from Viem
export type WalletSendCallsReturn = ViemRPCReturnType<'wallet_sendCalls'> & {
  id: `0x${string}`;
  chainId: number;
};
export type EthSendTransactionReturn = ViemRPCReturnType<'eth_sendTransaction'>;

// Normalized transaction format (internal to extraction utility)
export interface NormalizedTransaction {
  to?: Address;
  data?: Hex;
  value: string;
  chainId: number;
}

// ==========================================
// Transaction Extraction Utility
// ==========================================

/** The account signs on the network of the request, so the calls have to name that one or none. */
function assertSameNetwork(chainId: unknown, requestChainId: number) {
  // The SDK reads null as no chainId too.
  if (chainId === undefined || chainId === null) return;

  const id = typeof chainId === 'string' ? Number(chainId) : chainId;
  const requestNetwork = getChainNameFromId(requestChainId);
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`wallet_sendCalls has an invalid chainId and the request is on ${requestNetwork}`);
  }
  if (id !== requestChainId) {
    throw new Error(`wallet_sendCalls is for ${getChainNameFromId(id)} but the request is on ${requestNetwork}`);
  }
}

/**
 * Extracts and normalizes transaction data from both wallet_sendCalls and eth_sendTransaction
 * with full type safety using Viem's RPC types
 *
 * Returns TransactionRequestData with all metadata preserved:
 * - method: 'wallet_sendCalls' or 'eth_sendTransaction'
 * - transactions: Array of normalized transactions
 * - chainId: Chain ID of the request, which a wallet_sendCalls chainId has to match
 * - paymasterUrl: Optional paymaster for sponsored transactions
 * - atomicRequired: (wallet_sendCalls only) Whether batch must be atomic
 * - callsId: (wallet_sendCalls only) ID for tracking the call batch
 */
export function extractTransactionData(
  method: string,
  params: unknown[],
  chain?: { id: number; rpcUrl?: string; paymaster?: { url: string; context?: Record<string, unknown> } }
): TransactionRequestData {
  if (!chain?.id) {
    throw new Error('No connected chain available');
  }

  if (method === 'wallet_sendCalls') {
    const sendCallsParams = params[0] as WalletSendCallsParams[0];

    if (!sendCallsParams?.calls || !Array.isArray(sendCallsParams.calls)) {
      throw new Error('Invalid wallet_sendCalls parameters: calls array required');
    }

    assertSameNetwork(sendCallsParams.chainId, chain.id);

    // Extract capabilities from sendCallsParams (EIP-5792 paymasterService capability)
    const capabilities = (sendCallsParams as unknown as { capabilities?: RequestCapabilities }).capabilities;

    // Priority: capabilities.paymasterService > chain.paymaster
    const capabilitiesPaymasterUrl = capabilities?.paymasterService?.url;
    const effectivePaymasterUrl = capabilitiesPaymasterUrl || chain?.paymaster?.url;
    const capabilitiesPaymasterContext = (
      capabilities?.paymasterService as { context?: Record<string, unknown> } | undefined
    )?.context;
    const effectivePaymasterContext = capabilitiesPaymasterContext || chain?.paymaster?.context;

    // Extract permissionId from capabilities if present
    const permissionId = (capabilities?.permissions as PermissionsCapability | undefined)?.id;

    // Map to internal format for type conversion, then to modal format
    const internalTxs: NormalizedTransaction[] = sendCallsParams.calls.map((call) => ({
      to: call.to,
      data: call.data || '0x',
      value: call.value?.toString() || '0',
      chainId: chain.id,
    }));

    return {
      method: 'wallet_sendCalls',
      transactions: internalTxs.map((tx) => ({
        to: tx.to,
        data: tx.data,
        value: tx.value,
        chainId: tx.chainId,
      })),
      chainId: chain.id,
      paymasterUrl: effectivePaymasterUrl,
      paymasterContext: effectivePaymasterContext,
      atomicRequired: sendCallsParams.atomicRequired,
      callsId: sendCallsParams.id,
      permissionId,
      from: sendCallsParams.from,
      capabilities: capabilities as Record<string, unknown> | undefined,
    };
  }

  if (method === 'eth_sendTransaction') {
    const txParams = params[0] as EthSendTransactionParams[0];

    if (!txParams?.to) {
      throw new Error('Invalid eth_sendTransaction parameters: to address required');
    }

    return {
      method: 'eth_sendTransaction',
      transactions: [
        {
          to: txParams.to,
          data: txParams.data || '0x',
          value: txParams.value?.toString() || '0',
          chainId: chain.id,
        },
      ],
      chainId: chain.id,
      from: txParams.from,
    };
  }

  throw new Error(`Unsupported transaction method: ${method}`);
}
