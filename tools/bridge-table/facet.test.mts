import { afterEach, describe, expect, test } from 'bun:test';
import { facetOfSwap } from './facet.mts';

const DIAMOND = '0x1111111111111111111111111111111111111111';
const FACET = '0x2222222222222222222222222222222222222222';

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

function rpcAnswering(body: object): string {
  server = Bun.serve({ port: 0, fetch: () => Response.json({ jsonrpc: '2.0', id: 1, ...body }) });
  return server.url.href;
}

describe('facetOfSwap', () => {
  test('reads the facet address out of the returned word', async () => {
    const rpc = rpcAnswering({ result: `0x${'0'.repeat(24)}${FACET.slice(2)}` });
    expect(await facetOfSwap(DIAMOND, rpc)).toBe(FACET);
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
