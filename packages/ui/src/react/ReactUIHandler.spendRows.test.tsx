// @vitest-environment jsdom
// The spend limits of a grant, read on the real dialog: amount, token and period of each row.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ComponentProps, type ReactNode } from 'react';

import type { PermissionDialog as Dialog } from '../components/PermissionDialog';

/** No supported chain has a native coin without 18 decimals, so the tests add one. */
const SIX_DECIMALS_CHAIN = 990_006;
const UNKNOWN_CHAIN = 990_007;

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  const sixDecimals = {
    ...actual.SUPPORTED_CHAINS[0],
    id: SIX_DECIMALS_CHAIN,
    nativeCurrency: { name: 'Six', symbol: 'SIX', decimals: 6 },
  };
  return {
    ...actual,
    SUPPORTED_CHAINS: [...actual.SUPPORTED_CHAINS, sixDecimals],
    Account: {
      get: async () => ({
        address: '0x1111111111111111111111111111111111111111',
        grantPermissions: vi.fn(),
        quoteSpenderPrefund: vi.fn(),
      }),
    },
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
  }),
}));

const readContract = vi.fn();
vi.mock('../utils/publicClient', async (importActual) => ({
  ...(await importActual<typeof import('../utils/publicClient')>()),
  getPublicClient: () => ({ readContract }),
}));
vi.mock('../components/ShellDialog', () => ({
  ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('../hooks/useAddressIdentities', () => ({ useAddressIdentities: () => ({}) }));

let spends: ComponentProps<typeof Dialog>['spends'];
vi.mock('../components/PermissionDialog', async (importActual) => {
  const actual = await importActual<typeof import('../components/PermissionDialog')>();
  return {
    ...actual,
    PermissionDialog: (props: ComponentProps<typeof Dialog>) => {
      spends = props.spends;
      return <actual.PermissionDialog {...props} />;
    },
  };
});

const { ReactUIHandler } = await import('./ReactUIHandler');

const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const POLYGON = 137;

// A payable call whose rule says nothing about the coin it sends, so the screen names the native limit.
const PAYABLE = {
  target: '0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4',
  functionSignature: 'multicall(uint256,bytes[])',
  rule: '0x5ae401dc0200010000000000000000000000000000000000000000000000000000000077359400',
  checker: '0x1956C22276456113c2DEDC1302C68cF5EC5976a4',
};
const TRANSFER = { target: USDC, functionSignature: 'transfer(address,uint256)' };

let handler: InstanceType<typeof ReactUIHandler>;

async function openGrant(chainId: number, spend: object, call: object = TRANSFER) {
  const request = {
    id: 'req-spends',
    type: 'wallet_grantPermissions',
    timestamp: 0,
    data: {
      address: '0x1111111111111111111111111111111111111111',
      chainId,
      expiry: 1_900_000_000,
      spender: '0x2222222222222222222222222222222222222222',
      permissions: { calls: [call], spends: [spend] },
    },
  };
  await act(async () => {
    void handler
      .request(request as Parameters<ReactUIHandler['request']>[0])
      // eslint-disable-next-line ci-checks/no-swallowed-errors -- the request settles only when the user acts
      .catch(() => undefined);
  });
}

const screen = () => document.body.textContent;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  readContract
    .mockReset()
    .mockImplementation(async ({ functionName }: { functionName: string }) =>
      functionName === 'decimals' ? 6 : 'USDC'
    );
  spends = undefined;
  handler = new ReactUIHandler();
  (handler as unknown as { config: Record<string, unknown> }).config = { apiKey: 'test-key', paymasters: {} };
});
afterEach(async () => {
  await act(async () => handler.dismiss());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('the spend limits on the grant screen', () => {
  it.each([
    ['18 decimals', POLYGON, '1500000000000000000', 'POL'],
    ['the decimals of its chain', SIX_DECIMALS_CHAIN, '1500000', 'SIX'],
  ])('shows a native limit in %s, with the symbol of the coin', async (_, chainId, allowance, symbol) => {
    await openGrant(chainId, { token: NATIVE, allowance, unit: 'day' });

    expect(screen()).toMatch(new RegExp(`Spend limit.*${symbol}\\s*1\\.5\\s*/day`));
    expect(spends).toMatchObject([{ token: `Native (${symbol})`, limit: `1.5 ${symbol}` }]);
  });

  it('shows a native limit in 18 decimals on a chain it does not know', async () => {
    await openGrant(UNKNOWN_CHAIN, { token: NATIVE, allowance: '1500000000000000000', unit: 'day' });

    expect(screen()).toMatch(/Spend limit.*[^\d.]1\.5\s*\/day/);
  });

  // The rule is in words before the tokens are read, and it states the native limit.
  it.each([
    ['18 decimals', POLYGON, '1500000000000000000', '1.5 POL'],
    ['the decimals of its chain', SIX_DECIMALS_CHAIN, '1500000', '1.5 SIX'],
    ['18 decimals on a chain it does not know', UNKNOWN_CHAIN, '1500000000000000000', '1.5 ETH'],
  ])('states a native limit in %s while the tokens load', async (_, chainId, allowance, limit) => {
    readContract.mockReturnValue(new Promise(() => undefined));
    await openGrant(chainId, { token: NATIVE, allowance, unit: 'day', multiplier: 2 }, PAYABLE);

    expect(screen()).toContain(`up to the spend limit (${limit} per 2 days)`);
  });

  it('shows base units and no symbol for a token whose decimals cannot be read', async () => {
    readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
      if (functionName === 'decimals') throw new Error('offline');
      return 'USDC';
    });
    await openGrant(POLYGON, { token: USDC, allowance: '1500000', unit: 'day' });

    expect(screen()).toMatch(/Spend limit.*0x036C\S*decimals unknown\s*1500000\s*base units\s*\/day/);
    expect(screen()).not.toContain('USDC');
    expect(spends).toMatchObject([{ token: '', limit: '1500000 base units' }]);
  });

  it.each([
    [undefined, '/day'],
    [1, '/day'],
    [3, '/3 days'],
  ])('shows the period of a limit with multiplier %s as %s', async (multiplier, period) => {
    await openGrant(POLYGON, { token: USDC, allowance: '1500000', unit: 'day', multiplier });

    expect(screen()).toMatch(new RegExp(`Spend limit.*USDC\\s*1\\.5\\s*${period}(?!s)`));
  });
});
