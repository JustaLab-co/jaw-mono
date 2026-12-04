import { onTestFinished, vi } from 'vitest';
import { Account, deriveAccountRecordV1 } from '@jaw.id/core';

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
  // The backend is read over axios, which sends through XMLHttpRequest here,
  // not the fetch above, so a backend request fails instead of leaving the test.
  vi.stubGlobal(
    'XMLHttpRequest',
    class {
      constructor() {
        throw new Error('XMLHttpRequest is not part of this test');
      }
    }
  );
  // A restore reads the account a credential belongs to from this device
  // before it asks the backend, so the passkey is stored here, with the
  // address of the account its key created, as a sign-up stores it.
  const credentialId = 'refusing-credential';
  const publicKey: `0x${string}` = `0x04${'11'.repeat(64)}`;
  localStorage.setItem(
    'jaw:passkey:accounts',
    JSON.stringify([
      {
        username: 'refusing',
        credentialId,
        publicKey,
        address: deriveAccountRecordV1(publicKey).address,
        creationDate: new Date(0).toISOString(),
        isImported: false,
      },
    ])
  );
  onTestFinished(() => {
    delete (navigator as { credentials?: unknown }).credentials;
    vi.unstubAllGlobals();
    localStorage.removeItem('jaw:passkey:accounts');
  });

  const account = await Account.restore({ chainId: 8453, apiKey: 'test-key' }, credentialId, publicKey);
  return { account, prompt };
}
