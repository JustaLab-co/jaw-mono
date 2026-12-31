// @vitest-environment jsdom
// The real send, execute, grant and revoke screens over a node that does not answer the ETH
// balance: ETH cannot pay the fee, whatever its estimate says.
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decodeFunctionData,
  encodeFunctionResult,
  multicall3Abi,
  pad,
  toFunctionSelector,
  toHex,
  type Hex,
} from 'viem';
import type { Chain, TokenEstimate } from '@jaw.id/core';

const OWNER = '0x1111111111111111111111111111111111111111';
const SPENDER = '0x2222222222222222222222222222222222222222';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const ETH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const PERMISSION_ID = `0x${'ab'.repeat(32)}` as const;
const CHAIN = { id: 84532, rpcUrl: 'https://rpc.example' } as Chain;

const TOKENS = [
  { uid: 'eth', symbol: 'ETH', address: ETH, decimals: 18 },
  { uid: 'usdc', symbol: 'USDC', address: USDC, decimals: 6 },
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

const GET_ETH_BALANCE = toFunctionSelector('getEthBalance(address)');
let ethUnread: boolean;
/** A node that answers every balance, but for the one of ETH while it is unread. */
async function fakeFetch(_url: RequestInfo | URL, init?: RequestInit) {
  const { id, method, params } = JSON.parse(String(init?.body ?? '{}'));
  if (method !== 'eth_call') throw new Error('offline');
  const { args } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data });
  const [calls] = args as unknown as [Array<{ callData: Hex }>];
  const result = encodeFunctionResult({
    abi: multicall3Abi,
    functionName: 'aggregate3',
    result: calls.map(({ callData }) =>
      ethUnread && callData.startsWith(GET_ETH_BALANCE)
        ? { success: false, returnData: '0x' as Hex }
        : { success: true, returnData: pad(toHex(callData.startsWith(GET_ETH_BALANCE) ? 10n ** 18n : 10_000_000n)) }
    ),
  });
  return Response.json({ jsonrpc: '2.0', id, result });
}

let feeTokens: typeof TOKENS;

vi.mock('@jaw.id/ui', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/ui')>()),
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
  handleGetCapabilitiesRequest: async () => ({ '0x14a34': { feeToken: { supported: true, tokens: feeTokens } } }),
  estimateErc20PaymasterCosts: async () => [USDC_ESTIMATE],
}));
const account = vi.hoisted(() => ({
  address: '0x1111111111111111111111111111111111111111',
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

async function open(screen: ReactElement, tokens: typeof TOKENS) {
  feeTokens = tokens;
  await act(async () => root.render(screen));
  await flush();
}

let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', fakeFetch);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = () => undefined;
      unobserve = () => undefined;
      disconnect = () => undefined;
    }
  );
  for (const m of ['error', 'warn', 'log'] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
  ethUnread = true;
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const retryButton = () => buttons().find((b) => b.textContent === 'Retry');
async function retry() {
  await act(async () => retryButton()?.click());
  await flush();
}
function expectUnread() {
  expect(document.body.textContent).toContain('Balance could not be read');
  expect(document.body.textContent).not.toMatch(/insufficient funds/i);
  expect(retryButton()?.disabled).toBe(false);
  expect(confirmButton()?.disabled).toBe(true);
}

const ESTIMATES: [string, () => Promise<string>][] = [
  ['is short of the fee', () => Promise.reject(new Error("AA21 didn't pay prefund"))],
  ['times out', () => Promise.reject(new Error('The request took too long to respond.'))],
  ['passes', () => Promise.resolve('0.0002')],
];

describe.each(ESTIMATES)('when the ETH balance is unread and its estimate %s', (_estimate, estimate) => {
  beforeEach(() => void account.calculateGasCost.mockImplementation(estimate));

  it.each(SCREENS)('%s: ETH cannot be picked and USDC pays', async (_name, screen) => {
    await open(screen, TOKENS);
    const picker = buttons().find((b) => /^(USDC|ETH)$/.test(b.textContent?.trim() ?? ''));
    await act(async () => picker?.click());
    await flush();

    expect(ethRow()?.disabled).toBe(true);
    expect(ethRow()?.textContent).toContain('Bal: unknown');
    expect(document.body.textContent).toContain('Up to 0.05 USDC');
    expect(confirmButton()?.disabled).toBe(false);
  });

  it.each(SCREENS)('%s: cannot be confirmed with ETH alone', async (_name, screen) => {
    await open(screen, [TOKENS[0]]);

    expectUnread();
  });

  it.each(SCREENS)('%s: Retry says so again while the balance stays unread', async (_name, screen) => {
    await open(screen, [TOKENS[0]]);
    await retry();

    expectUnread();
  });
});

it.each(SCREENS)('%s: ETH pays once Retry reads its balance', async (_name, screen) => {
  account.calculateGasCost.mockResolvedValue('0.0002');
  await open(screen, [TOKENS[0]]);
  expectUnread();

  ethUnread = false;
  await retry();

  expect(document.body.textContent).toContain('0.0002 ETH');
  expect(document.body.textContent).not.toContain('could not be read');
  expect(confirmButton()?.disabled).toBe(false);
});
