import { afterEach, describe, expect, test } from 'bun:test';
import { facetOfSwap } from './facet.mts';

const DIAMOND = '0x1111111111111111111111111111111111111111';
const FACET = '0x2222222222222222222222222222222222222222';

// facetAddress(bytes4) with the swap selector 0x4666fc80, padded to a word.
const CALLDATA = `0xcdffacc64666fc80${'0'.repeat(56)}`;

let server: ReturnType<typeof Bun.serve> | undefined;
let asked: unknown;
afterEach(() => server?.stop(true));

function rpcAnswering(body: object): string {
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      asked = await req.json();
      return Response.json({ jsonrpc: '2.0', id: 1, ...body });
    },
  });
  return server.url.href;
}

describe('facetOfSwap', () => {
  test('asks the diamond for the swap facet and reads its address', async () => {
    const rpc = rpcAnswering({ result: `0x${'0'.repeat(24)}${FACET.slice(2)}` });
    expect(await facetOfSwap(DIAMOND, rpc)).toBe(FACET);
    expect(asked).toMatchObject({ method: 'eth_call', params: [{ to: DIAMOND, data: CALLDATA }, 'latest'] });
  });

  test('throws when the RPC answers with an error', async () => {
    const rpc = rpcAnswering({ error: { code: -32005, message: 'rate limited' } });
    await expect(facetOfSwap(DIAMOND, rpc)).rejects.toThrow('rate limited');
  });

  test('throws when the result is null', async () => {
    const rpc = rpcAnswering({ result: null });
    await expect(facetOfSwap(DIAMOND, rpc)).rejects.toThrow('eth_call');
  });
});
