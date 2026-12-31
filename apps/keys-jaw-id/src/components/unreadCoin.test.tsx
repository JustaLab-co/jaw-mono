// @vitest-environment jsdom
// The real send, execute, grant and revoke screens when the ETH balance could not be read: ETH pays
// the fee only once its fee is estimated.
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chain, TokenEstimate } from '@jaw.id/core';
import type { FeeTokenOption } from '@jaw.id/ui';

const OWNER = '0x1111111111111111111111111111111111111111';
const SPENDER = '0x2222222222222222222222222222222222222222';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const ETH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const PERMISSION_ID = `0x${'ab'.repeat(32)}` as const;
const CHAIN = { id: 84532, rpcUrl: 'https://rpc.example' } as Chain;

const FEE_TOKENS: FeeTokenOption[] = [
  {
    uid: 'eth',
    symbol: 'ETH',
    address: ETH,
    decimals: 18,
    balance: 0n,
    balanceFormatted: '0',
    balanceUnknown: true,
    isNative: true,
    isSelectable: true,
  },
  {
    uid: 'usdc',
    symbol: 'USDC',
    address: USDC,
    decimals: 6,
    balance: 10_000_000n,
    balanceFormatted: '10',
    isNative: false,
    isSelectable: true,
  },
];
const USDC_ESTIMATE: TokenEstimate = {
  tokenAddress: USDC,
  symbol: 'USDC',
  decimals: 6,
  paymasterAddress: '0x5555555555555555555555555555555555555555',
  exchangeRate: 1n,
  tokenCost: 20_000n,
  tokenCostFormatted: '0.02',
  tokenCostMax: 40_000n,
  tokenCostMaxFormatted: '0.04',
  tokenCostApproved: 50_000n,
  tokenCostApprovedFormatted: '0.05',
  hasSufficientBalance: true,
};
const PERMISSION = {
  permissionId: PERMISSION_ID,
  account: OWNER,
  spender: SPENDER,
  start: 1_700_000_000,
  end: 2_000_000_000,
  salt: '0x2a',
  calls: [{ target: USDC, selector: '0xa9059cbb' }],
  spends: [],
  chainId: '0x14a34',
};

// The token list lands after the first estimate, as it does on a real network.
let landTokens: (tokens: FeeTokenOption[]) => void;

vi.mock('@jaw.id/ui', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/ui')>()),
  loadFeeTokenOptions: () => new Promise((resolve) => (landTokens = resolve)),
  readTokenInfo: async () => ({ symbol: 'USDC', decimals: 6 }),
  useAssetPreview: () => ({ assetsOut: [], assetsIn: [], error: false, loading: false, simulated: true }),
  usePermissionExecution: ({ permissionId }: { permissionId?: string }) => ({
    onBehalfOf: permissionId ? OWNER : undefined,
    loading: false,
    problem: undefined,
  }),
  usePermissionRevocation: () => ({ permission: PERMISSION, loading: false, problem: null }),
}));
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  handleGetCapabilitiesRequest: async () => ({ '0x14a34': { feeToken: { supported: true } } }),
  estimateErc20PaymasterCosts: async () => [USDC_ESTIMATE],
}));
const account = vi.hoisted(() => ({
  calculateGasCost: vi.fn(),
  getSmartAccountFor: async () => ({}),
  getChain: () => ({ id: 84532 }),
}));
vi.mock('../hooks', () => ({
  useSessionAccount: () => ({ account, isLoading: false, walletAddress: OWNER }),
}));

const { PermissionModal } = await import('./PermissionModal');
const { TransactionModal } = await import('./TransactionModal');

