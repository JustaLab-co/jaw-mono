// @vitest-environment jsdom
// The paymaster can refuse a fee token at send time because the calls would leave it short. The
// permission modal hands that refusal to the real fee estimate and keeps the request open, for a
// grant and for a revoke, so the owner sees another token and its fee before confirming again.
// Any other send error still settles it.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { RpcRequestError } from 'viem';
import {
  Erc20EstimationError,
  jawPaymasterUrl,
  standardErrorCodes,
  type Chain,
  type TokenEstimate,
} from '@jaw.id/core';
import type { FeeTokenOption } from '@jaw.id/ui';

type DialogProps = {
  gasEstimationError?: string;
  isProcessing: boolean;
  estimatingTokenCosts: boolean;
  status?: string;
  selectedFeeToken: FeeTokenOption | null;
  feeTokens: FeeTokenOption[];
  onFeeTokenSelect: (token: FeeTokenOption) => void;
  onConfirm: () => Promise<void>;
  prefund?: unknown;
};
let dialog: DialogProps;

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
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};
// The token list lands after the first estimate, as it does on a real network.
let tokenList = deferred<FeeTokenOption[]>();

const STORED_PERMISSION = {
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

vi.mock('@jaw.id/ui', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/ui')>()),
  PermissionDialog: (props: DialogProps) => {
    dialog = props;
    return null;
  },
  loadFeeTokenOptions: async () => tokenList.promise,
  usePermissionRevocation: () => ({ permission: STORED_PERMISSION, loading: false, problem: null }),
}));

const estimateErc20 = vi.fn<() => Promise<TokenEstimate[]>>();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  handleGetCapabilitiesRequest: async () => ({ '0x14a34': { feeToken: { supported: true } } }),
  estimateErc20PaymasterCosts: () => estimateErc20(),
}));

const account = vi.hoisted(() => ({
  calculateGasCost: async () => '0.0002',
  getSmartAccountFor: async () => ({}),
  getChain: () => ({ id: 84532 }),
  grantPermissions: vi.fn(),
  revokePermission: vi.fn(),
  quoteSpenderPrefund: vi.fn(),
}));
vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({ account, isLoading: false, walletAddress: OWNER }),
}));

const { PermissionModal } = await import('./index');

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

// Each mode, the account method it sends with, where that method takes the paymaster url and
// context, and what a successful send answers.
const modes = [
  [
    'grant',
    {
      method: 'wallet_grantPermissions',
      params: [
        {
          expiry: Math.floor(Date.now() / 1000) + 86_400,
          spender: SPENDER,
          permissions: { calls: [{ target: USDC, functionSignature: 'transfer(address,uint256)' }] },
        },
      ],
    },
    'grantPermissions',
    3,
    { permissionsContext: '0x' },
  ],
  [
    'revoke',
    { method: 'wallet_revokePermissions', params: [{ id: PERMISSION_ID, address: OWNER }] },
    'revokePermission',
    1,
    { success: true },
  ],
] as const;

