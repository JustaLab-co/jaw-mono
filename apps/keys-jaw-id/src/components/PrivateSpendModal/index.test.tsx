// @vitest-environment jsdom
// wallet_privateTransfer and wallet_privateWithdraw in keys: the request is
// checked before anything is shown, the fee is shown before anything is proven,
// and what is sent is exactly the request on screen. The dialog, the passkey and
// the chain-facing engine are stubbed; the param checks are the real ones.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { PrfUnavailableError } from '@jaw.id/core/internal';
import { privacyKeysLabel } from '../../lib/privacy-keys';
import { PRIVACY_POOLS_PURPOSE } from '../../lib/privacy-account';

type DialogProps = {
  kind: string;
  origin: string;
  amount?: string;
  symbol?: string;
  recipient?: string;
  recipientNote?: string;
  maxFee?: string;
  maxTotal?: string;
  stage: string;
  progress?: string;
  errorMessage?: string;
  canContinue: boolean;
  onContinue: () => void;
  onConfirm: () => void;
  onCancel: () => void;
};
let dialog: DialogProps | null = null;
vi.mock('@jaw.id/ui', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/ui')>();
  return {
    ...actual,
    PrivateSpendDialog: (props: DialogProps) => {
      dialog = props;
      return null;
    },
  };
});

const ACCOUNT = '0xD413CC41024B17c1DA4123292dA650CF5cD6056b';
const FRIEND = '0xC80800000000000000000000000000000000002D';
const BNB = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
let auth = { credentialId: 'credential-1' as string | null, walletAddress: ACCOUNT as string | null, isLoading: false };
vi.mock('../../hooks', () => ({ useAuth: () => auth }));

const derivePrfKeys = vi.fn();
vi.mock('../../lib/passkey-service', () => ({
  PasskeyService: class {
    derivePrfKeys = derivePrfKeys;
  },
}));

const KEYSTORE = { keystore: true };
const openPrivacyKeystore = vi.fn(async (_seed: Uint8Array) => KEYSTORE);
vi.mock('../../lib/privacy-account', async (importActual) => ({
  ...(await importActual<typeof import('../../lib/privacy-account')>()),
  openPrivacyKeystore: (seed: Uint8Array) => openPrivacyKeystore(seed),
}));

class SpendError extends Error {
  constructor(
    message: string,
    readonly code: number
  ) {
    super(message);
    this.name = 'SpendError';
  }
}
const session = { isKeystoreRegistered: vi.fn(async () => true) };
const spend = {
  SpendError,
  privacyPoolsClient: vi.fn(() => ({ client: true })),
  readToken: vi.fn(async () => ({ address: BNB, symbol: 'BNB', decimals: 18, native: true })),
  resolveTransferRecipient: vi.fn(async () => ({ address: FRIEND, registered: true })),
  openSpendSession: vi.fn(async () => session),
  findNotes: vi.fn(async () => undefined),
  planSpend: vi.fn(),
  sendTransfer: vi.fn(),
  sendWithdrawal: vi.fn(),
};
vi.mock('../../lib/privacy-spend', () => spend);

const { PrivateSpendModal } = await import('./index');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = 'https://demo.example';
const LABEL = privacyKeysLabel(ORIGIN, PRIVACY_POOLS_PURPOSE);
const AMOUNT = 12_345_678_901_234_567n; // 0.012345678901234567 BNB
const TRANSFER = [{ token: BNB, amount: `0x${AMOUNT.toString(16)}`, to: FRIEND }];
const PLAN = {
  kind: 'transfer',
  token: BNB,
  amount: AMOUNT,
  inputCommitments: ['0xnote'],
  inputTotal: 10n ** 18n,
  maxFee: 1_100_000_000_000_000n,
  circuit: 'transact_1x2',
};

let root: Root;
let container: HTMLDivElement;

