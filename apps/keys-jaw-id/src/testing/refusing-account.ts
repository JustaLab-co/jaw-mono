import { onTestFinished, vi } from 'vitest';
import { Account } from '@jaw.id/core';

// What a userOp send asks the network before it signs. Anything else, the
// send itself included, gets an error, so a test can only see a refusal that
// came from the passkey prompt.
const ANSWERS: Record<string, unknown> = {
  eth_chainId: '0x2105',
  eth_getCode: '0x',
  eth_call: `0x${'0'.repeat(64)}`,
  eth_getBlockByNumber: { number: '0x1', baseFeePerGas: '0x1' },
  eth_maxPriorityFeePerGas: '0x1',
  eth_estimateUserOperationGas: { preVerificationGas: '0x1', verificationGasLimit: '0x1', callGasLimit: '0x1' },
  pm_getPaymasterStubData: {
    paymaster: `0x${'22'.repeat(20)}`,
    paymasterData: '0x',
    paymasterVerificationGasLimit: '0x1',
    paymasterPostOpGasLimit: '0x1',
    isFinal: true,
  },
};

type RpcBody = { id: number; method: string };

/**
 * A real Account on Base whose passkey prompt the person dismisses. The
 * browser's credentials.get rejects with NotAllowedError, the way it does when
 * the prompt is closed, and core and ox handle it as in production.
 */
export async function refusingAccount() {
  const prompt = vi.fn(async () => {
    throw new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError');
  });
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get: prompt } });
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const answer = ({ id, method }: RpcBody) =>
      method in ANSWERS
        ? { jsonrpc: '2.0', id, result: ANSWERS[method] }
        : { jsonrpc: '2.0', id, error: { code: -32601, message: `${method} is not part of this test` } };
    const body = JSON.parse(init.body as string) as RpcBody | RpcBody[];
    const out = Array.isArray(body) ? body.map(answer) : answer(body);
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
  });
  onTestFinished(() => {
    delete (navigator as { credentials?: unknown }).credentials;
    vi.unstubAllGlobals();
  });

  const account = await Account.restore(
    { chainId: 8453, apiKey: 'test-key' },
    'refusing-credential',
    `0x04${'11'.repeat(64)}`
  );
  return { account, prompt };
}
