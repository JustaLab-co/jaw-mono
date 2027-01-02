// @vitest-environment jsdom
// The revoke hands the dapp what the relay answered, so a revoke the relay has
// not seen on-chain yet reaches it as `pending` instead of a plain success. The
// dialog is stubbed and confirmed through its props.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import {
  decryptContent,
  deriveSharedSecret,
  exportKeyToHexString,
  generateKeyPair,
  importKeyFromHexString,
  standardErrors,
  type Chain,
} from '@jaw.id/core';
import { CryptoHandler } from '../../lib/crypto-handler';
import { SDKRequestType } from '../../lib/sdk-types';
import { recordKeysAndConsole } from '../../testing/printed-keys';
import { refusingAccount } from '../../testing/refusing-account';

const revokePermission = vi.fn();
const grantPermissions = vi.fn();
let account: object;

type DialogProps = {
  isLoadingTokenInfo?: boolean;
  onCancel?: () => void;
  onConfirm?: () => void;
  calls?: Array<{ checker?: string; rule?: string }>;
  note?: string;
  swapDestination?: string;
  spends?: object[];
  feeRefill?: object;
  spenderAddress?: string;
  isSuccess?: boolean;
};
let dialogProps: DialogProps = {};
let storedPermission: unknown = null;
/** The calls the screen last estimated the fee over. */
let estimatedCalls: Array<{ to: string; data?: string }> = [];
/** What a token contract answers, or null when it can't be read. */
let tokenReads: Record<string, unknown> | null = null;
vi.mock('@jaw.id/ui', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/ui')>();
  return {
    ...actual,
    getPublicClient: () => ({
      readContract: async ({ functionName }: { functionName: string }) => {
        if (!tokenReads) throw new Error('offline');
        return tokenReads[functionName];
      },
    }),
    PermissionDialog: (props: DialogProps) => {
      dialogProps = props;
      return null;
    },
    usePermissionRevocation: () => ({ permission: storedPermission, loading: false, problem: null }),
    useGasEstimation: (options: { transactionCalls: typeof estimatedCalls }) => {
      estimatedCalls = options.transactionCalls;
      return {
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
      };
    },
  };
});

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return { ...actual, handleGetCapabilitiesRequest: async () => ({}) };
});

// The relay is read over axios, outside the fetch the refusing account fakes, so
// a revoke gets the stored permission from here.
let relayPermission: unknown;
vi.mock('../../../../../packages/core/src/api/rest', () => ({
  restCall: async (route: string) => {
    if (route !== 'GET_PERMISSION') throw new Error(`${route} is not part of this test`);
    return relayPermission;
  },
}));

vi.mock('../../hooks', () => ({
  useSessionAccount: () => ({
    account,
    isLoading: false,
    walletAddress: '0x1111111111111111111111111111111111111111',
  }),
}));

const { PermissionModal } = await import('./index');
const { RequestModals } = await import('../RequestModals');

const CHAIN = { id: 8453, rpcUrl: 'https://rpc.example' } as Chain;
const REQUEST = {
  method: 'wallet_revokePermissions' as const,
  params: [{ id: `0x${'ab'.repeat(32)}`, address: '0x1111111111111111111111111111111111111111' }],
};

let root: Root;
let container: HTMLDivElement;

