// @vitest-environment jsdom
// A passkey another owner removed still signs in on its device, and its sends are refused by the
// bundler for their signature. The transaction screen answers the dapp with the sentence
// core gives for it, never the bundler's own message. A real Account signs with a real P-256 key
// through the browser's credentials.get; only the network is faked. The dialogs and the
// network-bound hooks are stubbed, and each dialog is confirmed through its props.
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { act } from 'react';
import { createHash, generateKeyPairSync, sign as signDer } from 'node:crypto';
import { Account, deriveAccountRecordV2 } from '@jaw.id/core';

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return { ...actual, handleGetCapabilitiesRequest: async () => ({}) };
});

// The REST calls a send makes on the side go nowhere.
vi.mock('../../../core/src/api/rest', () => ({
  restCall: async () => undefined,
}));

vi.mock('../hooks/useGasEstimation', () => ({
  useGasEstimation: () => ({
    gasFee: '',
    gasFeeLoading: false,
    gasEstimationError: '',
    tokenEstimates: [],
    estimatingTokenCosts: false,
    selectedFeeToken: null,
    setSelectedFeeToken: () => undefined,
    isPayingWithErc20: false,
    refetch: () => undefined,
    markFeeRefused: () => false,
  }),
}));
vi.mock('../hooks/useAssetPreview', () => ({
  useAssetPreview: () => ({ assetsOut: [], assetsIn: [], error: false, loading: false, simulated: true }),
}));
vi.mock('../hooks/usePermissionExecution', () => ({
  usePermissionExecution: () => ({ onBehalfOf: undefined, loading: false, problem: undefined }),
}));

let confirm: (() => void) | undefined;
vi.mock('../components/TransactionDialog', () => ({
  TransactionDialog: (props: { onConfirm: () => void }) => {
    confirm = props.onConfirm;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

/** Alto's answer to an operation whose account signature does not validate. */
const SIGNATURE_REFUSED = {
  code: -32507,
  message: 'UserOperation reverted during simulation with reason: AA24 signature error',
};

// The account is deployed and lists no owner, so it no longer lists the passkey; any read of it
// answers zero. The bundler estimates the operation and refuses its signature.
const ANSWERS: Record<string, unknown> = {
  eth_chainId: '0x2105',
  eth_getCode: '0x6080604052',
  eth_call: `0x${'0'.repeat(64)}`,
  eth_getBlockByNumber: { number: '0x1', baseFeePerGas: '0x1' },
  eth_maxPriorityFeePerGas: '0x1',
  eth_estimateUserOperationGas: { preVerificationGas: '0x1', verificationGasLimit: '0x1', callGasLimit: '0x1' },
};

type RpcBody = { id: number; method: string };

const toBuffer = (bytes: Uint8Array) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

/**
 * A real Account on Base, restored from this device's entry for a passkey whose P-256 key signs
 * through the browser's credentials.get, as a device holding it does.
 */
async function removedPasskeyAccount() {
  const { privateKey, publicKey: key } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = key.export({ format: 'jwk' }) as { x: string; y: string };
  const publicKey: `0x${string}` = `0x${Buffer.from(x, 'base64url').toString('hex')}${Buffer.from(y, 'base64url').toString('hex')}`;
  const sha256 = (data: Buffer) => createHash('sha256').update(data).digest();
  const credentialId = 'removed-credential';
  const prompt = vi.fn(async (options: CredentialRequestOptions) => {
    const challenge = Buffer.from(options.publicKey!.challenge as Uint8Array).toString('base64url');
    const authenticatorData = Buffer.concat([sha256(Buffer.from('localhost')), Buffer.from([0x1d, 0, 0, 0, 1])]);
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge, origin: 'http://localhost', crossOrigin: false })
    );
    const signature = signDer('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), {
      key: privateKey,
      dsaEncoding: 'der',
    });
    return {
      id: credentialId,
      type: 'public-key',
      response: {
        authenticatorData: toBuffer(authenticatorData),
        clientDataJSON: toBuffer(clientDataJSON),
        signature: toBuffer(signature),
      },
    };
  });
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get: prompt } });
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const answer = ({ id, method }: RpcBody) =>
      method === 'eth_sendUserOperation'
        ? { jsonrpc: '2.0', id, error: SIGNATURE_REFUSED }
        : method in ANSWERS
          ? { jsonrpc: '2.0', id, result: ANSWERS[method] }
          : { jsonrpc: '2.0', id, error: { code: -32601, message: `${method} is not part of this test` } };
    const body = JSON.parse(init.body as string) as RpcBody | RpcBody[];
    const out = Array.isArray(body) ? body.map(answer) : answer(body);
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
  });
  // The passkey's own entry on this device, with the account it created: signing in reads nothing.
  localStorage.setItem(
    'jaw:passkey:accounts',
    JSON.stringify([
      {
        username: 'removed',
        credentialId,
        publicKey,
        address: deriveAccountRecordV2(publicKey).address,
        account: deriveAccountRecordV2(publicKey),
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

const TO = '0x2222222222222222222222222222222222222222';

const requests = (address: string) => ({
  wallet_sendCalls: { chainId: 8453, from: address, calls: [{ to: TO, value: '0x0' }] },
  eth_sendTransaction: { chainId: 8453, from: address, to: TO, value: '0x0' },
});

const handlers: InstanceType<typeof ReactUIHandler>[] = [];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  confirm = undefined;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  await act(async () => handlers.splice(0).forEach((h) => h.dismiss()));
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('ReactUIHandler answers a send signed by a removed passkey with what happened', () => {
  it.each(['wallet_sendCalls', 'eth_sendTransaction'] as const)(
    'from %s: this passkey no longer controls the account on the network, not the bundler’s message',
    async (type) => {
      const removed = await removedPasskeyAccount();
      vi.spyOn(Account, 'get').mockResolvedValue(removed.account);

      const handler = new ReactUIHandler();
      handlers.push(handler);
      (handler as unknown as { config: Record<string, unknown> }).config = {
        apiKey: 'test-key',
        defaultChainId: 8453,
        paymasters: {},
      };
      let response: Promise<unknown> = Promise.resolve();
      await act(async () => {
        response = handler.request({
          id: 'req',
          type,
          timestamp: 0,
          data: requests(removed.account.address)[type],
        } as Parameters<InstanceType<typeof ReactUIHandler>['request']>[0]);
      });
      await vi.waitFor(() => expect(confirm).toBeDefined());
      await act(async () => confirm?.());

      const answered = (await response) as { approved: boolean; error?: { message: string } };
      expect(answered.approved).toBe(false);
      expect(answered.error?.message).toBe('This passkey no longer controls this account on Base');
      expect(removed.prompt).toHaveBeenCalledOnce();
    }
  );
});
