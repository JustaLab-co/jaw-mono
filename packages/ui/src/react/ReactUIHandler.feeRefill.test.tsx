// @vitest-environment jsdom
// A grant may ask for a second permission, for the spender's monthly network fees. The bridge
// opens the grant screen through this handler: it shows the limit and grants what it showed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';

const grantPermissions = vi.fn();

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    Account: { get: async () => ({ grantPermissions, quoteSpenderPrefund: vi.fn() }) },
    handleGetCapabilitiesRequest: async () => ({}),
  };
});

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

let decimals: number | undefined;
vi.mock('../utils/publicClient', async (importActual) => ({
  ...(await importActual<typeof import('../utils/publicClient')>()),
  getPublicClient: () => ({
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName !== 'decimals') return 'USDC';
      if (decimals === undefined) throw new Error('offline');
      return decimals;
    },
  }),
}));

type DialogProps = { isLoadingTokenInfo?: boolean; onConfirm?: () => void; spends?: object[]; feeRefill?: object };
let dialogProps: DialogProps = {};
vi.mock('../components/PermissionDialog', async (importActual) => ({
  ...(await importActual<typeof import('../components/PermissionDialog')>()),
  PermissionDialog: (props: DialogProps) => {
    dialogProps = props;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const permissions = {
  calls: [{ target: USDC, functionSignature: 'transfer(address,uint256)' }],
  spends: [{ token: USDC, allowance: '500000000', unit: 'day' }],
};

/** The JAW paymaster, quoting the tokens it takes. Nothing else answers. */
const paymasterTaking = (...tokens: string[]) =>
  vi.fn(async (_url: string, init?: RequestInit) => {
    const { method } = JSON.parse(String(init?.body ?? '{}'));
    if (method !== 'jaw_getTokenQuotes') throw new Error('offline');
    const quotes = tokens.map((token) => ({ token, postOpGas: '0x1', exchangeRate: '0x1', paymaster: token }));
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { quotes } }));
  });

let handler: InstanceType<typeof ReactUIHandler>;

/** Opens the grant screen. The answer is wrapped, so awaiting this does not wait for it. */
async function openGrant(capabilities?: Record<string, unknown>) {
  const request = {
    id: 'req-fees',
    type: 'wallet_grantPermissions' as const,
    timestamp: 0,
    data: {
      address: '0x1111111111111111111111111111111111111111',
      chainId: 84532,
      expiry: 1_900_000_000,
      spender: '0x2222222222222222222222222222222222222222',
      permissions,
      capabilities,
    },
  };
  let response: Promise<unknown> = Promise.resolve();
  await act(async () => {
    response = handler.request(request as Parameters<ReactUIHandler['request']>[0]);
    // eslint-disable-next-line ci-checks/no-swallowed-errors -- the test awaits the response later
    response.catch(() => undefined);
  });
  return { response };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.stubGlobal('fetch', paymasterTaking(USDC));
  grantPermissions.mockReset().mockResolvedValue({ permissionId: '0xabc' });
  dialogProps = {};
  decimals = 6;
  handler = new ReactUIHandler();
  (handler as unknown as { config: Record<string, unknown> }).config = { apiKey: 'test-key', paymasters: {} };
});
afterEach(async () => {
  await act(async () => handler.dismiss());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('ReactUIHandler and the monthly network fees of a grant', () => {
  it.each([
    ['1000000', '1'],
    ['1234567', '1.234567'],
  ])('shows a limit of %s as %s USDC a month, and grants it', async (monthlyLimit, amount) => {
    await openGrant({ feeRefill: { monthlyLimit } });

    expect(dialogProps.feeRefill).toMatchObject({ amount, token: 'USDC', tokenAddress: USDC, duration: '1 month' });
    expect(dialogProps.spends).toMatchObject([{ amount: '500', duration: '1 day' }]);

    await act(async () => dialogProps.onConfirm?.());
    expect(grantPermissions.mock.calls[0][2]).toEqual(permissions);
    expect(grantPermissions.mock.calls[0][6]).toEqual({ feeRefill: { monthlyLimit } });
  });

  it('shows the limit in the decimals of the token', async () => {
    decimals = 18;
    await openGrant({ feeRefill: { monthlyLimit: '1500000000000000000' } });

    expect(dialogProps.feeRefill).toMatchObject({ amount: '1.5' });
  });

  it('shows the limit in base units when the decimals cannot be read', async () => {
    decimals = undefined;
    await openGrant({ feeRefill: { monthlyLimit: '1000000' } });

    expect(dialogProps.feeRefill).toMatchObject({ amount: '1000000', decimalsUnknown: true });
  });

  it('shows none and grants none when the request asks for none', async () => {
    await openGrant();
    await act(async () => dialogProps.onConfirm?.());

    expect(dialogProps.spends).toHaveLength(1);
    expect(dialogProps.feeRefill).toBeUndefined();
    expect(grantPermissions.mock.calls[0][6]).toBeUndefined();
  });

  it('refuses a limit that is not a whole number with -32602, before it shows anything', async () => {
    const { response } = await openGrant({ feeRefill: { monthlyLimit: '1.5' } });

    await expect(response).resolves.toMatchObject({ approved: false, error: { code: -32602 } });
    expect(dialogProps.onConfirm).toBeUndefined();
  });

  it('refuses a token the paymaster does not take with -32602, without a confirm', async () => {
    vi.stubGlobal('fetch', paymasterTaking());
    const { response } = await openGrant({ feeRefill: { monthlyLimit: '1000000' } });

    await expect(response).resolves.toMatchObject({
      approved: false,
      error: { code: -32602, message: expect.stringContaining(`does not take ${USDC}`) },
    });
    expect(grantPermissions).not.toHaveBeenCalled();
  });

  it('cannot be confirmed until the paymaster has answered', async () => {
    let answer: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (answer = resolve));
    const quote = paymasterTaking(USDC);
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => held.then(() => quote(url, init)));
    await openGrant({ feeRefill: { monthlyLimit: '1000000' } });
    expect(dialogProps.isLoadingTokenInfo).toBe(true);

    await act(async () => answer());
    await vi.waitFor(() => expect(dialogProps.isLoadingTokenInfo).toBe(false));
  });

  const left = { ready: false, permission: { permissionId: '0xfee' } };
  const failWith = (data: object) =>
    grantPermissions.mockRejectedValue(Object.assign(new Error('not saved'), { code: -32603, data }));

  it('answers with the fee permission as the account gave it', async () => {
    const granted = { permissionId: '0xabc', feeRefill: left };
    grantPermissions.mockResolvedValue(granted);
    const { response } = await openGrant({ feeRefill: { monthlyLimit: '1000000' } });
    await act(async () => dialogProps.onConfirm?.());
    await act(async () => handler.dismiss());

    await expect(response).resolves.toMatchObject({ approved: true, data: granted });
  });

  it('rejects a failed grant with the fee permission left to revoke, and no other data', async () => {
    failWith({ feeRefill: left, other: 'internal' });
    const { response } = await openGrant({ feeRefill: { monthlyLimit: '1000000' } });
    await act(async () => dialogProps.onConfirm?.());

    const { error } = (await response) as { error: { code: number; message: string; data?: unknown } };
    expect(error).toMatchObject({ code: -32603, message: 'not saved' });
    expect(error.data).toEqual({ feeRefill: left });
  });

  it('rejects a failed grant without data when there is nothing left to revoke', async () => {
    failWith({ other: 'internal' });
    const { response } = await openGrant();
    await act(async () => dialogProps.onConfirm?.());

    const { error } = (await response) as { error: object };
    expect(error).not.toHaveProperty('data');
  });
});