/** Renders the revoke modal, confirms it, and returns what reached onSuccess. */
async function confirmRevoke() {
  const onSuccess = vi.fn();
  const onError = vi.fn();
  await act(async () => {
    root.render(
      <PermissionModal
        permissionRequest={REQUEST as never}
        chain={CHAIN}
        apiKey="test-key"
        onSuccess={onSuccess}
        onError={onError}
      />
    );
  });
  await act(async () => dialogProps.onConfirm?.());
  expect(onError).not.toHaveBeenCalled();
  return onSuccess;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  revokePermission.mockReset();
  grantPermissions.mockReset();
  grantPermissions.mockResolvedValue({ permissionId: `0x${'cd'.repeat(32)}` });
  account = { revokePermission, grantPermissions };
  dialogProps = {};
  storedPermission = null;
  tokenReads = null;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('PermissionModal revoke', () => {
  it('hands the dapp the pending answer the relay gave', async () => {
    revokePermission.mockResolvedValue({ success: true, pending: true });

    const onSuccess = await confirmRevoke();

    expect(revokePermission).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith({ success: true, pending: true });
  });

  it('hands the dapp a plain success when the relay removed it right away', async () => {
    revokePermission.mockResolvedValue({ success: true });

    const onSuccess = await confirmRevoke();

    expect(onSuccess).toHaveBeenCalledWith({ success: true });
  });

  // ReactUIHandler's revoke screen draws no checker, so this one leaves it out too, or the keys
  // screen alone would open "Allowed calls" and show "Checked by".
  it('leaves the checker off the calls it shows, as the other host does', async () => {
    storedPermission = {
      permissionId: REQUEST.params[0].id,
      account: '0x1111111111111111111111111111111111111111',
      spender: '0x2222222222222222222222222222222222222222',
      start: 1_700_000_000,
      end: 2_000_000_000,
      salt: '0x2a',
      calls: [
        {
          target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
          selector: '0xa9059cbb',
          checker: '0x398b9d939E7E616E03eA99601c835C920621B2ca',
        },
      ],
      spends: [],
      chainId: '0x2105',
    };

    await act(async () => {
      root.render(
        <PermissionModal
          permissionRequest={REQUEST as never}
          chain={CHAIN}
          apiKey="test-key"
          onSuccess={() => undefined}
          onError={() => undefined}
        />
      );
    });

    expect(dialogProps.calls).toHaveLength(1);
    expect(dialogProps.calls?.[0].checker).toBeUndefined();
  });

  it('reports a dismissed passkey prompt as 4001, through a real account', async () => {
    const refusing = await refusingAccount();
    account = refusing.account;
    const onError = vi.fn();
    relayPermission = {
      account: refusing.account.address,
      spender: '0x2222222222222222222222222222222222222222',
      start: 1_700_000_000,
      end: 2_000_000_000,
      salt: '0x2a',
      calls: [],
      spends: [],
      chainId: '0x2105',
    };
    // What getHash of the deployed JustaPermissionManager on Base gives the permission above.
    const id = '0x479430c8a897b8612950e0188209a54276140679a47564b818b27ff468835de5';
    const request = { ...REQUEST, params: [{ id, address: refusing.account.address }] };
    await act(async () => {
      root.render(
        <PermissionModal permissionRequest={request as never} chain={CHAIN} apiKey="test-key" onError={onError} />
      );
    });
    await act(async () => dialogProps.onConfirm?.());

    expect(refusing.prompt).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4001);
  });

  it('names no spender when there is no permission to show', async () => {
    await act(async () => {
      root.render(<PermissionModal permissionRequest={REQUEST as never} chain={CHAIN} apiKey="test-key" />);
    });

    expect(dialogProps.spenderAddress).toBe('');
  });

  it('tells the dapp the revoke succeeded when the relay had no row left to remove', async () => {
    revokePermission.mockResolvedValue({ success: false });

    const onSuccess = await confirmRevoke();

    expect(onSuccess).toHaveBeenCalledWith({ success: true });
  });
});

/**
 * The checker is part of what the passkey signs, and keys passes `permissionDetails.calls` to
 * `grantPermissions` unchanged, so the screen has to show the same checker or it hides part of
 * the signed permission.
 */
describe('PermissionModal grant', () => {
  const CHECKER = '0x398b9d939E7E616E03eA99601c835C920621B2ca';

  it('shows the checker it signs', async () => {
    const request = {
      method: 'wallet_grantPermissions' as const,
      params: [
        {
          expiry: Math.floor(Date.now() / 1000) + 86_400,
          spender: '0x2222222222222222222222222222222222222222',
          permissions: {
            calls: [
              {
                target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
                functionSignature: 'transfer(address,uint256)',
                checker: CHECKER,
              },
            ],
          },
        },
      ],
    };
    await act(async () => {
      root.render(
        <PermissionModal
          permissionRequest={request as never}
          chain={CHAIN}
          apiKey="test-key"
          onSuccess={vi.fn()}
          onError={vi.fn()}
        />
      );
    });
    await act(async () => dialogProps.onConfirm?.());

    expect(dialogProps.calls?.[0].checker).toBe(CHECKER);
    expect(grantPermissions).toHaveBeenCalledTimes(1);
    expect(grantPermissions.mock.calls[0][2].calls[0].checker).toBe(CHECKER);
  });
});

