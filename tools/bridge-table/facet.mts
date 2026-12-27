// facetAddress(swapTokensSingleV3ERC20ToERC20), the only diamond function the reader accepts.
const FACET_OF_SWAP = '0xcdffacc64666fc8000000000000000000000000000000000000000000000000000000000';

export async function facetOfSwap(diamond: string, rpc: string): Promise<string> {
  const res = await fetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: diamond, data: FACET_OF_SWAP }, 'latest'],
    }),
  });
  const answer = await res.json();
  if (typeof answer.result !== 'string')
    throw new Error(`${rpc} answered eth_call without a result: ${JSON.stringify(answer)}`);
  return `0x${answer.result.slice(26)}`;
}
