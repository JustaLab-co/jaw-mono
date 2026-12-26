// @vitest-environment jsdom
// After a permission is granted or revoked, the dApp gets its answer at once and the dialog holds
// the success tick for a moment before it goes away, as the signing dialogs do. The dialog is
// stubbed and confirmed through its props, as in the permission fee refusal test.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';

const OWNER = '0x1111111111111111111111111111111111111111';
const SPENDER = '0x2222222222222222222222222222222222222222';
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PERMISSION_ID = `0x${'ab'.repeat(32)}`;

const account = vi.hoisted(() => ({
  address: '0x1111111111111111111111111111111111111111',
  calculateGasCost: async () => '0.0002',
  getSmartAccountFor: async () => ({}),
  getChain: () => ({ id: 84532 }),
  grantPermissions: vi.fn(),
  revokePermission: vi.fn(),
}));
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  Account: { get: async () => account, getAuthenticatedAddress: () => OWNER },
  handleGetCapabilitiesRequest: async () => ({}),
}));
// One object across renders, as the real hook's state is.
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

type DialogProps = { onConfirm: () => Promise<void>; isSuccess?: boolean };
let dialog: DialogProps | undefined;
vi.mock('../components/PermissionDialog', () => ({
  PermissionDialog: (props: DialogProps) => {
    dialog = props;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

const cases = [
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
    { success: true },
  ],
] as const;

const container = () => document.querySelector('[data-jaw-modal-container]');

async function flush() {
  for (let i = 0; i < 10; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
}

let handler: ReactUIHandler | undefined;

async function open(request: unknown) {
  handler = new ReactUIHandler();
  (handler as unknown as { config: Record<string, unknown> }).config = {
    apiKey: 'test-key',
    defaultChainId: 84532,
    paymasters: {},
  };
  const answer: { value?: unknown } = {};
  await act(async () => {
    void handler!.request(request as Parameters<ReactUIHandler['request']>[0]).then((r) => (answer.value = r));
  });
  await flush();
  return answer;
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
  account.grantPermissions.mockReset();
  account.revokePermission.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  await act(async () => (handler as unknown as { pendingTeardown?: () => void } | undefined)?.pendingTeardown?.());
  handler = undefined;
  vi.useRealTimers();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ReactUIHandler permission success', () => {
  it.each([cases[0]])(
    'for a %s, answers the dApp first, then holds the success tick',
    async (_mode, request, method, sent) => {
      account[method].mockResolvedValue(sent);
      const answer = await open(request);
      expect(dialog?.isSuccess).toBeFalsy();

      vi.useFakeTimers();
      await act(() => dialog!.onConfirm());

      expect(account[method]).toHaveBeenCalledTimes(1);
      expect(answer.value).toMatchObject({ approved: true });
      expect(dialog?.isSuccess).toBe(true);
      expect(container()).not.toBeNull();

      await act(async () => vi.advanceTimersByTime(849));
      expect(container()).not.toBeNull();
      await act(async () => vi.advanceTimersByTime(1));
      expect(container()).toBeNull();
    }
  );

  // Core's revokePermission returns once the operation is mined without reading whether it
  // succeeded, so a revoke that reverted would end on a green tick while the spender can still use
  // the permission. Until core reports that, a revoke answers and closes as before.
  it.each([
    ['the relay removed', { success: true }],
    ['the relay has not indexed yet', { success: true, pending: true }],
  ] as const)('answers a revoke %s and closes without a tick', async (_n, sent) => {
    account.revokePermission.mockResolvedValue(sent);
    const answer = await open(cases[1][1]);

    await act(() => dialog!.onConfirm());

    expect(answer.value).toMatchObject({ approved: true, data: sent });
    expect(dialog?.isSuccess).toBeFalsy();
    expect(container()).toBeNull();
  });

  // The provider cleans the handler up as soon as a request made through a temporary signer
  // resolves, and on a disconnect. A dialog holding its tick finishes it, then goes with its root.
  it('lets a dialog holding its tick finish when the handler is cleaned up, then unmounts it', async () => {
    account.grantPermissions.mockResolvedValue({ permissionsContext: '0x' });
    await open(cases[0][1]);
    vi.useFakeTimers();
    await act(() => dialog!.onConfirm());
    const held = container()!;

    await act(async () => handler!.cleanup());

    expect(container()).toBe(held);
    expect(dialog?.isSuccess).toBe(true);
    await act(async () => vi.advanceTimersByTime(850));
    expect(container()).toBeNull();
    expect(held.childElementCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(cases)('for a %s, shows no success tick when it fails', async (_mode, request, method) => {
    account[method].mockRejectedValue(new Error('relay unreachable'));
    const answer = await open(request);

    await act(() => dialog!.onConfirm());
    await flush();

    expect(answer.value).toMatchObject({ approved: false });
    expect(dialog?.isSuccess).toBeFalsy();
    expect(container()).toBeNull();
  });
});
