// @vitest-environment jsdom
// The paymaster can refuse a fee token at send time because the calls would leave it short. The
// grant and revoke dialogs hand that refusal to the real fee estimate and stay open, so the owner
// sees another token and its fee before confirming again. Any other send error still settles the
// request.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { RpcRequestError } from 'viem';
import { Erc20EstimationError, jawPaymasterUrl, type TokenEstimate } from '@jaw.id/core';
import type { FeeTokenOption } from '../components/FeeTokenSelector';

type DialogProps = {
  gasEstimationError?: string;
  isProcessing: boolean;
  estimatingTokenCosts: boolean;
  status?: string;
  selectedFeeToken: FeeTokenOption | null;
  feeTokens: FeeTokenOption[];
  onFeeTokenSelect: (token: FeeTokenOption) => void;
  onConfirm: () => Promise<void>;
};
let dialog: DialogProps | undefined;

const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const DAI = '0x7683022d84F726a96c4A6611cD31DBf5409c0Ac9';
const ETH = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const OWNER = '0x1111111111111111111111111111111111111111';
const SPENDER = '0x2222222222222222222222222222222222222222';
const PERMISSION_ID = `0x${'ab'.repeat(32)}`;

const token = (over: Partial<FeeTokenOption>): FeeTokenOption => ({
  uid: 'usdc',
  symbol: 'USDC',
  address: USDC,
  decimals: 6,
  balance: 10_000_000n,
  balanceFormatted: '10',
  isNative: false,
  isSelectable: true,
  ...over,
});
const coin = (balance: bigint) =>
  token({ uid: 'eth', symbol: 'ETH', address: ETH, decimals: 18, balance, balanceFormatted: '0', isNative: true });
let tokens: FeeTokenOption[] = [];

