// @vitest-environment jsdom
// The recovering user in App-Specific mode. `wallet_startRecovery` creates a new passkey on this
// site and opens the request; the dApp gets the request the moment it exists and the status stays
// on screen. From the connect screen, "Lost your passkey?" runs the same flow with the connect
// still open, offered only when the app set a page where guardians approve, and a passkey a
// recovery added that signs in before it finished sees its request.
//
// The dialogs are stubbed rather than driven through their buttons, as in the setup test: what is
// under test is what the wrappers start, look up and settle.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import {
  JAW,
  Mode,
  RecoveryBackendError,
  RecoveryNotFinishedError,
  RecoveryPasskeyNotLinkedError,
  describeRecoveryError,
  type CeremonyListEntry,
  type StartedRecovery,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';
import type { RecoveryFailureView } from '../components/RecoveryErrorNotice';

const startRecovery = vi.fn();
const importAccount = vi.fn();
const listAllCeremonies = vi.fn();

vi.mock('@jaw.id/core', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/core')>();
  return {
    ...actual,
    Account: {
      startRecovery: (...args: unknown[]) => startRecovery(...args),
      import: (...args: unknown[]) => importAccount(...args),
      getStoredAccounts: () => [],
      getCurrentAccount: () => null,
      getAuthenticatedAddress: () => null,
      backfillStoredAccountAddresses: async () => [],
    },
    listAllCeremonies: (...args: unknown[]) => listAllCeremonies(...args),
  };
});
vi.mock('../hooks/useChainIconURI', () => ({ useChainIconURI: () => null }));

type StartDialogProps = {
  account?: Address;
  approveUrl?: string;
  requestId?: Hex | null;
  error?: string;
  failure?: RecoveryFailureView | null;
  onStart?: (account: Address, username: string) => Promise<void>;
  onClose?: () => void;
  onDone?: () => void;
  onBack?: () => void;
  onOpenAccount?: () => Promise<void>;
  onSignIn?: () => Promise<void>;
  oldPasskey?: ReactElement<{ account?: unknown; networkName?: string }>;
  onContinue?: () => void;
  onStartAgain?: () => void;
  onRefusalChange?: (refusal: 'not-set-up' | null) => void;
};
/** Props the wrapper hands the start dialog on the last render; null while it is not shown. */
let startDialog: StartDialogProps | null = null;
vi.mock('../components/RecoveryStartDialog', () => ({
  RecoveryStartDialog: (props: StartDialogProps) => {
    startDialog = props;
    return null;
  },
}));

type OnboardingProps = { onImportAccount?: () => Promise<void>; onLostPasskey?: () => void };
let onboarding: OnboardingProps | null = null;
vi.mock('../components/OnboardingDialog', () => ({
  OnboardingDialog: (props: OnboardingProps) => {
    onboarding = props;
    return null;
  },
}));

const { ReactUIHandler } = await import('./ReactUIHandler');

const ACCOUNT: Address = '0x1111111111111111111111111111111111111111';
const NEW_KEY = `0x${'ab'.repeat(64)}` as Hex;
const REQUEST_ID = `0x${'7f'.repeat(32)}` as Hex;
const GUARDIAN_PAGE = 'https://app.example/guardians';
const STARTED: StartedRecovery = {
  requestId: REQUEST_ID,
  account: ACCOUNT,
  subject: NEW_KEY,
  salt: `0x${'01'.repeat(32)}`,
  expiry: '2026-12-04T12:00:00.000Z',
  credentialId: 'new-credential',
  publicKey: NEW_KEY,
};

function handler(config: Record<string, unknown> = { recoveryApproveUrl: GUARDIAN_PAGE }) {
  const instance = new ReactUIHandler();
  (instance as unknown as { config: Record<string, unknown> }).config = {
    apiKey: 'test-key',
    defaultChainId: 84_532,
    paymasters: {},
    ...config,
  };
  return instance;
}

