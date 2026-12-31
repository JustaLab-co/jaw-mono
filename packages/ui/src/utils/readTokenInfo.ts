import { erc20Abi, type Address, type PublicClient } from 'viem';

/**
 * The decimals and symbol a permission screen shows for a token. A token that does not answer both
 * is unnamed with unknown decimals, so the screen shows its address and the raw amount.
 */
export async function readTokenInfo(
  client: Pick<PublicClient, 'readContract'>,
  address: Address
): Promise<{ decimals: number | null; symbol: string }> {
  try {
    const [decimals, symbol] = await Promise.all([
      client.readContract({ address, abi: erc20Abi, functionName: 'decimals' }),
      client.readContract({ address, abi: erc20Abi, functionName: 'symbol' }),
    ]);
    // viem decodes a uint8 without checking its range.
    if (decimals <= 255) return { decimals, symbol };
  } catch {
    // Not an ERC-20, or the node could not be reached.
  }
  return { decimals: null, symbol: '' };
}