/**
 * Account.grantPermissions sends [prefund?, CallRules.create(rule)…, approve], so the fee is
 * estimated over that batch. Without the creates, an approve naming a checker not made yet reverts
 * in estimation with CheckerHasNoCode, and Confirm never enables.
 */
describe('PermissionModal estimates a grant with its rule creates in the batch', () => {
  // packages/core/vectors/call-rules.json: CallRules' address, valid entries 0 and 1, their checkers
  // from the deployed CallRules' `predict`, and the create calldata from `cast calldata`.
  const CALL_RULES = '0xc2aca3D292Ef9d322bf82DdC79db16399B6F1c7d';
  const LANDLORD = {
    rule: '0xa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d020101000000000000000000000000000000000000000000000000000000000003d090',
    checker: '0xa3c43d39f1C251Bc5fDA9C7676c43404924C8Ebe',
    createCalldata:
      '0xcf5ba53f0000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000004aa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d020101000000000000000000000000000000000000000000000000000000000003d09000000000000000000000000000000000000000000000',
  };
  const ONE_LINE = {
    rule: '0xa9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d',
    createCalldata:
      '0xcf5ba53f00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000000000000000000000000000000000000000027a9059cbb0000010000000000000000000000000000000000000000000000000000000000001a4d00000000000000000000000000000000000000000000000000',
  };
  // `approve(Permission)` on the permission manager, the selector `cast sig` gives for the Solidity
  // signature (packages/core/vectors/permission-calls.json).
  const APPROVE_SELECTOR = '0x4afa25af';
  const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

  async function openGrant(calls: unknown[]) {
    const request = {
      method: 'wallet_grantPermissions' as const,
      params: [
        {
          expiry: Math.floor(Date.now() / 1000) + 86_400,
          spender: '0x2222222222222222222222222222222222222222',
          permissions: { calls },
        },
      ],
    };
    await act(async () => {
      root.render(
        <PermissionModal
          permissionRequest={request as never}
          chain={{ id: 84532, rpcUrl: 'https://rpc.example' } as Chain}
          apiKey="test-key"
          onSuccess={vi.fn()}
          onError={vi.fn()}
        />
      );
    });
  }
  const ruled = (...rules: Array<{ rule: string }>) =>
    rules.map((v) => ({ target: TOKEN, functionSignature: 'transfer(address,uint256)', rule: v.rule }));

  beforeEach(() => {
    estimatedCalls = [];
  });

  it('estimates the create right before the approval', async () => {
    await openGrant(ruled(LANDLORD));

    expect(estimatedCalls).toHaveLength(2);
    expect(estimatedCalls[0]).toEqual({ to: CALL_RULES, data: LANDLORD.createCalldata });
    expect(estimatedCalls[1].data?.startsWith(APPROVE_SELECTOR)).toBe(true);
  });

  it('estimates one create per distinct rule, in the order the calls first name them', async () => {
    await openGrant(ruled(LANDLORD, ONE_LINE, LANDLORD));

    expect(estimatedCalls.slice(0, -1).map((call) => call.data)).toEqual([
      LANDLORD.createCalldata,
      ONE_LINE.createCalldata,
    ]);
  });

  it('estimates no create for a grant without a rule', async () => {
    await openGrant([{ target: TOKEN, functionSignature: 'transfer(address,uint256)' }]);

    expect(estimatedCalls).toHaveLength(1);
    expect(estimatedCalls.map((call) => call.to)).not.toContain(CALL_RULES);
  });

  // As the SDK sends it, with the rule's checker written in. The dialog states the rule, and the
  // grant signs the call the screen showed: Account.grantPermissions makes that checker in its batch.
  it('hands the dialog the rule with its checker, and grants the same call', async () => {
    await openGrant([{ ...ruled(LANDLORD)[0], checker: LANDLORD.checker }]);
    await act(async () => dialogProps.onConfirm?.());

    expect(dialogProps.calls?.[0]).toMatchObject({ rule: LANDLORD.rule, checker: LANDLORD.checker });
    expect(grantPermissions.mock.calls[0][2].calls[0]).toMatchObject({
      rule: LANDLORD.rule,
      checker: LANDLORD.checker,
    });
  });
});

