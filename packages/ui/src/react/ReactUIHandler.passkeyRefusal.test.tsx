// @vitest-environment jsdom
// A dismissed passkey prompt reaches the dapp as 4001 from every screen that sends a userOp. The
// other tests hand the handler the error ox throws. Here a real Account and ox build it from the
// browser's NotAllowedError, so a layer in between that drops `cause` fails these. The dialogs and
// the network-bound hooks are stubbed, and each dialog is confirmed through its props.
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { act } from 'react';
import { Account, deriveAccountRecordV1 } from '@jaw.id/core';

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return { ...actual, handleGetCapabilitiesRequest: async () => ({}) };
});

// The relay is read over axios, outside the fetch the refusing account fakes, so
// a revoke gets the stored permission from here. The passkey service answers the
// account the stored passkey created, which a restore reads for an entry stored
// without its address.
let relayPermission: unknown;
let serviceRecord: unknown;
vi.mock('../../../core/src/api/rest', () => ({
  restCall: async (route: string) => {
    if (route === 'GET_ACCOUNT_BY_CREDENTIAL') return serviceRecord;
    if (route !== 'GET_PERMISSION') throw new Error(`${route} is not part of this test`);
    return relayPermission;
  },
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
vi.mock('../hooks/usePermissionRevocation', () => ({
  usePermissionRevocation: () => ({ permission: null, loading: false, problem: null }),
}));

let confirm: (() => void) | undefined;
vi.mock('../components/TransactionDialog', () => ({
  TransactionDialog: (props: { onConfirm: () => void }) => {
    confirm = props.onConfirm;
    return null;
  },
}));
vi.mock('../components/PermissionDialog', () => ({
  PermissionDialog: (props: { onConfirm: () => void }) => {
    confirm = props.onConfirm;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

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
async function refusingAccount() {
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
  // A restore reads the account a credential belongs to from this device
  // before it asks the backend, so the passkey is stored here.
  const credentialId = 'refusing-credential';
  const publicKey: `0x${string}` = `0x04${'11'.repeat(64)}`;
  localStorage.setItem(
    'jaw:passkey:accounts',
    JSON.stringify([
      { username: 'refusing', credentialId, publicKey, creationDate: new Date(0).toISOString(), isImported: false },
    ])
  );
  onTestFinished(() => {
    delete (navigator as { credentials?: unknown }).credentials;
    vi.unstubAllGlobals();
    localStorage.removeItem('jaw:passkey:accounts');
  });

  serviceRecord = deriveAccountRecordV1(publicKey);
  const account = await Account.restore({ chainId: 8453, apiKey: 'test-key' }, credentialId, publicKey);
  return { account, prompt };
}

const TO = '0x2222222222222222222222222222222222222222';

const requests = (address: string) => ({
  wallet_sendCalls: { chainId: 8453, from: address, calls: [{ to: TO, value: '0x0' }] },
  eth_sendTransaction: { chainId: 8453, from: address, to: TO, value: '0x0' },
  wallet_grantPermissions: {
    address,
    chainId: 8453,
    expiry: Math.floor(Date.now() / 1000) + 86_400,
    spender: TO,
    permissions: { calls: [{ target: '0x3333333333333333333333333333333333333333', selector: '0xa9059cbb' }] },
  },
  wallet_revokePermissions: { address, chainId: 8453, permissionId: `0x${'ab'.repeat(32)}` },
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

describe('ReactUIHandler reports a passkey prompt dismissed through a real account as 4001', () => {
  it.each(['wallet_sendCalls', 'eth_sendTransaction', 'wallet_grantPermissions', 'wallet_revokePermissions'] as const)(
    'from %s',
    async (type) => {
      const refusing = await refusingAccount();
      vi.spyOn(Account, 'get').mockResolvedValue(refusing.account);
      relayPermission = {
        account: refusing.account.address,
        spender: TO,
        start: 1_700_000_000,
        end: 2_000_000_000,
        salt: '0x2a',
        calls: [],
        spends: [],
        chainId: '0x2105',
      };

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
          data: requests(refusing.account.address)[type],
        } as Parameters<InstanceType<typeof ReactUIHandler>['request']>[0]);
      });
      await vi.waitFor(() => expect(confirm).toBeDefined());
      await act(async () => confirm?.());

      await expect(response).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
      expect(refusing.prompt).toHaveBeenCalledOnce();
    }
  );
});
