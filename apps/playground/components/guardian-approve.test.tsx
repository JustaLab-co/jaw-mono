// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  approveRecovery,
  computeRecoveryId,
  computeRequestId,
  normalizeRecoveryRequestParams,
  recoverTypedData,
  recoveryRequestCode,
  toOwnerBytes,
  type ApproveRecoveryParams,
  type Ceremony,
} from '@jaw.id/core';
import { GuardianApprove } from './guardian-approve';
import type { GuardianApproveProvider } from '../lib/recovery-approve';
import type { BrowserWallet, RecoveryBackend } from '../lib/wallet-approve';

const REQUEST_ID = `0x${'cd'.repeat(32)}`;

describe('GuardianApprove', () => {
  let container: HTMLDivElement;
  let root: Root;

  const mount = (segment: unknown, provider: GuardianApproveProvider) =>
    act(() => {
      root.render(<GuardianApprove segment={segment} provider={provider} />);
    });

  // The passkey way's button: the first on the page.
  const button = () => container.querySelector('button') ?? undefined;

  const click = async () => {
    await act(async () => {
      button()?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    act(() => {
      root = createRoot(container);
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('shows the request id from the link and asks for nothing until the guardian presses the button', () => {
    const request = vi.fn();
    mount(REQUEST_ID, { request });

    expect(container.querySelector('code')?.textContent).toBe(REQUEST_ID);
    expect(button()?.textContent).toBe('Approve with a passkey');
    expect(request).not.toHaveBeenCalled();
  });

  it('asks the wallet to approve the request the link names, in the envelope the SDK reads', async () => {
    const request = vi.fn().mockResolvedValue({ collected: 1, threshold: 2, queued: false });
    mount(REQUEST_ID, { request });

    await click();

    expect(request).toHaveBeenCalledTimes(1);
    const [{ method, params }] = request.mock.calls[0];
    expect(method).toBe('wallet_approveRecovery');
    expect(normalizeRecoveryRequestParams(params, 'wallet_approveRecovery')).toEqual({ requestId: REQUEST_ID });
  });

  it('says it is waiting while the wallet is open, and lets the guardian press once', async () => {
    let answer: (value: unknown) => void = () => undefined;
    const request = vi.fn(() => new Promise((resolve) => (answer = resolve)));
    mount(REQUEST_ID, { request });

    await click();
    expect(button()?.textContent).toBe('Waiting for the passkey…');
    expect(button()?.disabled).toBe(true);
    await click();
    expect(request).toHaveBeenCalledTimes(1);

    await act(async () => answer({ collected: 1, threshold: 2, queued: false }));
    expect(button()?.textContent).toBe('Approve with a passkey');
    expect(button()?.disabled).toBe(false);
  });

  it('shows what the wallet answered', async () => {
    mount(REQUEST_ID, { request: async () => ({ collected: 2, threshold: 2, queued: true }) });

    await click();

    const shown = container.querySelector('pre')?.textContent ?? '';
    expect(shown.startsWith('OK\n')).toBe(true);
    expect(JSON.parse(shown.slice('OK\n'.length))).toEqual({ collected: 2, threshold: 2, queued: true });
  });

  it('shows the message of a refusal', async () => {
    mount(REQUEST_ID, {
      request: async () => {
        throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
      },
    });

    await click();

    expect(container.querySelector('pre')?.textContent).toBe('Error: User rejected the request.');
  });

  it('never shows an error object the wallet threw as it is', async () => {
    mount(REQUEST_ID, {
      request: async () => {
        throw { code: 4100, data: { reason: 'secret detail' } };
      },
    });

    await click();

    const shown = container.querySelector('pre')?.textContent ?? '';
    expect(shown).toBe('Error: The wallet refused the approval with code 4100.');
    expect(shown).not.toContain('[object Object]');
    expect(shown).not.toContain('secret detail');
  });

  it.each([
    ['a link cut short', REQUEST_ID.slice(0, 30)],
    ['a segment that is not an id', 'not-a-request'],
    ['no segment', undefined],
  ])('refuses %s with a message and no button, without asking the wallet', (_, segment) => {
    const request = vi.fn();
    mount(segment, { request });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'This link does not name a recovery request'
    );
    expect(button()).toBeUndefined();
    expect(container.querySelector('code')).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
});

describe('GuardianApprove with a browser wallet', () => {
  const GUARDIAN = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
  const STRANGER = privateKeyToAccount('0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6');
  const ACCOUNT: Address = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
  const SUBJECT: Hex = `0x8a14${'44'.repeat(60)}6a74`;
  const SALT: Hex = `0x${'22'.repeat(32)}`;
  const ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
  const commitment = toOwnerBytes(GUARDIAN.address);
  /** The request as the recovery service returns it, the account in lowercase, with GUARDIAN its one guardian. */
  const SHOWN: Ceremony = {
    requestId: ID,
    account: ACCOUNT.toLowerCase() as Address,
    subject: SUBJECT,
    salt: SALT,
    expiry: new Date(Math.floor((Date.now() + 7 * 24 * 3600 * 1000) / 1000) * 1000).toISOString(),
    createdAt: new Date().toISOString(),
    configChainId: 84_532,
    threshold: 2,
    collected: 0,
    guardians: [
      {
        recoveryId: computeRecoveryId(ACCOUNT, SIGNATURE_RECOVERY_PROVIDER_ADDRESS, commitment),
        provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
        commitment,
        delay: 172_800,
        recognized: true,
        approvedAt: null,
      },
    ],
    chains: [
      {
        chainId: 84_532,
        status: 'COLLECTING',
        executeAt: null,
        requestTxHash: null,
        executeTxHash: null,
        reason: null,
      },
    ],
  };

  let container: HTMLDivElement;
  let root: Root;

  /** A browser wallet holding `holder`: it shares the holder's address and signs with its key. */
  const walletOf = (holder: PrivateKeyAccount) => {
    const asked: string[] = [];
    const wallet: BrowserWallet = {
      request: async ({ method, params }) => {
        asked.push(method);
        if (method === 'eth_requestAccounts') return [holder.address.toLowerCase()];
        if (method === 'eth_signTypedData_v4')
          return holder.signTypedData(JSON.parse((params as [Address, string])[1]));
        throw { code: 4200, message: `Unsupported method ${method}` };
      },
    };
    return { wallet, asked };
  };

  const mount = (props: {
    findWallet: () => BrowserWallet | undefined;
    backend: RecoveryBackend;
    provider?: GuardianApproveProvider;
  }) =>
    act(() => {
      root.render(
        <GuardianApprove
          segment={ID}
          provider={props.provider ?? { request: vi.fn() }}
          apiKey="playground-key"
          findWallet={props.findWallet}
          backend={props.backend}
        />
      );
    });

  const buttonNamed = (name: string) =>
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent === name);

  /** Presses the button named `name` and lets the page run until it waits on nothing. */
  const press = async (name: string) => {
    const target = buttonNamed(name);
    if (!target) throw new Error(`no button named ${name}`);
    await act(async () => {
      target.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  const text = () => container.textContent ?? '';

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    act(() => {
      root = createRoot(container);
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('offers both ways, each named, and asks nothing until one is pressed', () => {
    const getCeremony = vi.fn();
    const findWallet = vi.fn();
    const passkey = vi.fn();
    mount({ findWallet, backend: { getCeremony, approveRecovery }, provider: { request: passkey } });

    expect(buttonNamed('Approve with a passkey')).toBeDefined();
    expect(buttonNamed('Approve with a browser wallet')).toBeDefined();
    expect(findWallet).not.toHaveBeenCalled();
    expect(getCeremony).not.toHaveBeenCalled();
    expect(passkey).not.toHaveBeenCalled();
  });

  it('shows the request, its code, the new passkey and the address that signs, with nothing signed yet', async () => {
    const { wallet, asked } = walletOf(GUARDIAN);
    const getCeremony = vi.fn(async () => SHOWN);
    mount({ findWallet: () => wallet, backend: { getCeremony, approveRecovery } });

    await press('Approve with a browser wallet');

    expect(getCeremony).toHaveBeenCalledWith(ID, 'playground-key');
    const review = container.querySelector('[aria-label="The request"]')?.textContent ?? '';
    expect(review).toContain(ACCOUNT);
    expect(review).toContain(recoveryRequestCode(ID));
    expect(review).toContain('0x8a14…6a74');
    expect(review).toContain(GUARDIAN.address);
    expect(buttonNamed('Approve with this wallet')).toBeDefined();
    expect(asked).toEqual(['eth_requestAccounts']);
  });

  it('approves with the wallet the request it showed, and says how many approvals it has', async () => {
    const { wallet, asked } = walletOf(GUARDIAN);
    const approval = { collected: 1, threshold: 2, queued: false };
    const approve = vi.fn(async (params: ApproveRecoveryParams) => {
      await params.signer.signTypedData(recoverTypedData(params.ceremony as Ceremony));
      return approval;
    });
    mount({ findWallet: () => wallet, backend: { getCeremony: async () => SHOWN, approveRecovery: approve } });

    await press('Approve with a browser wallet');
    await press('Approve with this wallet');

    expect(approve).toHaveBeenCalledTimes(1);
    const [params] = approve.mock.calls[0];
    expect(params.ceremony).toBe(SHOWN);
    expect(params.signer.address).toBe(GUARDIAN.address);
    expect(asked).toEqual(['eth_requestAccounts', 'eth_signTypedData_v4']);
    expect(text()).toContain('You approved: 1 of 2.');
    const shown = container.querySelector('pre')?.textContent ?? '';
    expect(shown.startsWith('OK\n')).toBe(true);
    expect(JSON.parse(shown.slice('OK\n'.length))).toEqual(approval);
  });

  it('says in plain words that a wallet that is no guardian of the request can’t approve it, with nothing signed', async () => {
    const { wallet, asked } = walletOf(STRANGER);
    mount({ findWallet: () => wallet, backend: { getCeremony: async () => SHOWN, approveRecovery } });

    await press('Approve with a browser wallet');
    await press('Approve with this wallet');

    expect(container.querySelector('pre')?.textContent).toBe(
      'Error: This wallet isn’t a guardian of this account. Approve with the wallet the owner added as a guardian.'
    );
    expect(asked).toEqual(['eth_requestAccounts']);
  });

  it('says there is no browser wallet when the browser injects none', async () => {
    const getCeremony = vi.fn();
    mount({ findWallet: () => undefined, backend: { getCeremony, approveRecovery } });

    await press('Approve with a browser wallet');

    expect(container.querySelector('pre')?.textContent).toBe(
      'Error: No browser wallet found. Open this page in a browser with a wallet extension, or in your wallet app’s browser.'
    );
    expect(getCeremony).not.toHaveBeenCalled();
    expect(buttonNamed('Approve with this wallet')).toBeUndefined();
  });

  it('shows no approval for what came back for the id when it is another request', async () => {
    const { wallet, asked } = walletOf(GUARDIAN);
    const other = { ...SHOWN, salt: `0x${'33'.repeat(32)}` as Hex };
    mount({ findWallet: () => wallet, backend: { getCeremony: async () => other, approveRecovery } });

    await press('Approve with a browser wallet');

    expect(container.querySelector('pre')?.textContent).toBe(
      'Error: What came back for this request isn’t the request its link names. Don’t approve it.'
    );
    expect(buttonNamed('Approve with this wallet')).toBeUndefined();
    expect(asked).toEqual([]);
  });
});