async function flush() {
  for (let i = 0; i < 10; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
}

let root: Root;
const onError = vi.fn();
const onSuccess = vi.fn();

async function open(request: unknown, tokens: FeeTokenOption[]) {
  tokenList = deferred();
  await act(async () => {
    root.render(
      <PermissionModal
        permissionRequest={request as never}
        chain={{ id: 84532, rpcUrl: 'https://rpc.example' } as Chain}
        apiKey="test-key"
        onError={onError}
        onSuccess={onSuccess}
      />
    );
  });
  await flush();
  tokenList.resolve(tokens);
  await flush();
}

async function confirm() {
  await act(() => dialog.onConfirm());
  await flush();
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement('div'));
  estimateErc20.mockReset();
  estimateErc20.mockResolvedValue([usdcEstimate]);
  account.grantPermissions.mockReset();
  account.revokePermission.mockReset();
  onError.mockReset();
  onSuccess.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

describe('PermissionModal on a fee token the paymaster refuses at send time', () => {
  it.each(modes)(
    'for a %s, keeps the request open and moves the owner pick to a token that pays, which the next confirm sends with',
    async (_mode, request, send, urlArg, answer) => {
      // Enough coin to pay, so USDC is only selected because the owner picked it.
      await open(request, [coin(10n ** 16n), token({})]);
      const usdc = dialog.feeTokens.find((t) => t.symbol === 'USDC');
      expect(usdc?.gasCostMaxFormatted).toBeDefined();
      await act(async () => usdc && dialog.onFeeTokenSelect(usdc));
      await flush();
      expect(dialog.selectedFeeToken?.symbol).toBe('USDC');

      account[send].mockRejectedValueOnce(refusal(USDC));
      await confirm();

      // The first send paid with the USDC the owner picked, through the JAW paymaster.
      const first = account[send].mock.calls[0];
      expect(first[urlArg]).toBe(jawPaymasterUrl(84532, 'test-key'));
      expect((first[urlArg + 1] as { token?: string }).token).toBe(USDC);
      expect(onError).not.toHaveBeenCalled();
      expect(onSuccess).not.toHaveBeenCalled();
      expect(dialog.isProcessing).toBe(false);
      expect(dialog.status).toBe('');
      expect(dialog.selectedFeeToken?.symbol).toBe('ETH');
      expect(dialog.gasEstimationError).toBe('');

      account[send].mockResolvedValueOnce(answer);
      await confirm();

      expect(account[send]).toHaveBeenCalledTimes(2);
      // The coin pays, so the second send goes through no paymaster.
      expect(account[send].mock.calls[1][urlArg]).toBeUndefined();
      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    }
  );

  it('for a grant that prefunds the spender in the refused token, grants next with the same prefund the screen showed', async () => {
    const prefund = { token: USDC, spender: SPENDER, amount: 6_000n };
    account.quoteSpenderPrefund.mockResolvedValue({ kind: 'transfer', ...prefund });
    const [, grant] = modes[0];
    const request = { ...grant, params: [{ ...grant.params[0], capabilities: { prefundSpender: true } }] };
    await open(request, [coin(10n ** 16n), token({})]);
    const usdc = dialog.feeTokens.find((t) => t.symbol === 'USDC');
    await act(async () => usdc && dialog.onFeeTokenSelect(usdc));
    await flush();

    account.grantPermissions.mockRejectedValueOnce(refusal(USDC));
    await confirm();
    expect(onError).not.toHaveBeenCalled();
    expect(dialog.selectedFeeToken?.symbol).toBe('ETH');

    account.grantPermissions.mockResolvedValueOnce({ permissionsContext: '0x' });
    await confirm();

    const [first, second] = account.grantPermissions.mock.calls;
    expect(first[6]).toEqual({ prefund });
    expect(second[6]).toEqual({ prefund });
    expect(second[3]).toBeUndefined();
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  // The permission names DAI only, so the screen never reads USDC's decimals.
  it('shows the fee reserve in USDC for a grant that spends another token, and sends it', async () => {
    const prefund = { token: USDC, spender: SPENDER, amount: 81_250n };
    account.quoteSpenderPrefund.mockResolvedValue({ kind: 'transfer', ...prefund });
    const [, grant] = modes[0];
    const permissions = { spends: [{ token: DAI, allowance: '1000000', unit: 'day' }] };
    await open({ ...grant, params: [{ ...grant.params[0], permissions, capabilities: { prefundSpender: true } }] }, [
      coin(10n ** 16n),
      token({}),
    ]);

    expect(dialog.prefund).toEqual({ kind: 'transfer', amount: '0.08125', symbol: 'USDC' });

    account.grantPermissions.mockResolvedValueOnce({ permissionsContext: '0x' });
    await confirm();
    expect(account.grantPermissions.mock.calls[0][6]).toEqual({ prefund });
  });

  it.each(modes)(
    'for a %s, keeps the request open on the can-not-pay state when no other token can pay',
    async (_mode, request, send) => {
      await open(request, [coin(1n), token({})]);
      expect(dialog.selectedFeeToken?.symbol).toBe('USDC');

      account[send].mockRejectedValueOnce(refusal(USDC));
      await confirm();

      expect(onError).not.toHaveBeenCalled();
      expect(dialog.isProcessing).toBe(false);
      expect(dialog.selectedFeeToken?.isSelectable).not.toBe(true);
      expect(dialog.gasEstimationError).toBe('Insufficient funds');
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
      expect(dialog.estimatingTokenCosts).toBe(false);
      // The estimate after the refusal has not answered yet.
      estimateErc20.mockImplementation(() => new Promise(() => undefined));

      account[send].mockRejectedValueOnce(refusal(USDC));
      await confirm();

      expect(onError).not.toHaveBeenCalled();
      expect(dialog.isProcessing).toBe(false);
      expect(dialog.estimatingTokenCosts).toBe(true);
    }
  );

  it.each(modes)(
    'for a %s, settles the request on a refusal naming a token it does not offer',
    async (_mode, request, send) => {
      await open(request, [coin(1n), token({})]);

      account[send].mockRejectedValueOnce(refusal(DAI));
      await confirm();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0][1]).toBe(standardErrorCodes.rpc.internal);
    }
  );

  it.each(modes)('for a %s, settles the request on any other send error', async (_mode, request, send) => {
    await open(request, [coin(1n), token({})]);

    account[send].mockRejectedValueOnce(new Error('execution reverted'));
    await confirm();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][1]).toBe(standardErrorCodes.rpc.internal);
  });
});
