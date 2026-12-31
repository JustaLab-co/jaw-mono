// @vitest-environment jsdom
// An account with no ETH whose only fee token reports decimals a uint8 can't hold. The token can't
// pay, and the bundler accepting the estimate in ETH must not let the owner confirm.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Chain, TokenEstimate, TokenQuote } from '@jaw.id/core';
import type { TransactionRequestData } from './TransactionModal';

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
vi.mock('@jaw.id/ui', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/ui')>()),
  usePermissionRevocation: () => revocation,
  useAssetPreview: () => ({ assetsOut: [], assetsIn: [], error: false, loading: false, simulated: true }),
  usePermissionExecution: () => ({ onBehalfOf: undefined, loading: false, problem: undefined }),
}));

const account = vi.hoisted(() => ({
  calculateGasCost: async () => '0.0002',
  getSmartAccountFor: async () => ({}),
  getChain: () => ({ id: 84532 }),
}));
vi.mock('../hooks', () => ({
  useSessionAccount: () => ({ account, isLoading: false, walletAddress: OWNER }),
}));

const { PermissionModal } = await import('./PermissionModal');
const { TransactionModal } = await import('./TransactionModal');

const common = { chain: { id: 84532, rpcUrl: 'https://rpc.example' } as Chain, apiKey: 'test-key' };
const GRANT = {
  method: 'wallet_grantPermissions',
  params: [
    {
      expiry: 2_000_000_000,
      spender: SPENDER,
      permissions: { calls: [{ target: SPENDER, functionSignature: 'transfer(address,uint256)' }] },
    },
  ],
};
const REVOKE = { method: 'wallet_revokePermissions', params: [{ id: `0x${'ab'.repeat(32)}`, address: OWNER }] };
const SEND = {
  method: 'wallet_sendCalls' as const,
  transactions: [{ to: SPENDER, data: '0xa9059cbb', value: '0x0', chainId: 84532 }],
  chainId: 84532,
} satisfies TransactionRequestData;

const screens = [
  ['grant', <PermissionModal key="grant" {...common} permissionRequest={GRANT as never} />],
  ['revoke', <PermissionModal key="revoke" {...common} permissionRequest={REVOKE as never} />],
  ['transaction', <TransactionModal key="transaction" {...common} transactionRequest={SEND} />],
] as const;

let root: Root;

/** Opens the screen and returns its confirm button once the fee has settled. */
async function openScreen(screen: ReactNode) {
  await act(async () => root.render(screen));
  for (let i = 0; i < 20; i++) await act(() => new Promise((r) => setTimeout(r, 10)));
  return [...document.querySelectorAll('button')].find((b) =>
    /^(Grant|Revoke|Confirm|Insufficient Funds)/.test(b.textContent ?? '')
  );
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement('div'));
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
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(screens)('popup %s with no ETH and one fee token', (_name, screen) => {
  it.each([256, 2 ** 200])('blocks on funds when the token reports %d decimals', async (decimals) => {
    asset.metadata.decimals = decimals;
    const confirm = await openScreen(screen);

    expect(confirm?.textContent).toBe('Insufficient Funds');
    expect(confirm?.disabled).toBe(true);
  });

  it('lets the owner confirm when the token reports 6 decimals', async () => {
    asset.metadata.decimals = 6;
    const confirm = await openScreen(screen);

    expect(confirm?.disabled).toBe(false);
  });
});