async function render(
  props: { kind?: 'transfer' | 'withdraw'; requestOrigin?: string; params?: unknown; apiKey?: string } = {}
) {
  const onSuccess = vi.fn();
  const onError = vi.fn();
  await act(async () => {
    root.render(
      <PrivateSpendModal
        kind={props.kind ?? 'transfer'}
        requestOrigin={props.requestOrigin ?? ORIGIN}
        params={'params' in props ? props.params : TRANSFER}
        apiKey={props.apiKey ?? 'test-key'}
        onSuccess={onSuccess}
        onError={onError}
      />
    );
  });
  return { onSuccess, onError };
}

const press = async (fn?: () => void) => act(async () => fn?.());
/** For a step that never finishes: starts it without waiting on it. */
const start = async (fn?: () => void) =>
  act(async () => {
    void fn?.();
  });

beforeEach(() => {
  dialog = null;
  auth = { credentialId: 'credential-1', walletAddress: ACCOUNT, isLoading: false };
  derivePrfKeys.mockReset().mockImplementation(async () => ({ [LABEL]: new Uint8Array(32).fill(1) }));
  openPrivacyKeystore.mockClear();
  session.isKeystoreRegistered.mockReset().mockResolvedValue(true);
  spend.readToken.mockClear();
  spend.resolveTransferRecipient.mockReset().mockResolvedValue({ address: FRIEND, registered: true });
  spend.findNotes.mockClear();
  spend.planSpend.mockReset().mockResolvedValue(PLAN);
  spend.sendTransfer.mockReset().mockResolvedValue({ transactionHash: '0xhash', fee: 1_000_000_000_000_000n });
  spend.sendWithdrawal.mockReset().mockResolvedValue({ transactionHash: '0xout', fee: 7n });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('PrivateSpendModal', () => {
  it('shows the exact request, then the fee after the passkey, then sends that request', async () => {
    const { onSuccess, onError } = await render();
    expect(dialog).toMatchObject({
      stage: 'review',
      origin: ORIGIN,
      amount: '0.012345678901234567',
      symbol: 'BNB',
      recipient: FRIEND,
      canContinue: true,
    });
    expect(dialog?.maxFee).toBeUndefined();
    expect(spend.resolveTransferRecipient).toHaveBeenCalledWith({ client: true }, ACCOUNT, { address: FRIEND });

    await press(dialog?.onContinue);
    // This site's private account, from the connected account's passkey; the seed goes to keys' keystore.
    expect(derivePrfKeys).toHaveBeenCalledWith('credential-1', [LABEL]);
    expect(openPrivacyKeystore).toHaveBeenCalledTimes(1);
    expect(spend.openSpendSession).toHaveBeenCalledWith(
      expect.objectContaining({ owner: ACCOUNT, keystore: KEYSTORE })
    );
    expect(spend.findNotes).toHaveBeenCalledWith(session);
    expect(spend.planSpend).toHaveBeenCalledWith(
      session,
      { kind: 'transfer', token: BNB, amount: AMOUNT },
      expect.anything()
    );
    expect(dialog).toMatchObject({ stage: 'confirm', maxFee: '0.0011', maxTotal: '0.013445678901234567' });
    expect(spend.sendTransfer).not.toHaveBeenCalled();

    await press(dialog?.onConfirm);
    expect(spend.sendTransfer).toHaveBeenCalledWith(
      session,
      PLAN,
      { address: FRIEND, registered: true },
      expect.any(Function)
    );
    expect(onSuccess).toHaveBeenCalledWith({ transactionHash: '0xhash', fee: '0x38d7ea4c68000' });
    expect(onError).not.toHaveBeenCalled();
  });

  it('withdraws to the public address in the request', async () => {
    const params = [{ token: BNB, amount: '0x10', to: FRIEND }];
    spend.planSpend.mockResolvedValue({ ...PLAN, kind: 'withdraw', amount: 16n, maxFee: 2n, circuit: 'transact_1x1' });
    const { onSuccess } = await render({ kind: 'withdraw', params });
    expect(spend.resolveTransferRecipient).not.toHaveBeenCalled();
    await press(dialog?.onContinue);
    expect(spend.planSpend).toHaveBeenCalledWith(
      session,
      { kind: 'withdraw', token: BNB, amount: 16n, to: FRIEND },
      expect.anything()
    );
    await press(dialog?.onConfirm);
    expect(spend.sendWithdrawal).toHaveBeenCalledWith(session, expect.anything(), FRIEND, expect.any(Function));
    expect(onSuccess).toHaveBeenCalledWith({ transactionHash: '0xout', fee: '0x7' });
  });

  it("says when the recipient isn't registered yet", async () => {
    spend.resolveTransferRecipient.mockResolvedValue({ address: FRIEND, registered: false });
    await render();
    expect(dialog?.recipientNote).toMatch(/isn't registered yet/);
  });

  it.each([
    ['an origin, so an app cannot name another site', [{ ...TRANSFER[0], origin: 'https://victim.example' }]],
    ['a from, so an app cannot name the paying account', [{ ...TRANSFER[0], from: ACCOUNT }]],
    ['no params', undefined],
  ])('refuses %s with -32602 before showing anything', async (_what, params) => {
    const { onError } = await render({ params });
    expect(onError).toHaveBeenCalledWith(expect.any(Error), -32602);
    expect(dialog).toBeNull();
    expect(spend.readToken).not.toHaveBeenCalled();
  });

  it('refuses a site that cannot have a private account with 4100', async () => {
    const { onError } = await render({ requestOrigin: 'chrome-extension://abcdefghijklmnop' });
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4100);
    expect(dialog).toBeNull();
  });

  it('shows why a request cannot be paid, and Cancel tells the app with its code', async () => {
    spend.resolveTransferRecipient.mockRejectedValue(new SpendError('The recipient has no private account', -32602));
    const { onError } = await render();
    expect(dialog?.errorMessage).toBe('The recipient has no private account');
    expect(dialog?.canContinue).toBe(false);
    await press(dialog?.onCancel);
    expect(onError).toHaveBeenCalledWith(expect.any(SpendError), -32602);
  });

  it('refuses to spend from an account that is not registered, with 4100', async () => {
    session.isKeystoreRegistered.mockResolvedValue(false);
    const { onError } = await render();
    await press(dialog?.onContinue);
    expect(dialog?.errorMessage).toMatch(/not registered yet/);
    expect(spend.planSpend).not.toHaveBeenCalled();
    await press(dialog?.onCancel);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4100);
  });

  it('shows a balance problem and sends its code on Cancel', async () => {
    spend.planSpend.mockRejectedValue(new SpendError('More than your approved BNB balance', -32000));
    const { onError } = await render();
    await press(dialog?.onContinue);
    expect(dialog).toMatchObject({
      stage: 'review',
      errorMessage: 'More than your approved BNB balance',
      canContinue: false,
    });
    await press(dialog?.onCancel);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), -32000);
  });

  it('answers 4001 when the user closes the passkey prompt', async () => {
    derivePrfKeys.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'NotAllowedError' }));
    const { onError } = await render();
    await press(dialog?.onContinue);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 4001);
    expect(openPrivacyKeystore).not.toHaveBeenCalled();
  });

  it('answers 4200 for a passkey without PRF', async () => {
    derivePrfKeys.mockRejectedValue(new PrfUnavailableError());
    const { onError } = await render();
    await press(dialog?.onContinue);
    expect(onError).toHaveBeenCalledWith(expect.any(PrfUnavailableError), 4200);
  });

  it('leaves the request open for a retry after another failure while preparing', async () => {
    spend.findNotes.mockRejectedValueOnce(new Error('RPC timed out'));
    const { onError } = await render();
    await press(dialog?.onContinue);
    expect(dialog).toMatchObject({ stage: 'review', errorMessage: 'RPC timed out', canContinue: true });
    expect(onError).not.toHaveBeenCalled();
    await press(dialog?.onContinue);
    expect(dialog?.stage).toBe('confirm');
  });

  it('stays on the fee when sending fails, and a fee that went up is sent to the app on Cancel', async () => {
    spend.sendTransfer.mockRejectedValueOnce(new Error('relayer busy'));
    const { onError, onSuccess } = await render();
    await press(dialog?.onContinue);
    await press(dialog?.onConfirm);
    expect(dialog).toMatchObject({ stage: 'confirm', errorMessage: 'relayer busy' });

    spend.sendTransfer.mockRejectedValueOnce(new SpendError('The relayer fee went up', -32003));
    await press(dialog?.onConfirm);
    expect(dialog?.canContinue).toBe(false);
    await press(dialog?.onCancel);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), -32003);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("fails instead of hanging when the browser blocks the prover's workers", async () => {
    spend.sendTransfer.mockReturnValue(new Promise(() => undefined));
    const { onSuccess } = await render();
    await press(dialog?.onContinue);
    await start(dialog?.onConfirm);
    expect(dialog?.stage).toBe('sending');
    await act(async () => {
      const event = new Event('securitypolicyviolation') as Event & { effectiveDirective: string };
      event.effectiveDirective = 'worker-src';
      document.dispatchEvent(event);
    });
    expect(dialog).toMatchObject({ stage: 'confirm', errorMessage: expect.stringMatching(/blocked the proof/) });
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('ignores a violation of another directive while proving', async () => {
    spend.sendTransfer.mockReturnValue(new Promise(() => undefined));
    await render();
    await press(dialog?.onContinue);
    await start(dialog?.onConfirm);
    await act(async () => {
      const event = new Event('securitypolicyviolation') as Event & { effectiveDirective: string };
      event.effectiveDirective = 'img-src';
      document.dispatchEvent(event);
    });
    expect(dialog?.stage).toBe('sending');
  });

  it('asks before the window closes while the payment is proved and relayed, and stops asking after', async () => {
    let relayed: (value: { transactionHash: `0x${string}`; fee: bigint }) => void = () => undefined;
    spend.sendTransfer.mockReturnValue(new Promise((resolve) => (relayed = resolve)));
    const { onSuccess } = await render();
    const closing = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await press(dialog?.onContinue);
    expect(closing()).toBe(false);
    await start(dialog?.onConfirm);
    expect(dialog?.stage).toBe('sending');
    expect(closing()).toBe(true);
    await act(async () => relayed({ transactionHash: `0x${'ab'.repeat(32)}`, fee: 1n }));
    expect(onSuccess).toHaveBeenCalled();
    expect(closing()).toBe(false);
  });

  it('stops asking before the window closes when sending fails', async () => {
    spend.sendTransfer.mockRejectedValue(new Error('relayer down'));
    await render();
    await press(dialog?.onContinue);
    await press(dialog?.onConfirm);
    expect(dialog?.stage).toBe('confirm');
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it('shows the proving and relaying steps', async () => {
    spend.sendTransfer.mockImplementation(async (_s, _p, _r, onStep: (s: string) => void) => {
      onStep('relaying');
      return new Promise(() => undefined);
    });
    await render();
    await press(dialog?.onContinue);
    await start(dialog?.onConfirm);
    expect(dialog).toMatchObject({ stage: 'sending', progress: 'Sending through the relayer. Keep this window open.' });
  });

  it('ignores Cancel while preparing, and answers 4001 when the user declines', async () => {
    derivePrfKeys.mockReturnValue(new Promise(() => undefined));
    const { onError } = await render();
    await start(dialog?.onContinue);
    expect(dialog?.stage).toBe('preparing');
    await press(dialog?.onCancel);
    expect(onError).not.toHaveBeenCalled();

    act(() => root.unmount());
    root = createRoot(container);
    const again = await render();
    await press(dialog?.onCancel);
    expect(again.onError).toHaveBeenCalledWith(expect.any(Error), 4001);
  });

  it('cannot continue without a signed-in account', async () => {
    auth = { credentialId: null, walletAddress: null, isLoading: false };
    await render();
    expect(dialog?.stage).toBe('loading');
    expect(dialog?.canContinue).toBe(false);
    await press(dialog?.onContinue);
    expect(derivePrfKeys).not.toHaveBeenCalled();
  });

  it('shows a generic message when a failure carries none', async () => {
    spend.readToken.mockRejectedValueOnce('nope');
    await render();
    expect(dialog?.errorMessage).toBe('Could not read the request');
  });
});