/**
 * A swap permission names the one token its swaps may buy, outside what gets signed. The owner
 * has to see it, and it must not change the permission the passkey signs.
 */
describe('PermissionModal swap destination', () => {
  const WETH = '0x4200000000000000000000000000000000000006';
  const permissions = {
    calls: [{ target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', functionSignature: 'approve(address,uint256)' }],
  };
  const grantWith = (capabilities: Record<string, unknown>) => ({
    method: 'wallet_grantPermissions' as const,
    params: [
      {
        expiry: Math.floor(Date.now() / 1000) + 86_400,
        spender: '0x2222222222222222222222222222222222222222',
        permissions,
        capabilities,
      },
    ],
  });
  const render = async (request: unknown, onError = vi.fn()) => {
    await act(async () => {
      root.render(
        <PermissionModal
          permissionRequest={request as never}
          chain={CHAIN}
          apiKey="test-key"
          onSuccess={vi.fn()}
          onError={onError}
        />
      );
    });
    return onError;
  };

  it('hands the dialog the token and signs the permission unchanged', async () => {
    await render(grantWith({ swapDestination: WETH.toLowerCase() }));
    await act(async () => dialogProps.onConfirm?.());

    expect(dialogProps.swapDestination).toBe(WETH);
    expect(grantPermissions).toHaveBeenCalledTimes(1);
    expect(grantPermissions.mock.calls[0][2]).toEqual({ spends: [], calls: permissions.calls });
  });

  it('reports a dismissed passkey prompt as 4001, wrapped the way ox throws it', async () => {
    grantPermissions.mockRejectedValueOnce(
      Object.assign(new Error('Failed to request credential.'), {
        name: 'Authentication.SignFailedError',
        cause: new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'),
      })
    );
    const onError = await render(grantWith({}));
    await act(async () => dialogProps.onConfirm?.());

    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4001);
  });

  // The case above hands the modal the error ox throws. This one lets a real
  // Account and ox build it, so a layer in between that drops `cause` fails here.
  it('reports a dismissed passkey prompt as 4001, through a real account', async () => {
    const refusing = await refusingAccount();
    account = refusing.account;
    const onError = await render(grantWith({}));
    await act(async () => dialogProps.onConfirm?.());

    expect(refusing.prompt).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4001);
  });

  it('reports any other failure to grant as -32603', async () => {
    grantPermissions.mockRejectedValueOnce(new Error('relay unreachable'));
    const onError = await render(grantWith({}));
    await act(async () => dialogProps.onConfirm?.());

    expect(onError).toHaveBeenCalledWith(expect.any(Error), -32603);
  });

  it('shows no swap token when the request names none', async () => {
    await render(grantWith({}));

    expect(dialogProps.swapDestination).toBeUndefined();
  });

  it('refuses a request whose swap token is not an address, before the screen opens', async () => {
    const onError = await render(grantWith({ swapDestination: 'WETH' }));

    expect(onError).toHaveBeenCalledWith(expect.any(Error), -32602);
    expect(dialogProps.onConfirm).toBeUndefined();
  });

  // RequestModals passes onError inline, so every re-render hands the modal a new function.
  it('refuses a malformed swap token once, however often the host re-renders', async () => {
    const refused = vi.fn();
    const request = grantWith({ swapDestination: 'WETH' });
    await render(
      request,
      vi.fn((...args) => refused(...args))
    );
    await render(
      request,
      vi.fn((...args) => refused(...args))
    );

    expect(refused).toHaveBeenCalledTimes(1);
  });
});

