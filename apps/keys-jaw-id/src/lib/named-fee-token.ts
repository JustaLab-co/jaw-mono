import { JAW_PAYMASTER_URL } from '@jaw.id/core';
import { getJawPublicClient, type FeeTokenOption } from '@jaw.id/ui';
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
  const erc20 = { address: token, abi: erc20Abi } as const;
  const client = getJawPublicClient(chainId, apiKey);
  const [decimals, symbol, balance] = await Promise.all([
    client.readContract({ ...erc20, functionName: 'decimals' }),
    client.readContract({ ...erc20, functionName: 'symbol' }),
    client.readContract({ ...erc20, functionName: 'balanceOf', args: [account as Address] }),
  ]);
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