/** Send a request to the handler and return the dApp's pending answer. */
async function send(type: string, data: Record<string, unknown>, to: ReactUIHandler = handler()) {
  let answer!: Promise<unknown>;
  await act(async () => {
    answer = to.request({ id: `req-${type}`, type, data } as Parameters<ReactUIHandler['request']>[0]);
  });
  let settled = false;
  void answer.then(() => (settled = true));
  // Wrapped: an async function returning the pending answer would wait for it to settle.
  return { answer, isSettled: () => settled };
}

const openStart = () =>
  send('wallet_startRecovery', { account: ACCOUNT, chainId: 84_532, approveUrl: 'https://app.example/approve' });
const openConnect = () => send('wallet_connect', { chainId: 84_532 });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  startRecovery.mockReset();
  startRecovery.mockResolvedValue(STARTED);
  importAccount.mockReset();
  listAllCeremonies.mockReset();
  startDialog = null;
  onboarding = null;
});
afterEach(() => {
  document.body.innerHTML = '';
});

describe('ReactUIHandler starts a recovery for wallet_startRecovery', () => {
  it('opens on the account the app named, with the app’s guardian page', async () => {
    await openStart();

    expect(startDialog?.account).toBe(ACCOUNT);
    expect(startDialog?.approveUrl).toBe('https://app.example/approve');
  });

  it('creates the passkey on this site, for the account and name the screen hands on', async () => {
    await openStart();
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));

    expect(startRecovery).toHaveBeenCalledTimes(1);
    expect(startRecovery.mock.calls[0]).toEqual([
      expect.objectContaining({ chainId: 84_532, apiKey: 'test-key', rpId: 'localhost', rpName: 'JAW' }),
      { account: ACCOUNT, username: 'alice.justan.id' },
    ]);
  });

  it('answers with the created request as soon as it exists, and keeps its status on screen', async () => {
    const { answer } = await openStart();
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));

    // The request as created, without the new passkey's details.
    const created = {
      requestId: STARTED.requestId,
      account: STARTED.account,
      subject: STARTED.subject,
      salt: STARTED.salt,
      expiry: STARTED.expiry,
    };
    await expect(answer).resolves.toEqual({ id: 'req-wallet_startRecovery', approved: true, data: created });
    expect(startDialog?.requestId).toBe(REQUEST_ID);
    expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();
  });

  it('starts once however fast the button is pressed', async () => {
    await openStart();
    await act(async () => {
      void startDialog?.onStart?.(ACCOUNT, 'alice.justan.id');
      void startDialog?.onStart?.(ACCOUNT, 'alice.justan.id');
    });

    expect(startRecovery).toHaveBeenCalledTimes(1);
  });

  it('closes on Done without answering again', async () => {
    const { answer } = await openStart();
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));
    await act(async () => startDialog?.onDone?.());

    await expect(answer).resolves.toMatchObject({ approved: true, data: { requestId: REQUEST_ID } });
    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  it('goes back to the review when the passkey prompt is cancelled, and rejects with 4001 on close', async () => {
    startRecovery.mockRejectedValue(Object.assign(new Error('cancelled'), { name: 'NotAllowedError' }));
    const { answer, isSettled } = await openStart();
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));

    // A dismissed prompt is no failure: nothing is said, and the review is there to start again.
    expect(isSettled()).toBe(false);
    expect(startDialog?.failure).toBeFalsy();
    await act(async () => startDialog?.onClose?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
  });

  it('rejects with 4001 when closed before anything started', async () => {
    const { answer } = await openStart();
    await act(async () => startDialog?.onClose?.());

    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
    expect(startRecovery).not.toHaveBeenCalled();
  });
});