describe('PermissionModal and the note of a permission', () => {
  const grantRequest = (note?: unknown) => ({
    method: 'wallet_grantPermissions' as const,
    params: [
      {
        expiry: Math.floor(Date.now() / 1000) + 86_400,
        spender: '0x2222222222222222222222222222222222222222',
        permissions: {
          calls: [
            { target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', functionSignature: 'transfer(address,uint256)' },
          ],
        },
        ...(note === undefined ? {} : { note }),
      },
    ],
  });

  async function open(request: unknown) {
    const onError = vi.fn();
    await act(async () => {
      root.render(
        <PermissionModal
          permissionRequest={request as never}
          chain={CHAIN}
          apiKey="test-key"
          onSuccess={vi.fn()}
          onError={onError}
        />
      );
    });
    return onError;
  }

  it('shows the note of a grant trimmed, and grants with that same note', async () => {
    await open(grantRequest('  Daily DCA into ETH  '));
    await act(async () => dialogProps.onConfirm?.());

    expect(dialogProps.note).toBe('Daily DCA into ETH');
    expect(grantPermissions).toHaveBeenCalledTimes(1);
    expect(grantPermissions.mock.calls[0][6]?.note).toBe('Daily DCA into ETH');
  });

  it('shows no note and grants with none when the request has none', async () => {
    await open(grantRequest());
    await act(async () => dialogProps.onConfirm?.());

    expect(dialogProps.note).toBeUndefined();
    expect(grantPermissions.mock.calls[0][6]?.note).toBeUndefined();
  });

  // An SDK from before notes skips the check, so keys refuses the request itself.
  it('refuses a grant whose note breaks the rule with -32602, before it shows anything', async () => {
    const onError = await open(grantRequest('Daily \u202EDCA'));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][1]).toBe(-32602);
    // Nothing was shown: no screen, so no Confirm that could still grant.
    expect(dialogProps.onConfirm).toBeUndefined();
    expect(dialogProps.note).toBeUndefined();
    expect(grantPermissions).not.toHaveBeenCalled();
  });

  it('shows the note a revoked permission was stored with', async () => {
    storedPermission = {
      permissionId: REQUEST.params[0].id,
      account: '0x1111111111111111111111111111111111111111',
      spender: '0x2222222222222222222222222222222222222222',
      start: 1_700_000_000,
      end: 2_000_000_000,
      salt: '0x2a',
      calls: [],
      spends: [],
      chainId: '0x2105',
      note: 'Daily DCA into ETH',
    };

    await open(REQUEST);

    expect(dialogProps.note).toBe('Daily DCA into ETH');
  });
});

