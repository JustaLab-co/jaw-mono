import { describe, expect, it } from 'vitest';
import { ask } from './bridge-channel';

type Sdk = Parameters<typeof ask>[0];

describe('ask', () => {
  it.each([undefined, null])('answers a request that rejects with %s with -32000 and no data', async (reason) => {
    const sdk = { provider: { request: () => Promise.reject(reason) } } as unknown as Sdk;

    expect(await ask(sdk, 'r1', 'wallet_grantPermissions', [])).toStrictEqual({
      type: 'rpc_response',
      id: 'r1',
      success: false,
      error: { code: -32000, message: String(reason) },
    });
  });
});