describe('ReactUIHandler when the start screen says recovery isn’t set up for the account', () => {
  it('answers core’s -32602 for it when the screen is closed while it says so, with nothing started', async () => {
    const { answer, isSettled } = await openStart();
    await act(async () => startDialog?.onRefusalChange?.('not-set-up'));

    expect(isSettled()).toBe(false);
    await act(async () => startDialog?.onClose?.());
    await expect(answer).resolves.toMatchObject({
      approved: false,
      error: { code: -32602, message: 'Recovery is not set up for this account' },
    });
    expect(startRecovery).not.toHaveBeenCalled();
  });

  it('answers 4001 when the screen is closed once it no longer says so', async () => {
    const { answer } = await openStart();
    await act(async () => startDialog?.onRefusalChange?.('not-set-up'));
    await act(async () => startDialog?.onRefusalChange?.(null));
    await act(async () => startDialog?.onClose?.());

    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
  });

  it('answers with the request when the user goes on to recover an account that has recovery', async () => {
    const { answer } = await openStart();
    await act(async () => startDialog?.onRefusalChange?.('not-set-up'));
    await act(async () => startDialog?.onRefusalChange?.(null));
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));

    await expect(answer).resolves.toMatchObject({ approved: true, data: { requestId: REQUEST_ID, account: ACCOUNT } });
  });
});

describe('ReactUIHandler after a start the recovery service refused', () => {
  it('keeps the refusal on the review in plain words, offers no start today, and answers the app once with it on close', async () => {
    const refused = new RecoveryBackendError({
      code: 'quota_exceeded',
      status: 429,
      detail: 'ceremonies',
      route: 'CREATE_CEREMONY',
      retry: { kind: 'later' },
      stored: false,
    });
    startRecovery.mockRejectedValue(refused);
    const { answer, isSettled } = await openStart();
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));

    expect(isSettled()).toBe(false);
    expect(startDialog?.requestId ?? null).toBeNull();
    expect(startDialog?.failure?.copy).toMatchObject({
      title: 'Today’s limit was reached',
      body: 'This app or connection has reached today’s limit for new recovery requests. Nothing was started. Try again tomorrow.',
      action: { kind: 'try-later' },
    });
    await act(async () => startDialog?.onClose?.());
    const response = (await answer) as { approved: boolean; error: unknown };
    expect(response.approved).toBe(false);
    expect(response.error).toBe(refused);
  });

  it('follows the request that opened although its new passkey was not linked, and answers with that on close', async () => {
    const notLinked = new RecoveryPasskeyNotLinkedError(
      { requestId: REQUEST_ID, account: ACCOUNT, credentialId: 'new-credential', publicKey: NEW_KEY },
      new RecoveryBackendError({
        code: 'network',
        status: null,
        detail: null,
        route: 'ADD_ACCOUNT_PASSKEY',
        retry: { kind: 'soon', afterMs: 1_000 },
        stored: null,
      })
    );
    startRecovery.mockRejectedValue(notLinked);
    const { answer, isSettled } = await openStart();
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));

    expect(startDialog?.requestId).toBe(REQUEST_ID);
    expect(startDialog?.failure?.copy.title).toBe('Your request is open');
    expect(isSettled()).toBe(false);
    await act(async () => startDialog?.onDone?.());
    const response = (await answer) as { error: unknown };
    expect(describeRecoveryError(response.error)).toMatchObject({ kind: 'passkey-not-linked', requestId: REQUEST_ID });
  });
});

