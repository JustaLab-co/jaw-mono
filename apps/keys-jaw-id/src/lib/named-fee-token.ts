import { JAW_PAYMASTER_URL } from '@jaw.id/core';
import { getJawPublicClient, readTokenInfo, type FeeTokenOption } from '@jaw.id/ui';
import { erc20Abi, formatUnits, type Address } from 'viem';

const JAW_HOST = new URL(JAW_PAYMASTER_URL).hostname;

/** Whether the url goes to the JAW paymaster. The path has many spellings, and no other paymaster is on that host. */
export function isJawPaymaster(url: string | undefined) {
  try {
    return new URL(url ?? '').hostname.replace(/\.$/, '') === JAW_HOST;
  } catch {
    return false;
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
