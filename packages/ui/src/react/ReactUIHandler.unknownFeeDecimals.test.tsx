// @vitest-environment jsdom
// An account with no ETH whose only fee token reports decimals a uint8 can't hold. The token can't
// pay, and the bundler accepting the estimate in ETH must not let the owner confirm.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import type { TokenEstimate, TokenQuote } from '@jaw.id/core';

const { OWNER, ODD, asset } = vi.hoisted(() => {
  const ODD = '0x4e65fe4dba92790696d040ac24aa414708f5c0ab' as const;
  return {
    OWNER: '0x1111111111111111111111111111111111111111',
    ODD,
    asset: { address: ODD, balance: '0x989680', metadata: { decimals: 6, name: 'Odd', symbol: 'ODD' }, type: 'erc20' },
  };
});
const SPENDER = '0x2222222222222222222222222222222222222222';
const PAYMASTER = '0x5555555555555555555555555555555555555555';

vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  Account: {
    get: async () => ({
      address: OWNER,
      calculateGasCost: async () => '0.0002',
      getSmartAccountFor: async () => ({}),
      getChain: () => ({ id: 84532 }),
    }),
    getAuthenticatedAddress: () => OWNER,
  },
  handleGetCapabilitiesRequest: async () => ({ '0x14a34': { feeToken: { supported: true, mode: 'dynamic' } } }),
  // The list lands after the first estimate, as it does on a real network.
  handleGetAssetsRequest: async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { '0x14a34': [asset] };
  },
  fetchTokenQuotes: async (): Promise<TokenQuote[]> => [
    { tokenAddress: ODD, exchangeRate: 4_000_000_000n, postOpGas: 1n, paymasterAddress: PAYMASTER },
  ],
  // The paymaster accepts the token, so only its decimals can keep it from paying.
  estimateErc20PaymasterCosts: async (): Promise<TokenEstimate[]> => [
    {
      tokenAddress: ODD,
      symbol: 'ODD',
      decimals: 6,
      paymasterAddress: PAYMASTER,
      exchangeRate: 4_000_000_000n,
      tokenCost: 20_000n,
      tokenCostFormatted: '0.02',
      tokenCostMax: 40_000n,
      tokenCostMaxFormatted: '0.04',
      tokenCostApproved: 50_000n,
      tokenCostApprovedFormatted: '0.05',
      hasSufficientBalance: true,
    },
  ],
}));

const revocation = vi.hoisted(() => ({
  permission: {
    permissionId: `0x${'ab'.repeat(32)}`,
    account: '0x1111111111111111111111111111111111111111',
    spender: '0x2222222222222222222222222222222222222222',
    start: 1_700_000_000,
    end: 2_000_000_000,
    salt: '0x2a',
    calls: [{ target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', selector: '0xa9059cbb' }],
    spends: [],
    chainId: '0x14a34',
  },
  loading: false,
  problem: null,
}));
vi.mock('../hooks/usePermissionRevocation', () => ({ usePermissionRevocation: () => revocation }));
vi.mock('../hooks/useAssetPreview', () => ({
  useAssetPreview: () => ({ assetsOut: [], assetsIn: [], error: false, loading: false, simulated: true }),
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

const screens = [
  [
    'grant',
    'wallet_grantPermissions',
    {
      address: OWNER,
      chainId: 84532,
      expiry: 2_000_000_000,
      spender: SPENDER,
      permissions: { calls: [{ target: SPENDER, functionSignature: 'transfer(address,uint256)' }] },
    },
  ],
  ['revoke', 'wallet_revokePermissions', { permissionId: `0x${'ab'.repeat(32)}`, address: OWNER, chainId: 84532 }],
  ['transaction', 'wallet_sendCalls', { from: OWNER, chainId: 84532, calls: [{ to: SPENDER, data: '0xa9059cbb' }] }],
] as const;

let handler: InstanceType<typeof ReactUIHandler>;

/** Opens the screen and returns its confirm button once the fee has settled. */
async function openScreen(type: string, data: object) {
  handler = new ReactUIHandler();
  (handler as unknown as { config: Record<string, unknown> }).config = {
    apiKey: 'test-key',
    defaultChainId: 84532,
    paymasters: {},
  };
  await act(async () => {
    void handler.request({ id: 'req', timestamp: 0, type, data } as Parameters<typeof handler.request>[0]);
  });
  for (let i = 0; i < 20; i++) await act(() => new Promise((r) => setTimeout(r, 10)));
  return [...document.querySelectorAll('button')].find((b) =>
    /^(Grant|Revoke|Confirm|Insufficient Funds)/.test(b.textContent ?? '')
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  // viem does not retry a 400, so the reads that fail settle at once.
  vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 400 }));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  await act(async () => handler.dismiss());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(screens)('ReactUIHandler %s with no ETH and one fee token', (_name, type, data) => {
  it.each([256, 2 ** 200])('blocks on funds when the token reports %d decimals', async (decimals) => {
    asset.metadata.decimals = decimals;
    const confirm = await openScreen(type, data);

    expect(confirm?.textContent).toBe('Insufficient Funds');
    expect(confirm?.disabled).toBe(true);
  });

  it('lets the owner confirm when the token reports 6 decimals', async () => {
    asset.metadata.decimals = 6;
    const confirm = await openScreen(type, data);

    expect(confirm?.disabled).toBe(false);
  });
});