describe('ReactUIHandler runs the recovery from the connect screen', () => {
  it('opens the start flow from "Lost your passkey?", with the app’s guardian page', async () => {
    await openConnect();
    await act(async () => onboarding?.onLostPasskey?.());

    expect(startDialog).not.toBeNull();
    expect(startDialog?.account).toBeUndefined();
    expect(startDialog?.approveUrl).toBe(GUARDIAN_PAGE);
  });

  it('offers no "Lost your passkey?" when the app set no guardian page, and tells the developer once what to set', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const bare = handler({});
    await send('wallet_connect', { chainId: 84_532 }, bare);
    await send('wallet_connect', { chainId: 84_532 }, bare);

    expect(onboarding).not.toBeNull();
    expect(onboarding?.onLostPasskey).toBeUndefined();
    const told = warn.mock.calls.filter(([message]) => String(message).includes('recoveryApproveUrl'));
    expect(told).toHaveLength(1);
    warn.mockRestore();
  });

  it('signs in with the new passkey from "Already started?"', async () => {
    importAccount.mockRejectedValue(new Error('cancelled'));
    await openConnect();
    await act(async () => onboarding?.onLostPasskey?.());
    await act(async () => startDialog?.onSignIn?.());

    expect(importAccount).toHaveBeenCalledTimes(1);
  });

  it('shows the status of the request it starts and keeps the connect open; Done ends it as cancelled', async () => {
    const { answer, isSettled } = await openConnect();
    await act(async () => onboarding?.onLostPasskey?.());
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));

    expect(startDialog?.requestId).toBe(REQUEST_ID);
    expect(isSettled()).toBe(false);

    await act(async () => startDialog?.onDone?.());
    await expect(answer).resolves.toMatchObject({ approved: false, error: { code: 4001 } });
  });

  it('keeps the connect open with the error on screen when the start fails', async () => {
    startRecovery.mockRejectedValue(new Error('backend down'));
    const { isSettled } = await openConnect();
    await act(async () => onboarding?.onLostPasskey?.());
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));

    // In plain words, never the error's own message.
    expect(startDialog?.failure?.copy.body).toMatch(/^Something went wrong on our side\./);
    expect(startDialog?.failure?.copy.body).not.toMatch(/backend down/);
    expect(isSettled()).toBe(false);
  });

  it('starts again from an ending for the same account, with the last request and failure gone', async () => {
    startRecovery.mockRejectedValueOnce(new Error('backend down')).mockResolvedValue(STARTED);
    const { isSettled } = await openConnect();
    await act(async () => onboarding?.onLostPasskey?.());
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));
    expect(startDialog?.failure).toBeTruthy();
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));
    expect(startDialog?.requestId).toBe(REQUEST_ID);

    await act(async () => startDialog?.onStartAgain?.());

    expect(startDialog?.requestId).toBeUndefined();
    expect(startDialog?.failure).toBeFalsy();
    expect(startDialog?.account).toBe(ACCOUNT);
    expect(isSettled()).toBe(false);
  });

  it('goes back to the sign-in screen on Back', async () => {
    await openConnect();
    await act(async () => onboarding?.onLostPasskey?.());
    const back = startDialog?.onBack;
    onboarding = null;
    await act(async () => back?.());

    expect(onboarding).not.toBeNull();
  });
});