describe('PermissionModal and the monthly network fees', () => {
  const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const SPENDER = '0x2222222222222222222222222222222222222222';
  const permissions = {
    calls: [{ target: USDC, functionSignature: 'transfer(address,uint256)' }],
    spends: [{ token: USDC, allowance: '500000000', unit: 'day' }],
  };
  const render = async (capabilities?: Record<string, unknown>, note?: string) => {
    const onError = vi.fn();
    const params = [{ expiry: 1_900_000_000, spender: SPENDER, permissions, capabilities, note }];
    await act(async () => {
      root.render(
        <PermissionModal
          permissionRequest={{ method: 'wallet_grantPermissions', params } as never}
          chain={CHAIN}
          apiKey="test-key"
          onSuccess={vi.fn()}
          onError={onError}
        />
      );
    });
    return onError;
  };

  beforeEach(() => {
    tokenReads = { decimals: 6, symbol: 'USDC' };
  });

  it.each([
    ['1000000', '1'],
    ['1234567', '1.234567'],
    ['0xf4240', '1'],
  ])('shows a limit of %s as %s USDC a month, and grants it', async (monthlyLimit, amount) => {
    await render({ feeRefill: { monthlyLimit } });

    expect(dialogProps.feeRefill).toMatchObject({ amount, token: 'USDC', tokenAddress: USDC, duration: '1 Month' });
    expect(dialogProps.spends).toMatchObject([{ amount: '500', duration: '1 Day' }]);

    await act(async () => dialogProps.onConfirm?.());
    expect(grantPermissions.mock.calls[0][2]).toEqual(permissions);
    expect(grantPermissions.mock.calls[0][6]).toEqual({ feeRefill: { monthlyLimit } });
  });

  it('shows the limit in the decimals of the token', async () => {
    tokenReads = { decimals: 18, symbol: 'USDC' };
    await render({ feeRefill: { monthlyLimit: '1500000000000000000' } });

    expect(dialogProps.feeRefill).toMatchObject({ amount: '1.5' });
  });

  it('shows the limit in base units when the decimals cannot be read', async () => {
    tokenReads = null;
    await render({ feeRefill: { monthlyLimit: '1000000' } });

    expect(dialogProps.feeRefill).toMatchObject({ amount: '1000000', decimalsUnknown: true });
  });

  it('shows none and grants none when the request asks for none', async () => {
    await render();
    await act(async () => dialogProps.onConfirm?.());

    expect(dialogProps.spends).toHaveLength(1);
    expect(dialogProps.feeRefill).toBeUndefined();
    expect(grantPermissions.mock.calls[0][6]).toBeUndefined();
  });

  it.each([[{ monthlyLimit: '1.5' }], [{ monthlyLimit: '0' }], [false]])(
    'refuses %j with -32602 before it shows anything',
    async (feeRefill) => {
      const onError = await render({ feeRefill });

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(expect.any(Error), -32602);
      expect(dialogProps.onConfirm).toBeUndefined();
    }
  );

  const quotes = (...tokens: string[]) =>
    new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { quotes: tokens.map((token) => ({ token, postOpGas: '0x1', exchangeRate: '0x1', paymaster: token })) },
      })
    );
  /** Holds the answer of the paymaster until the test gives it. */
  const holdPaymaster = () => {
    let answer: (response: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => (answer = resolve));
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) =>
      String(init?.body).includes('jaw_getTokenQuotes') ? held : Promise.reject(new Error('offline'))
    );
    return (response: Response) => act(async () => answer(response));
  };

  it('refuses a token the paymaster does not take once with -32602, without a confirm', async () => {
    const answer = holdPaymaster();
    const onError = await render({ feeRefill: { monthlyLimit: '1000000' } });
    expect(dialogProps.isLoadingTokenInfo).toBe(true);
    await answer(quotes());

    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining(`does not take ${USDC}`) }),
      -32602
    );
    expect(grantPermissions).not.toHaveBeenCalled();
  });

  it('answers a cancel once, whatever the paymaster says after it', async () => {
    const answer = holdPaymaster();
    const onError = await render({ feeRefill: { monthlyLimit: '1000000' } });
    await act(async () => dialogProps.onCancel?.());
    await answer(quotes());
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), 4001);
  });

  it('can be confirmed once the paymaster takes the token', async () => {
    const answer = holdPaymaster();
    const onError = await render({ feeRefill: { monthlyLimit: '1000000' } });
    await answer(quotes(USDC));

    await vi.waitFor(() => expect(dialogProps.isLoadingTokenInfo).toBe(false));
    expect(onError).not.toHaveBeenCalled();
  });

  it('answers once when the note, the limit and the swap token are all refused', async () => {
    const onError = await render({ feeRefill: { monthlyLimit: '0' }, swapDestination: 'nope' }, 'x'.repeat(10_000));

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), -32602);
  });
});