const account = vi.hoisted(() => ({
  address: '0x1111111111111111111111111111111111111111',
  calculateGasCost: async () => '0.0002',
  getSmartAccountFor: async () => ({}),
  getChain: () => ({ id: 84532 }),
  grantPermissions: vi.fn(),
  revokePermission: vi.fn(),
}));
const estimateErc20 = vi.fn<() => Promise<TokenEstimate[]>>();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  Account: { get: async () => account, getAuthenticatedAddress: () => OWNER },
  handleGetCapabilitiesRequest: async () => ({ '0x14a34': { feeToken: { supported: true } } }),
  estimateErc20PaymasterCosts: () => estimateErc20(),
}));
vi.mock('../utils/feeTokens', async (importActual) => ({
  ...(await importActual<typeof import('../utils/feeTokens')>()),
  loadFeeTokenOptions: async () => tokens,
}));
// One object across renders, as the real hook's state is; a new one each render re-estimates forever.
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
vi.mock('../components/PermissionDialog', () => ({
  PermissionDialog: (props: DialogProps) => {
    dialog = props;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');
/** Every handler a test opens, so afterEach can unmount a dialog still holding its success tick. */
const handlers: InstanceType<typeof ReactUIHandler>[] = [];

const usdcEstimate: TokenEstimate = {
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

const refusal = (tokenAddress: `0x${string}`) =>
  new Erc20EstimationError(
    'userOp',
    new RpcRequestError({
      body: {},
      error: { code: -32602, message: 'insufficient fee balance: 0 < 50000' },
      url: 'https://paymaster.test',
    }),
    tokenAddress
  );

// Each request, the account method it sends with, where that method takes the paymaster url and
// context, and what a successful send answers.
const modes = [
  [
    'grant',
    {
      id: 'g',
      type: 'wallet_grantPermissions',
      data: {
        address: OWNER,
        chainId: 84532,
        expiry: Math.floor(Date.now() / 1000) + 86_400,
        spender: SPENDER,
        permissions: { calls: [{ target: USDC, functionSignature: 'transfer(address,uint256)' }] },
      },
    },
    'grantPermissions',
    3,
    { permissionsContext: '0x' },
  ],
  [
    'revoke',
    {
      id: 'r',
      type: 'wallet_revokePermissions',
      data: { permissionId: PERMISSION_ID, address: OWNER, chainId: 84532 },
    },
    'revokePermission',
    1,
    { success: true },
  ],
] as const;

async function flush() {
  for (let i = 0; i < 10; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
}

let settled: { approved?: boolean; error?: { code?: number } } | undefined;

async function open(request: unknown, offered: FeeTokenOption[]) {
  tokens = offered;
  const handler = new ReactUIHandler();
  handlers.push(handler);
  (handler as unknown as { config: Record<string, unknown> }).config = {
    apiKey: 'test-key',
    defaultChainId: 84532,
    paymasters: {},
  };
  await act(async () => {
    void handler
      .request(request as Parameters<InstanceType<typeof ReactUIHandler>['request']>[0])
      .then((r) => (settled = r as never));
  });
  await flush();
}

async function confirm() {
  await act(() => dialog!.onConfirm());
  await flush();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  dialog = undefined;
  settled = undefined;
  estimateErc20.mockReset();
  estimateErc20.mockResolvedValue([usdcEstimate]);
  account.grantPermissions.mockReset();
  account.revokePermission.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  await act(async () => {
    // A test can end with its dialog open or holding its success tick. Unmount it now: left mounted,
    // a token read that is still retrying updates it once jsdom is gone, which fails the run.
    for (const handler of handlers.splice(0)) {
      handler.dismiss();
      (handler as unknown as { pendingTeardown: (() => void) | null }).pendingTeardown?.();
    }
  });
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ReactUIHandler permission dialogs on a fee token the paymaster refuses at send time', () => {
  it.each(modes)(
    'for a %s, stays open and moves the owner pick to a token that pays, which the next confirm sends with',
    async (_mode, request, send, urlArg, answer) => {
      // Enough coin to pay, so USDC is only selected because the owner picked it.
      await open(request, [coin(10n ** 16n), token({})]);
      const usdc = dialog!.feeTokens.find((t) => t.symbol === 'USDC');
      expect(usdc?.gasCostMaxFormatted).toBeDefined();
      await act(async () => usdc && dialog!.onFeeTokenSelect(usdc));
      await flush();
      expect(dialog!.selectedFeeToken?.symbol).toBe('USDC');

      account[send].mockRejectedValueOnce(refusal(USDC));
      await confirm();

      // The first send paid with the USDC the owner picked, through the JAW paymaster.
      const first = account[send].mock.calls[0];
      expect(first[urlArg]).toBe(jawPaymasterUrl(84532, 'test-key'));
      expect((first[urlArg + 1] as { token?: string }).token).toBe(USDC);
      expect(settled).toBeUndefined();
      expect(dialog!.isProcessing).toBe(false);
      expect(dialog!.status).toBe('');
      expect(dialog!.selectedFeeToken?.symbol).toBe('ETH');
      expect(dialog!.gasEstimationError).toBe('');

      account[send].mockResolvedValueOnce(answer);
      await confirm();

      expect(account[send]).toHaveBeenCalledTimes(2);
      // The coin pays, so the second send goes through no paymaster.
      expect(account[send].mock.calls[1][urlArg]).toBeUndefined();
      expect(settled?.approved).toBe(true);
    }
  );

  it.each(modes)(
    'for a %s, stays open on the can-not-pay state when no other token can pay',
    async (_mode, request, send) => {
      await open(request, [coin(1n), token({})]);
      expect(dialog!.selectedFeeToken?.symbol).toBe('USDC');

      account[send].mockRejectedValueOnce(refusal(USDC));
      await confirm();

      expect(settled).toBeUndefined();
      expect(dialog!.isProcessing).toBe(false);
      expect(dialog!.selectedFeeToken?.isSelectable).not.toBe(true);
      expect(dialog!.gasEstimationError).toBe('Insufficient funds');
    }
  );

  it.each(modes)(
    'for a %s, keeps Confirm waiting on the new estimate after a refusal',
    async (_mode, request, send) => {
      // DAI is left to estimate once USDC is refused.
      await open(request, [
        coin(10n ** 16n),
        token({}),
        token({ uid: 'dai', symbol: 'DAI', address: DAI, decimals: 18 }),
      ]);
      expect(dialog!.estimatingTokenCosts).toBe(false);
      // The estimate after the refusal has not answered yet.
      estimateErc20.mockImplementation(() => new Promise(() => undefined));

      account[send].mockRejectedValueOnce(refusal(USDC));
      await confirm();

      expect(settled).toBeUndefined();
      expect(dialog!.isProcessing).toBe(false);
      expect(dialog!.estimatingTokenCosts).toBe(true);
    }
  );

  it.each(modes)(
    'for a %s, settles the request on a refusal naming a token it does not offer',
    async (_mode, request, send) => {
      await open(request, [coin(1n), token({})]);

      account[send].mockRejectedValueOnce(refusal(DAI));
      await confirm();

      expect(settled).toMatchObject({ approved: false, error: { code: -32603 } });
    }
  );

  it.each(modes)('for a %s, settles the request on any other send error', async (_mode, request, send) => {
    await open(request, [coin(1n), token({})]);

    account[send].mockRejectedValueOnce(new Error('execution reverted'));
    await confirm();

    expect(settled).toMatchObject({ approved: false, error: { code: -32603 } });
  });
});
