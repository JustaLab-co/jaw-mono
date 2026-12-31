import { JAW_PAYMASTER_URL } from '@jaw.id/core';
import { getJawPublicClient, readTokenInfo, type FeeTokenOption } from '@jaw.id/ui';
import { erc20Abi, formatUnits, type Address } from 'viem';

const JAW_HOST = new URL(JAW_PAYMASTER_URL).hostname;

/**
 * Who pays the fee of a request that names a paymaster. Another paymaster sponsors it at `url`. The JAW
 * paymaster charges the account in `feeToken`, null when the request names none or its url cannot be read.
 * The url is read once, as the browser reads it, and the one returned is the one to call.
 */
export function readPaymaster(
  named: string | undefined,
  context: Record<string, unknown> | undefined
): { url?: string; feeToken?: Address | null } {
  if (!named) return {};
  try {
    const url = new URL(named, document.baseURI);
    if (url.hostname.replace(/\.$/, '') !== JAW_HOST) return { url: url.href };
    return { feeToken: (context?.token as Address) ?? null };
  } catch {
    return { feeToken: null };
  }
}

/**
 * The fee token a request names for the JAW paymaster, as the only option. Throws if it cannot be read.
 * CELO counts here: the "Pay with" list leaves out its ERC-20 address, but the paymaster takes it.
 */
export async function loadNamedFeeToken(
  token: Address | null,
  account: string,
  chainId: number,
  apiKey?: string
): Promise<FeeTokenOption[]> {
  if (!token) throw new Error('the request names no fee token');
  const client = getJawPublicClient(chainId, apiKey);
  const [{ decimals, symbol }, balance] = await Promise.all([
    readTokenInfo(client, token),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [account as Address] }),
  ]);
  if (decimals === null) throw new Error('the fee token could not be read');
  return [
    {
      uid: `${chainId}:${token}`,
      symbol,
      address: token,
      decimals,
      balance,
      balanceFormatted: formatUnits(balance, decimals),
      isNative: false,
      isSelectable: balance > 0n,
    },
  ];
}