describe('ReactUIHandler signs in with a recovered passkey', () => {
  const entry = (requestId: Hex, subject: Hex): CeremonyListEntry => ({
    requestId,
    account: ACCOUNT,
    subject,
    expiry: '2026-12-04T12:00:00.000Z',
    createdAt: '2026-11-04T12:00:00.000Z',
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
  });

  it('shows the status of the request whose subject is the passkey, when the recovery has not finished', async () => {
    importAccount.mockRejectedValue(new RecoveryNotFinishedError(ACCOUNT, 84_532, NEW_KEY));
    listAllCeremonies.mockResolvedValue([
      entry(`0x${'11'.repeat(32)}`, `0x${'cd'.repeat(64)}`),
      entry(REQUEST_ID, NEW_KEY.toUpperCase().replace('0X', '0x') as Hex),
    ]);
    const { isSettled } = await openConnect();
    await act(async () => onboarding?.onImportAccount?.());

    expect(listAllCeremonies).toHaveBeenCalledWith(ACCOUNT, undefined, 'test-key');
    expect(startDialog?.requestId).toBe(REQUEST_ID);
    expect(startDialog?.account).toBe(ACCOUNT);
    expect(isSettled()).toBe(false);
  });

  it('stays on the sign-in screen for any other sign-in failure', async () => {
    importAccount.mockRejectedValue(new Error('cancelled'));
    await openConnect();
    await act(async () => onboarding?.onImportAccount?.());

    expect(listAllCeremonies).not.toHaveBeenCalled();
    expect(startDialog).toBeNull();
  });

  it('offers to remove the old passkey once "Open my account" signs in, and answers the connect on Continue', async () => {
    const recovered = { address: ACCOUNT, getMetadata: () => ({ username: 'alice.justan.id' }) };
    importAccount
      .mockRejectedValueOnce(new RecoveryNotFinishedError(ACCOUNT, 84_532, NEW_KEY))
      .mockResolvedValue(recovered);
    listAllCeremonies.mockResolvedValue([entry(REQUEST_ID, NEW_KEY)]);
    const { answer, isSettled } = await openConnect();
    await act(async () => onboarding?.onImportAccount?.());
    await act(async () => startDialog?.onOpenAccount?.());

    // Signed in with the new passkey: the completion screen offers the removal, for that account.
    expect(isSettled()).toBe(false);
    expect(startDialog?.oldPasskey?.props.account).toBe(recovered);
    expect(startDialog?.oldPasskey?.props.networkName).toBe('Base Sepolia');

    await act(async () => startDialog?.onContinue?.());
    await expect(answer).resolves.toMatchObject({ approved: true, data: { accounts: [{ address: ACCOUNT }] } });
  });

  it('shows the completion with the sentence alone until the new passkey signs in here', async () => {
    importAccount.mockRejectedValueOnce(new RecoveryNotFinishedError(ACCOUNT, 84_532, NEW_KEY));
    listAllCeremonies.mockResolvedValue([entry(REQUEST_ID, NEW_KEY)]);
    await openConnect();
    await act(async () => onboarding?.onImportAccount?.());

    expect(startDialog?.oldPasskey).toBeUndefined();
    expect(startDialog?.onContinue).toBeUndefined();
  });

  it('links no page of keys’ when the app set no guardian page', async () => {
    importAccount.mockRejectedValueOnce(new RecoveryNotFinishedError(ACCOUNT, 84_532, NEW_KEY));
    listAllCeremonies.mockResolvedValue([entry(REQUEST_ID, NEW_KEY)]);
    await send('wallet_connect', { chainId: 84_532 }, handler({}));
    await act(async () => onboarding?.onImportAccount?.());

    expect(startDialog?.requestId).toBe(REQUEST_ID);
    expect(startDialog?.approveUrl).toBeUndefined();
  });
});