const transaction = (permissionId?: typeof PERMISSION_ID) => (
  <TransactionModal
    transactionRequest={{
      method: 'wallet_sendCalls',
      transactions: [{ to: USDC, data: '0xa9059cbb', value: '0x0', chainId: 84532 }],
      chainId: 84532,
      permissionId,
    }}
    chain={CHAIN}
    apiKey="test-key"
  />
);
const permission = (method: string, params: object) => (
  <PermissionModal permissionRequest={{ method, params: [params] } as never} chain={CHAIN} apiKey="test-key" />
);
const SCREENS: [string, ReactElement][] = [
  ['send', transaction()],
  ['execute', transaction(PERMISSION_ID)],
  [
    'grant',
    permission('wallet_grantPermissions', {
      expiry: 2_000_000_000,
      spender: SPENDER,
      permissions: { calls: [{ target: USDC, selector: '0xa9059cbb' }] },
    }),
  ],
  ['revoke', permission('wallet_revokePermissions', { id: PERMISSION_ID, address: OWNER })],
];

const buttons = () => [...document.querySelectorAll('button')];
const ethRow = () => buttons().find((b) => /^ETH\s*Bal:/.test(b.textContent ?? ''));
async function flush() {
  for (let i = 0; i < 10; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
}

const confirmButton = () =>
  buttons().find((b) => /^(Confirm|Execute|Grant|Revoke|Insufficient Funds)$/.test(b.textContent?.trim() ?? ''));

async function open(screen: ReactElement, tokens: FeeTokenOption[]) {
  await act(async () => root.render(screen));
  await flush();
  landTokens(tokens);
  await flush();
}

/** Opens the screen, opens the fee token list and clicks ETH. Says whether ETH could be picked. */
async function pickEth(screen: ReactElement) {
  await open(screen, FEE_TOKENS);
  const picker = buttons().find((b) => /^(USDC|ETH)$/.test(b.textContent?.trim() ?? ''));
  await act(async () => picker?.click());
  await flush();
  const row = ethRow();
  expect(row?.textContent).toContain('Bal: unknown');
  const pickable = !row?.disabled;
  await act(async () => row?.click());
  await flush();
  return pickable;
}

let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = () => undefined;
      unobserve = () => undefined;
      disconnect = () => undefined;
    }
  );
  for (const m of ['error', 'warn', 'log'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const FAILURES: [string, unknown][] = [
  ['is short of the fee', new Error("AA21 didn't pay prefund")],
  ['times out', new Error('The request took too long to respond.')],
  ['reverts', { code: -32521, message: 'execution reverted' }],
];

describe.each(FAILURES)('when the ETH estimate %s', (_failure, error) => {
  beforeEach(() => void account.calculateGasCost.mockRejectedValue(error));

  it.each(SCREENS)('%s: ETH cannot be picked and USDC still pays', async (_name, screen) => {
    expect(await pickEth(screen)).toBe(false);
    expect(document.body.textContent).toContain('Up to 0.05 USDC');
    expect(confirmButton()?.disabled).toBe(false);
  });

  it.each(SCREENS)('%s: cannot be confirmed with ETH alone', async (_name, screen) => {
    await open(screen, [FEE_TOKENS[0]]);

    expect(confirmButton()?.disabled).toBe(true);
  });
});

describe('when the ETH estimate passes', () => {
  beforeEach(() => void account.calculateGasCost.mockResolvedValue('0.0002'));

  it.each(SCREENS)('%s: ETH can be picked', async (_name, screen) => {
    expect(await pickEth(screen)).toBe(true);
  });

  it.each(SCREENS)('%s: can be confirmed with ETH alone', async (_name, screen) => {
    await open(screen, [FEE_TOKENS[0]]);

    expect(document.body.textContent).toContain('0.0002 ETH');
    expect(confirmButton()?.disabled).toBe(false);
  });
});

it.each(SCREENS)('%s: offers a retry when the ETH estimate times out', async (_name, screen) => {
  account.calculateGasCost.mockRejectedValue(new Error('The request took too long to respond.'));
  await open(screen, [FEE_TOKENS[0]]);
  expect(document.body.textContent).toContain('Fee estimation failed');

  account.calculateGasCost.mockResolvedValue('0.0002');
  await act(async () =>
    buttons()
      .find((b) => b.textContent === 'Retry')
      ?.click()
  );
  await flush();

  expect(confirmButton()?.disabled).toBe(false);
});
