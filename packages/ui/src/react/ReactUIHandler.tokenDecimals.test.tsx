// @vitest-environment jsdom
// ERC-20 decimals are a uint8, so a token that answers more than 255 has unknown decimals and the
// permission screens show its limit in base units. The dialog is stubbed and read through its props.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const SPENDER = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x3333333333333333333333333333333333333333';
const EXPIRY = 2_000_000_000;

vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  Account: { get: async () => ({}) },
  handleGetCapabilitiesRequest: async () => ({}),
}));

const permission = {
  account: ACCOUNT,
  spender: SPENDER,
  start: 0,
  end: EXPIRY,
  calls: [],
  spends: [{ token: TOKEN, allowance: '0x5', unit: 'day', multiplier: 1 }],
};
vi.mock('../hooks/usePermissionRevocation', () => ({
  usePermissionRevocation: () => ({ permission, loading: false, problem: null }),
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

const readContract = vi.fn();
vi.mock('../utils/publicClient', async (importActual) => ({
  ...(await importActual<typeof import('../utils/publicClient')>()),
  getPublicClient: () => ({ readContract }),
}));

type DialogProps = { isLoadingTokenInfo?: boolean; spends?: Array<{ decimalsUnknown?: boolean; limit?: string }> };
let dialogProps: DialogProps = {};
vi.mock('../components/PermissionDialog', () => ({
  PermissionDialog: (props: DialogProps) => {
    dialogProps = props;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

const GRANT = {
  type: 'wallet_grantPermissions',
  data: {
    address: ACCOUNT,
    chainId: 8453,
    expiry: EXPIRY,
    spender: SPENDER,
    permissions: { spends: [{ token: TOKEN, allowance: '5', unit: 'day' }] },
  },
};
const REVOKE = {
  type: 'wallet_revokePermissions',
  data: { permissionId: `0x${'ab'.repeat(32)}`, address: ACCOUNT, chainId: 8453 },
};

let handler: InstanceType<typeof ReactUIHandler>;

/** Opens a permission screen and returns its spend row once the token reads have settled. */
async function openScreen(request: object) {
  handler = new ReactUIHandler();
  (handler as unknown as { config: Record<string, unknown> }).config = {
    apiKey: 'test-key',
    defaultChainId: 8453,
    paymasters: {},
  };
  await act(async () => {
    void handler.request({ id: 'req-decimals', timestamp: 0, ...request } as Parameters<typeof handler.request>[0]);
  });
  await vi.waitFor(() => expect(dialogProps.isLoadingTokenInfo).toBe(false));
  return dialogProps.spends?.[0];
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  dialogProps = {};
});
afterEach(async () => {
  await act(async () => handler.dismiss());
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe.each([
  ['grant', GRANT],
  ['revoke', REVOKE],
])('ReactUIHandler %s, a token with odd decimals', (_name, request) => {
  it.each([256, 1000, 2 ** 200])('says %d decimals are unknown', async (decimals) => {
    readContract.mockImplementation(async ({ functionName }) => (functionName === 'symbol' ? 'ODD' : decimals));

    expect(await openScreen(request)).toMatchObject({ decimalsUnknown: true, limit: '5 base units' });
  });

  it('scales by 255 decimals, the most a uint8 holds', async () => {
    readContract.mockImplementation(async ({ functionName }) => (functionName === 'symbol' ? 'ODD' : 255));

    expect(await openScreen(request)).toMatchObject({ decimalsUnknown: false, limit: `0.${'0'.repeat(254)}5 ODD` });
  });
});