describe('wallet_startRecovery through an App-Specific provider with no session', () => {
  // The provider serves the start with a signer of its own and cleans it up as soon as the app has
  // its answer. The status is what the user sends their guardians, so it must outlive that answer.
  const CREATED = {
    requestId: STARTED.requestId,
    account: STARTED.account,
    subject: STARTED.subject,
    salt: STARTED.salt,
    expiry: STARTED.expiry,
  };
  const containers = () => document.querySelectorAll('[data-jaw-modal-container]');

  function appWithNoSession() {
    return JAW.create({
      apiKey: 'test-key',
      defaultChainId: 84_532,
      preference: { mode: Mode.AppSpecific, uiHandler: new ReactUIHandler(), recoveryApproveUrl: GUARDIAN_PAGE },
    }).provider;
  }

  /** Sends wallet_startRecovery from the app and waits for its screen. */
  async function startFromApp(provider: ReturnType<typeof appWithNoSession>) {
    startDialog = null;
    let answer!: Promise<unknown>;
    await act(async () => {
      answer = provider.request({ method: 'wallet_startRecovery', params: [{ account: ACCOUNT }] });
    });
    await vi.waitFor(() => expect(startDialog?.onStart).toBeDefined());
    // Wrapped: an async function returning the pending answer would wait for it to settle.
    return { answer };
  }

  // Building the provider reads the keys app's list of trusted hosts. It names none here, and any
  // other request is refused.
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/trusted-hosts') return Response.json({ hosts: [] });
      throw new Error(`${url} is not part of this test`);
    });
  });
  afterEach(() => {
    vi.mocked(globalThis.fetch).mockRestore();
    localStorage.clear();
  });

  it('answers the app with the request and keeps the status on screen until Done', async () => {
    const provider = appWithNoSession();
    const { answer } = await startFromApp(provider);
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));

    await expect(answer).resolves.toEqual(CREATED);
    expect(startDialog?.requestId).toBe(REQUEST_ID);
    expect(containers()).toHaveLength(1);

    await act(async () => startDialog?.onDone?.());
    expect(containers()).toHaveLength(0);
    await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
  });

  it('keeps the old passkey step on screen after the answer, and closes on Continue', async () => {
    const recovered = { address: ACCOUNT, getMetadata: () => ({ username: 'alice.justan.id' }) };
    importAccount.mockResolvedValue(recovered);
    const provider = appWithNoSession();
    const { answer } = await startFromApp(provider);
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));
    await expect(answer).resolves.toEqual(CREATED);

    await act(async () => startDialog?.onOpenAccount?.());
    expect(startDialog?.oldPasskey?.props.account).toBe(recovered);
    expect(containers()).toHaveLength(1);

    await act(async () => startDialog?.onContinue?.());
    expect(containers()).toHaveLength(0);
  });

  it('puts a later request’s screen in place of the status, and keeps that one up after its own answer', async () => {
    const provider = appWithNoSession();
    const { answer: first } = await startFromApp(provider);
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));
    await expect(first).resolves.toEqual(CREATED);

    const { answer: second } = await startFromApp(provider);
    expect(startDialog?.requestId).toBeNull();
    expect(containers()).toHaveLength(1);

    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));
    await expect(second).resolves.toEqual(CREATED);
    expect(startDialog?.requestId).toBe(REQUEST_ID);
    expect(containers()).toHaveLength(1);
  });

  it('rejects with 4001 when closed before anything started, with the screen gone and no session kept', async () => {
    const provider = appWithNoSession();
    const { answer } = await startFromApp(provider);
    // Expected before the close, which rejects the answer at once.
    const rejected = expect(answer).rejects.toMatchObject({ code: 4001 });
    await act(async () => startDialog?.onClose?.());

    await rejected;
    expect(containers()).toHaveLength(0);
    await expect(provider.request({ method: 'eth_accounts' })).resolves.toEqual([]);
  });
});

describe('ReactUIHandler after a recovery went through, for wallet_startRecovery', () => {
  it('offers to remove the old passkey once "Open my account" signs in to the recovered account, and Continue closes', async () => {
    const recovered = { address: ACCOUNT, getMetadata: () => ({ username: 'alice.justan.id' }) };
    importAccount.mockResolvedValue(recovered);
    const { answer } = await openStart();
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));
    await act(async () => startDialog?.onOpenAccount?.());

    expect(startDialog?.oldPasskey?.props.account).toBe(recovered);
    expect(document.querySelector('[data-jaw-modal-container]')).not.toBeNull();

    await act(async () => startDialog?.onContinue?.());
    await expect(answer).resolves.toMatchObject({ approved: true, data: { requestId: REQUEST_ID } });
    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });

  it('closes without an offer when the new passkey opens another account', async () => {
    importAccount.mockResolvedValue({ address: `0x${'22'.repeat(20)}`, getMetadata: () => null });
    await openStart();
    await act(async () => startDialog?.onStart?.(ACCOUNT, 'alice.justan.id'));
    await act(async () => startDialog?.onOpenAccount?.());

    expect(document.querySelector('[data-jaw-modal-container]')).toBeNull();
  });
});