describe('The answer the app gets to a grant with monthly network fees', () => {
  const ORIGIN = 'https://app.example';
  const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const feeRefill = { ready: false, permission: { permissionId: '0xfee' } };
  const params = [
    {
      expiry: 1_900_000_000,
      spender: '0x2222222222222222222222222222222222222222',
      permissions: { calls: [], spends: [{ token: USDC, allowance: '500000000', unit: 'day' }] },
      capabilities: { feeRefill: { monthlyLimit: '1000000' } },
    },
  ];

  /** Confirms the grant in the popup and returns its answer as the app decrypts it. */
  async function grant() {
    const app = await generateKeyPair();
    const popup = new CryptoHandler();
    await popup.ensureSession(ORIGIN, await exportKeyToHexString('public', app.publicKey));
    let answer: ReturnType<CryptoHandler['createEncryptedResponse']> | undefined;
    await act(async () => {
      root.render(
        <RequestModals
          pendingRequest={{
            origin: ORIGIN,
            type: SDKRequestType.GRANT_PERMISSIONS,
            requestId: 'req-1',
            correlationId: 'corr-1',
            metadata: null,
            method: 'wallet_grantPermissions',
            params,
            chain: { id: CHAIN.id, rpcUrl: 'https://rpc.example' },
            onApprove: async (result) => {
              answer = popup.createEncryptedResponse('req-1' as never, 'corr-1', result);
              await answer;
            },
            onReject: async (message, code, data) => {
              answer = popup.createEncryptedErrorResponse('req-1' as never, 'corr-1', code!, message, data);
              await answer;
            },
          }}
          communicator={{ requestClose: () => undefined } as never}
          apiKey="test-key"
          currentOrigin={ORIGIN}
          txData={null}
          setPhase={() => undefined}
          setError={() => undefined}
          scheduleClose={() => undefined}
          finishDeliveredFlow={() => undefined}
          closeDelayMs={0}
          signDelivered={false}
          connectedAccount={{ address: '0x1111111111111111111111111111111111111111', name: null }}
        />
      );
    });
    await act(async () => dialogProps.onConfirm?.());
    await vi.waitFor(() => expect(answer).toBeDefined());
    const { sender, content } = await answer!;
    const secret = await deriveSharedSecret(app.privateKey, await importKeyFromHexString('public', sender));
    if (!('encrypted' in content)) throw new Error('The popup answered in the clear');
    const { iv, cipherText } = content.encrypted;
    // jsdom hands out ArrayBuffers of its own realm, which WebCrypto refuses; a Buffer is accepted.
    const encrypted = { iv, cipherText: Buffer.from(new Uint8Array(cipherText)) as unknown as ArrayBuffer };
    return ((await decryptContent(encrypted, secret)) as { result: unknown }).result;
  }

  it('carries the fee permission as the account gave it', async () => {
    grantPermissions.mockResolvedValue({ permissionId: '0xabc', feeRefill });

    expect(await grant()).toEqual({ value: { permissionId: '0xabc', feeRefill } });
  });

  it('carries the fee permission left to revoke when the grant failed, and no other data', async () => {
    grantPermissions.mockRejectedValue(
      standardErrors.rpc.internal({ message: 'not saved', data: { feeRefill, other: 'internal' } })
    );

    expect(await grant()).toEqual({ error: { code: -32603, message: 'not saved', data: { feeRefill } } });
  });

  it('carries no data when the grant failed with nothing left to revoke', async () => {
    grantPermissions.mockRejectedValue(
      standardErrors.rpc.internal({ message: 'reverted', data: { other: 'internal' } })
    );

    expect(await grant()).toEqual({ error: { code: -32603, message: 'reverted' } });
  });

  it('keeps the private keys and the session key out of the console when the grant failed', async () => {
    const recorded = recordKeysAndConsole();
    grantPermissions.mockRejectedValue(standardErrors.rpc.internal({ message: 'not saved', data: { feeRefill } }));

    await grant();

    const output = recorded.output();
    const keys = await recorded.keys();
    recorded.restore();
    expect(output).toContain('not saved');
    expect(keys.privateKeys).toBeGreaterThan(0);
    expect(keys.sessionKeys).toBeGreaterThan(0);
    for (const key of keys.forms) expect(output).not.toContain(key);
  });
});

describe('PermissionModal success tick', () => {
  const render = (isSuccess?: boolean) =>
    act(async () => {
      root.render(
        <PermissionModal
          permissionRequest={REQUEST as never}
          chain={CHAIN}
          apiKey="test-key"
          onSuccess={() => undefined}
          onError={() => undefined}
          isSuccess={isSuccess}
        />
      );
    });

  it('shows no tick until the page says the result was delivered', async () => {
    await render();

    expect(dialogProps.isSuccess).toBeFalsy();
  });

  it('shows the tick once the page delivered the result', async () => {
    await render(true);

    expect(dialogProps.isSuccess).toBe(true);
  });
});
