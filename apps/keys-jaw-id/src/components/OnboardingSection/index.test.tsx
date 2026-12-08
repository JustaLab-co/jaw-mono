// @vitest-environment jsdom
// The connect screen's ways into a recovery: "Lost your passkey?" swaps the screen to the start
// flow inside the open request, a passkey a recovery added signing in early shows that request's
// status, the recovered passkey signing in is offered to remove the old one, and the owner's
// warning opens the cancel, or says the requests could not be checked. The dialogs are stubbed
// and driven through their props; the recovery backend is faked at the network edge, so core's
// own client runs.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, type ReactNode } from 'react';
import axios, { type AxiosAdapter } from 'axios';
import {
  Account,
  RecoveryBackendError,
  RecoveryNotFinishedError,
  RecoveryPasskeyNotLinkedError,
  deriveAccountRecordV1,
  deriveAccountRecordV2,
  standardErrors,
  type PasskeyAccount,
  type RecoveryCancelResult,
} from '@jaw.id/core';
import { RecoveryErrorNotice, type PendingRecovery, type RecoveryFailureView } from '@jaw.id/ui';
import type { Address, Hex } from 'viem';

type Props = Record<string, unknown>;
const dialogs: Record<'onboarding' | 'start' | 'cancel', Props | null> = {
  onboarding: null,
  start: null,
  cancel: null,
};
/** What the account's open requests read as: a list, none, or a read that failed. */
let pending: PendingRecovery[] | 'failed' | null = null;
/** What that read could not cover, with a list or none. */
let gaps: { pendingIncomplete?: true; recentIncomplete?: true } = {};
const retryPending = vi.fn();
/** Every account the open requests were read for, in order. */
const readFor: Array<Address | undefined> = [];

vi.mock('@jaw.id/ui', async (importActual) => {
  const actual = await importActual<typeof import('@jaw.id/ui')>();
  return {
    ...actual,
    OnboardingDialog: (props: Props) => {
      dialogs.onboarding = props;
      return <div data-testid="onboarding">{props.notice as ReactNode}</div>;
    },
    RecoveryStartDialog: (props: Props) => {
      dialogs.start = props;
      return <div data-testid="start" />;
    },
    RecoveryCancelDialog: (props: Props) => {
      dialogs.cancel = props;
      return <div data-testid="cancel" />;
    },
    useRecoveryRequest: () => ({ ceremony: null, failed: false, problem: null, settled: false }),
    usePendingRecoveries: (account: Address | undefined) => {
      readFor.push(account);
      return {
        ...(!account || pending === null
          ? { status: 'idle' }
          : pending === 'failed'
            ? { status: 'failed' }
            : pending.length === 0
              ? { status: 'none', ...gaps }
              : { status: 'pending', requests: pending, ...gaps }),
        retry: retryPending,
      };
    },
    useReverseIdentity: () => ({ name: null, plainName: null, avatar: null }),
  };
});

const ACCOUNT = '0x2222222222222222222222222222222222222222' as Address;
const STORED: PasskeyAccount = {
  username: 'alice',
  credentialId: 'cred-alice',
  publicKey: `0x${'44'.repeat(64)}`,
  address: ACCOUNT,
  creationDate: '2026-01-01T00:00:00.000Z',
  isImported: false,
};
const passkeyLogin = vi.fn();
const restoreAccount = vi.fn();
/** Signing in with a stored passkey, and creating a new one. */
const login = vi.fn();
const register = vi.fn();
const refetchAuth = vi.fn();
/** The passkeys stored on this device, as the connect screen first reads them. */
let stored: PasskeyAccount[] = [STORED];
/** The passkeys stored on this device, as a refetch after an import reads them. */
let storedAfterImport: PasskeyAccount[] = [STORED];
vi.mock('../../hooks', () => ({
  usePasskeys: () => ({
    accounts: stored,
    accountsLoading: false,
    refetchAccounts: async () => ({ data: storedAfterImport }),
    restoreAccount,
  }),
  useLogin: () => ({ mutateAsync: login }),
  usePasskeyLogin: () => ({ mutateAsync: passkeyLogin, isPending: false }),
  useCreatePasskey: () => ({ mutateAsync: register, isPending: false }),
  useAuth: () => ({ refetch: refetchAuth }),
}));

const { SignInScreen } = await import('./index');

const NEW_KEY = `0x${'66'.repeat(64)}` as Hex;
const REQUEST_ID = `0x${'ab'.repeat(32)}` as Hex;

const NEW_PASSKEY: PasskeyAccount = {
  username: 'alice',
  credentialId: 'cred-new',
  publicKey: NEW_KEY,
  address: ACCOUNT,
  creationDate: '2026-02-01T00:00:00.000Z',
  isImported: true,
};

/** A request someone opened for the account, as the warning reads it. */
const OPEN_REQUEST: PendingRecovery = {
  requestId: REQUEST_ID,
  account: ACCOUNT,
  subject: NEW_KEY,
  expiry: '2030-01-01T00:00:00.000Z',
  createdAt: '2029-12-01T00:00:00.000Z',
  chains: [],
  onChain: [],
  threshold: null,
  collected: null,
};

let root: Root;
let container: HTMLDivElement;
let onClose: ReturnType<typeof vi.fn>;
let onComplete: ReturnType<typeof vi.fn>;

/** Lets the reads a screen started on render land: an account looked up, say. */
async function settle() {
  for (let tick = 0; tick < 10; tick++) await act(async () => undefined);
}

async function render(extra: Record<string, unknown> = {}) {
  await act(async () => {
    root.render(
      <SignInScreen
        onComplete={onComplete}
        onClose={onClose}
        chainId={11155111}
        apiKey="test-key"
        chainConfig={{ id: 84532, rpcUrl: 'https://rpc.example' }}
        origin="https://dapp.example"
        {...extra}
      />
    );
  });
}

/**
 * What the user reads in the failure the start screen shows: the notice rendered as the dialog renders it,
 * with Details closed.
 */
async function failureText(): Promise<string> {
  const view = dialogs.start?.failure as RecoveryFailureView | null | undefined;
  if (!view) return '';
  const host = document.createElement('div');
  const notice = createRoot(host);
  await act(async () => notice.render(<RecoveryErrorNotice failure={view} />));
  // The code sits under a closed Details disclosure, for support: not what the user reads.
  host.querySelector('details')?.remove();
  const text = host.textContent ?? '';
  act(() => notice.unmount());
  return text;
}

// The recovery backend and the passkey service, at the network edge.
const original = axios.defaults.adapter;
let listed: string[];
/** The passkey service's record for a credential, by credential id; a credential not listed fails. */
let serviceRecords: Record<string, unknown>;
/** Every credential the passkey service was asked about, in order. */
let lookedUp: string[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  dialogs.onboarding = dialogs.start = dialogs.cancel = null;
  pending = null;
  gaps = {};
  retryPending.mockReset();
  readFor.length = 0;
  stored = [STORED];
  storedAfterImport = [STORED];
  listed = [];
  serviceRecords = {};
  lookedUp = [];
  passkeyLogin.mockReset();
  restoreAccount.mockReset();
  login.mockReset();
  register.mockReset();
  refetchAuth.mockReset();
  onClose = vi.fn();
  onComplete = vi.fn();
  const backend: AxiosAdapter = async (request) => {
    if (request.method === 'get' && request.url === '/recovery/v2/ceremonies') {
      listed.push(String((request.params as { account?: string }).account));
      const ceremonies = [
        { requestId: `0x${'cd'.repeat(32)}`, account: ACCOUNT, subject: `0x${'77'.repeat(64)}` },
        { requestId: REQUEST_ID, account: ACCOUNT, subject: NEW_KEY },
      ];
      return {
        data: { result: { data: { ceremonies, nextCursor: null }, error: null } },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: request,
      };
    }
    if (request.method === 'get' && request.url === '/wallet/v2/accounts') {
      const { credentialId } = request.params as { credentialId: string };
      lookedUp.push(credentialId);
      if (!(credentialId in serviceRecords)) throw new Error('Network Error');
      return {
        data: { result: { data: serviceRecords[credentialId], error: null } },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: request,
      };
    }
    throw new Error(`unexpected ${request.method} ${request.url}`);
  };
  axios.defaults.adapter = backend;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  container.remove();
  axios.defaults.adapter = original;
  vi.unstubAllGlobals();
});

describe('"Lost your passkey?"', () => {
  it('swaps the connect screen to the start flow, and Done declines the request', async () => {
    await render();

    await act(async () => (dialogs.onboarding?.onLostPasskey as () => void)());

    expect(container.querySelector('[data-testid="start"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="onboarding"]')).toBeNull();
    // Nothing named yet: the first screen asks which account.
    expect(dialogs.start?.account).toBeUndefined();
    expect(dialogs.start?.requestId).toBeFalsy();
    expect(dialogs.start?.approveUrl).toBe(`${window.location.origin}/recover/approve`);

    // Back returns to the sign-in screen with the request still open.
    await act(async () => (dialogs.start?.onBack as () => void)());
    expect(container.querySelector('[data-testid="onboarding"]')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => (dialogs.onboarding?.onLostPasskey as () => void)());
    await act(async () => (dialogs.start?.onDone as () => void)());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('goes back to the sign-in screen on Done when the screen has no request to decline', async () => {
    await act(async () => {
      root.render(
        <SignInScreen
          onComplete={onComplete}
          chainId={11155111}
          apiKey="test-key"
          chainConfig={{ id: 84532, rpcUrl: 'https://rpc.example' }}
          origin="https://dapp.example"
        />
      );
    });
    await act(async () => (dialogs.onboarding?.onLostPasskey as () => void)());
    expect(container.querySelector('[data-testid="start"]')).not.toBeNull();

    await act(async () => (dialogs.start?.onDone as () => void)());

    expect(container.querySelector('[data-testid="onboarding"]')).not.toBeNull();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('switches to the popup instead where the embedded dialog cannot create a passkey (Safari)', async () => {
    const switchToPopup = vi.fn();
    await render({ onCreateNewAccount: switchToPopup });

    expect(dialogs.onboarding?.onLostPasskey).toBe(switchToPopup);
  });
});

describe('a start that fails on the connect screen', () => {
  it('says why on the screen, and Back returns to the sign-in screen without it', async () => {
    // What core refuses a start with when recovery is not set up for the account: -32602.
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(
      standardErrors.rpc.invalidParams({ message: 'Recovery is not set up for this account' })
    );
    await render();
    await act(async () => (dialogs.onboarding?.onLostPasskey as () => void)());

    await act(async () =>
      (dialogs.start?.onStart as (account: Address, username: string) => Promise<void>)(ACCOUNT, 'alice')
    );

    const text = await failureText();
    expect(text).toContain('This account can’t be recovered from here');
    expect(text).toContain('Recovery isn’t set up for it on a network that answered. Nothing was started.');
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => (dialogs.start?.onBack as () => void)());
    expect(container.querySelector('[data-testid="onboarding"]')).not.toBeNull();
    vi.restoreAllMocks();
  });

  it('keeps a start the recovery service refused on screen in plain words, and Done declines the request', async () => {
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(
      new RecoveryBackendError({
        code: 'quota_exceeded',
        status: 429,
        detail: 'ceremonies',
        route: 'CREATE_CEREMONY',
        retry: { kind: 'later' },
        stored: false,
      })
    );
    await render();
    await act(async () => (dialogs.onboarding?.onLostPasskey as () => void)());

    await act(async () =>
      (dialogs.start?.onStart as (account: Address, username: string) => Promise<void>)(ACCOUNT, 'alice')
    );

    const text = await failureText();
    expect(text).toContain(
      'This app or connection has reached today’s limit for new recovery requests. Nothing was started. Try again tomorrow.'
    );
    expect(text).not.toContain('quota_exceeded');
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => (dialogs.start?.onDone as () => void)());
    expect(onClose).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});

describe('a start on the connect screen', () => {
  it('follows the request it opened, and Start again goes back to finding the account', async () => {
    vi.spyOn(Account, 'startRecovery').mockResolvedValue({
      requestId: REQUEST_ID,
      account: ACCOUNT,
      subject: NEW_KEY,
      salt: `0x${'22'.repeat(32)}`,
      expiry: '2030-01-01T00:00:00.000Z',
      credentialId: 'cred-new',
      publicKey: NEW_KEY,
    });
    await render();
    await act(async () => (dialogs.onboarding?.onLostPasskey as () => void)());

    await act(async () =>
      (dialogs.start?.onStart as (account: Address, username: string) => Promise<void>)(ACCOUNT, 'alice')
    );
    expect(dialogs.start?.requestId).toBe(REQUEST_ID);
    // The request is still open: nothing was answered.
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => (dialogs.start?.onStartAgain as () => void)());
    expect(dialogs.start?.requestId).toBeFalsy();
    // Found on the dialog's own first screen, so that screen asks again.
    expect(dialogs.start?.account).toBeUndefined();
    vi.restoreAllMocks();
  });

  it('follows a request that opened although its passkey could not be linked, and says so', async () => {
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(
      new RecoveryPasskeyNotLinkedError(
        { requestId: REQUEST_ID, account: ACCOUNT, credentialId: 'cred-new', publicKey: NEW_KEY },
        new Error('link refused')
      )
    );
    await render();
    await act(async () => (dialogs.onboarding?.onLostPasskey as () => void)());

    await act(async () =>
      (dialogs.start?.onStart as (account: Address, username: string) => Promise<void>)(ACCOUNT, 'alice')
    );

    expect(dialogs.start?.requestId).toBe(REQUEST_ID);
    expect(await failureText()).toContain(
      'Your guardians can approve it, but your new passkey couldn’t be linked to the account yet.'
    );
    vi.restoreAllMocks();
  });
});

describe('a passkey a recovery added, signing in before it finished', () => {
  it("shows that request's status, on the sign-in network", async () => {
    passkeyLogin.mockRejectedValue(new RecoveryNotFinishedError(ACCOUNT, 84532, NEW_KEY));
    await render();

    await act(async () => (dialogs.onboarding?.onImportAccount as () => Promise<void>)());

    expect(listed).toEqual([ACCOUNT]);
    expect(container.querySelector('[data-testid="start"]')).not.toBeNull();
    // The request whose subject is the key that signed in, not the account's other one.
    expect(dialogs.start?.requestId).toBe(REQUEST_ID);
    expect(dialogs.start?.account).toBe(ACCOUNT);
    expect(dialogs.start?.chainId).toBe(84532);
  });

  it('finds that request past the first page of the account’s requests', async () => {
    const pages: string[] = [];
    axios.defaults.adapter = async (request) => {
      const { before } = request.params as { before?: string };
      pages.push(before ?? 'first');
      const page =
        before === 'page-2'
          ? { ceremonies: [{ requestId: REQUEST_ID, account: ACCOUNT, subject: NEW_KEY }], nextCursor: null }
          : {
              ceremonies: [{ requestId: `0x${'cd'.repeat(32)}`, account: ACCOUNT, subject: `0x${'77'.repeat(64)}` }],
              nextCursor: 'page-2',
            };
      return {
        data: { result: { data: page, error: null } },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: request,
      };
    };
    passkeyLogin.mockRejectedValue(new RecoveryNotFinishedError(ACCOUNT, 84532, NEW_KEY));
    await render();

    await act(async () => (dialogs.onboarding?.onImportAccount as () => Promise<void>)());

    expect(pages).toEqual(['first', 'page-2']);
    expect(dialogs.start?.requestId).toBe(REQUEST_ID);
  });

  // A refusal core does not send again: a read the backend fails with its own internal error is
  // retried with real waits, which this test does not sit out.
  it('says why on the sign-in screen when that request cannot be loaded', async () => {
    axios.defaults.adapter = async (request) => {
      throw Object.assign(
        new axios.AxiosError('Forbidden', 'ERR_BAD_REQUEST', request, null, {
          data: { result: { data: null, error: 'AccessRefusedException: this key may not read it' } },
          status: 403,
          statusText: '',
          headers: {},
          config: request,
        })
      );
    };
    passkeyLogin.mockRejectedValue(new RecoveryNotFinishedError(ACCOUNT, 84532, NEW_KEY));
    await render();

    await act(async () => (dialogs.onboarding?.onImportAccount as () => Promise<void>)());

    expect(container.querySelector('[data-testid="onboarding"]')).not.toBeNull();
    expect(dialogs.onboarding?.signInError).toBe(
      'Recovery hasn’t finished on Base Sepolia. Your new passkey can’t sign for the account there yet. It can once your guardians approve and the wait passes. Its request couldn’t be loaded just now, so try again in a moment.'
    );
  });

  // A server error on that read is tried again after a wait, as every recovery read is; the waits
  // pass on a fake clock, and the sign-in screen says why once the last try fails.
  it('says why on the sign-in screen when a server error keeps that request from loading, after reading it again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let reads = 0;
    axios.defaults.adapter = async (request) => {
      reads += 1;
      throw Object.assign(
        new axios.AxiosError('Internal', 'ERR_BAD_RESPONSE', request, null, {
          data: { result: { data: null, error: 'internal_error' } },
          status: 500,
          statusText: '',
          headers: {},
          config: request,
        })
      );
    };
    passkeyLogin.mockRejectedValue(new RecoveryNotFinishedError(ACCOUNT, 84532, NEW_KEY));
    await render();

    let signingIn: Promise<void> = Promise.resolve();
    await act(async () => {
      signingIn = (dialogs.onboarding?.onImportAccount as () => Promise<void>)();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await signingIn;
    });

    expect(reads).toBeGreaterThan(1);
    expect(container.querySelector('[data-testid="onboarding"]')).not.toBeNull();
    expect(dialogs.onboarding?.signInError).toBe(
      'Recovery hasn’t finished on Base Sepolia. Your new passkey can’t sign for the account there yet. It can once your guardians approve and the wait passes. Its request couldn’t be loaded just now, so try again in a moment.'
    );
  });

  it('leaves any other sign-in failure on the sign-in screen', async () => {
    passkeyLogin.mockRejectedValue(new Error('No stored passkey found or authentication failed'));
    await render();

    await act(async () => (dialogs.onboarding?.onImportAccount as () => Promise<void>)());

    expect(listed).toEqual([]);
    expect(container.querySelector('[data-testid="onboarding"]')).not.toBeNull();
  });
});

describe('the recovered passkey signing in from the completion screen', () => {
  async function openRecovered() {
    passkeyLogin.mockRejectedValueOnce(new RecoveryNotFinishedError(ACCOUNT, 84532, NEW_KEY));
    await render();
    // The passkey a recovery added signs in early: its request's status shows.
    await act(async () => (dialogs.onboarding?.onImportAccount as () => Promise<void>)());
    expect(dialogs.start?.requestId).toBe(REQUEST_ID);
  }

  it('offers to remove the old passkey, then goes on with Continue as the recovered account', async () => {
    await openRecovered();
    const listOwners = vi.fn().mockResolvedValue([]);
    restoreAccount.mockResolvedValue({ address: ACCOUNT, listOwners, removeOwner: vi.fn() });
    passkeyLogin.mockResolvedValue({ address: ACCOUNT, credentialId: NEW_PASSKEY.credentialId });
    storedAfterImport = [STORED, NEW_PASSKEY];

    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    // Restored with no prompt, as the passkey that just signed in.
    expect(restoreAccount).toHaveBeenCalledWith(
      expect.objectContaining({ id: 84532 }),
      NEW_PASSKEY.credentialId,
      NEW_PASSKEY.publicKey,
      'test-key'
    );
    expect(dialogs.start?.oldPasskey).toBeTruthy();
    expect(onComplete).not.toHaveBeenCalled();

    await act(async () => (dialogs.start?.onContinue as () => void)());
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith({
      address: ACCOUNT,
      credentialId: NEW_PASSKEY.credentialId,
      username: NEW_PASSKEY.username,
      publicKey: NEW_PASSKEY.publicKey,
    });
  });

  it('offers to remove the old passkey after a recovery started from "Lost your passkey?", then goes on with Continue', async () => {
    vi.spyOn(Account, 'startRecovery').mockResolvedValue({
      requestId: REQUEST_ID,
      account: ACCOUNT,
      subject: NEW_KEY,
      salt: `0x${'22'.repeat(32)}`,
      expiry: '2030-01-01T00:00:00.000Z',
      credentialId: NEW_PASSKEY.credentialId,
      publicKey: NEW_KEY,
    });
    await render();
    // Nothing named: the account is found on the start flow's own first screen.
    await act(async () => (dialogs.onboarding?.onLostPasskey as () => void)());
    await act(async () =>
      (dialogs.start?.onStart as (account: Address, username: string) => Promise<void>)(ACCOUNT, 'alice')
    );
    expect(dialogs.start?.requestId).toBe(REQUEST_ID);
    restoreAccount.mockResolvedValue({
      address: ACCOUNT,
      listOwners: vi.fn().mockResolvedValue([]),
      removeOwner: vi.fn(),
    });
    passkeyLogin.mockResolvedValue({ address: ACCOUNT, credentialId: NEW_PASSKEY.credentialId });
    storedAfterImport = [STORED, NEW_PASSKEY];

    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    expect(restoreAccount).toHaveBeenCalledWith(
      expect.objectContaining({ id: 84532 }),
      NEW_PASSKEY.credentialId,
      NEW_PASSKEY.publicKey,
      'test-key'
    );
    expect(dialogs.start?.oldPasskey).toBeTruthy();
    expect(onComplete).not.toHaveBeenCalled();

    await act(async () => (dialogs.start?.onContinue as () => void)());
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0]).toMatchObject({ address: ACCOUNT, credentialId: NEW_PASSKEY.credentialId });
    vi.restoreAllMocks();
  });

  it('offers it for the account of a request that opened although its passkey could not be linked', async () => {
    vi.spyOn(Account, 'startRecovery').mockRejectedValue(
      new RecoveryPasskeyNotLinkedError(
        { requestId: REQUEST_ID, account: ACCOUNT, credentialId: NEW_PASSKEY.credentialId, publicKey: NEW_KEY },
        new Error('link refused')
      )
    );
    await render();
    await act(async () => (dialogs.onboarding?.onLostPasskey as () => void)());
    await act(async () =>
      (dialogs.start?.onStart as (account: Address, username: string) => Promise<void>)(ACCOUNT, 'alice')
    );
    expect(dialogs.start?.requestId).toBe(REQUEST_ID);
    restoreAccount.mockResolvedValue({
      address: ACCOUNT,
      listOwners: vi.fn().mockResolvedValue([]),
      removeOwner: vi.fn(),
    });
    passkeyLogin.mockResolvedValue({ address: ACCOUNT, credentialId: NEW_PASSKEY.credentialId });
    storedAfterImport = [STORED, NEW_PASSKEY];

    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    expect(dialogs.start?.oldPasskey).toBeTruthy();
    expect(onComplete).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('goes on at once when the passkey that signed in is for another account', async () => {
    await openRecovered();
    const OTHER = '0x3333333333333333333333333333333333333333';
    passkeyLogin.mockResolvedValue({ address: OTHER, credentialId: NEW_PASSKEY.credentialId });
    storedAfterImport = [STORED, NEW_PASSKEY];

    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    expect(restoreAccount).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete.mock.calls[0][0].address).toBe(OTHER);
  });

  it('says why the sign-in failed instead of leaving the screen as if nothing happened', async () => {
    await openRecovered();
    passkeyLogin.mockRejectedValue(new Error('fetch failed'));

    await act(async () => (dialogs.start?.onOpenAccount as () => Promise<void>)());

    // In plain words, never the error's own message.
    const text = await failureText();
    expect(text).toContain('Something went wrong on our side. Nothing was changed. Try again in a moment.');
    expect(text).not.toContain('fetch failed');
    expect(onComplete).not.toHaveBeenCalled();
  });
});

describe("the owner's warning", () => {
  it('shows on the connect screen while someone recovers the account, and opens the cancel', async () => {
    pending = [OPEN_REQUEST];
    const cancelRecovery = vi.fn().mockResolvedValue({ door: 'relay', chains: [], networks: [] });
    restoreAccount.mockResolvedValue({ cancelRecovery });
    await render();

    const review = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Review and cancel');
    expect(review).toBeDefined();
    await act(async () => review?.click());

    expect(container.querySelector('[data-testid="cancel"]')).not.toBeNull();
    // The review reads ownership with the key the cancel is signed with: the stored passkey's.
    expect(dialogs.cancel?.ownerKey).toBe(STORED.publicKey);
    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());

    // The stored passkey, restored with no prompt, cancels exactly the request warned about.
    expect(restoreAccount).toHaveBeenCalledWith(
      expect.objectContaining({ id: 84532 }),
      STORED.credentialId,
      STORED.publicKey,
      'test-key'
    );
    expect(cancelRecovery).toHaveBeenCalledWith(REQUEST_ID);
    // The request is still open: nothing was answered.
    expect(onClose).not.toHaveBeenCalled();
  });

  it('keeps warning about a request whose cancel did not go through everywhere, and reads the requests again', async () => {
    pending = [OPEN_REQUEST];
    await render();
    const review = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Review and cancel');
    await act(async () => review()?.click());
    const result: RecoveryCancelResult = { door: 'relay', chains: [], networks: [] };

    await act(async () =>
      (dialogs.cancel?.onDone as (r: RecoveryCancelResult, o: { cancelledEverywhere: boolean }) => void)(result, {
        cancelledEverywhere: false,
      })
    );

    expect(review()).toBeDefined();
    expect(retryPending).toHaveBeenCalledTimes(1);

    await act(async () => review()?.click());
    await act(async () =>
      (dialogs.cancel?.onDone as (r: RecoveryCancelResult, o: { cancelledEverywhere: boolean }) => void)(result, {
        cancelledEverywhere: true,
      })
    );
    expect(review()).toBeUndefined();
  });

  it('goes back to the warning, still shown, when the cancel is closed before anything is signed', async () => {
    pending = [OPEN_REQUEST];
    await render();
    const review = () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Review and cancel');
    await act(async () => review()?.click());

    await act(async () => (dialogs.cancel?.onCancel as () => void)());

    expect(container.querySelector('[data-testid="cancel"]')).toBeNull();
    expect(review()).toBeDefined();
  });

  it('says the requests could not be checked, with a retry, instead of saying none are open', async () => {
    pending = 'failed';
    await render();

    expect(container.textContent).toContain('We couldn’t check for recovery requests on this account. Try again.');
    const retry = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Try again');
    await act(async () => retry?.click());
    expect(retryPending).toHaveBeenCalledTimes(1);
  });

  it('is not shown when nobody is recovering the account', async () => {
    pending = [];
    await render();

    expect([...container.querySelectorAll('button')].some((b) => b.textContent === 'Review and cancel')).toBe(false);
    expect(container.textContent).not.toContain('We couldn’t check');
  });

  it('says it couldn’t check every recent request, with a retry, when it lists none, never that none is open', async () => {
    pending = [];
    gaps = { recentIncomplete: true };
    await render();

    expect(container.textContent).toContain(
      'We couldn’t check every recent recovery request for this account. Try again.'
    );
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === 'Review and cancel')).toBe(false);
    const retry = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Try again');
    await act(async () => retry?.click());
    expect(retryPending).toHaveBeenCalledTimes(1);
  });

  it('says it couldn’t check every recent request under the request it warns about', async () => {
    pending = [OPEN_REQUEST];
    gaps = { recentIncomplete: true };
    await render();

    const text = container.textContent ?? '';
    expect(text).toContain('Someone is recovering this account');
    expect(
      text.indexOf('We couldn’t check every recent recovery request for this account. Try again.')
    ).toBeGreaterThan(text.indexOf('Someone is recovering this account'));
  });

  it('warns about the requests it read, says there may be more, and cancels the one it shows', async () => {
    pending = [OPEN_REQUEST];
    gaps = { pendingIncomplete: true };
    const cancelRecovery = vi.fn().mockResolvedValue({ door: 'relay', chains: [], networks: [] });
    restoreAccount.mockResolvedValue({ cancelRecovery });
    await render();

    expect(container.textContent).toContain('Someone is recovering this account');
    expect(container.textContent).toContain('There may be more requests than we could read. Try again.');
    const review = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Review and cancel');
    await act(async () => review?.click());
    await act(async () => (dialogs.cancel?.onConfirm as () => Promise<void>)());
    expect(cancelRecovery).toHaveBeenCalledWith(REQUEST_ID);
  });

  // An entry stored without its address or record (one an account hint wrote, say): the account it
  // signs for is the passkey service's record for its credential. Accounts made now use the second
  // recipe, so the first recipe's address derived from the key would be the wrong account.
  it('warns about the account the passkey service says an entry without address signs for, the second recipe’s', async () => {
    stored = [{ ...STORED, address: undefined }];
    serviceRecords = { [STORED.credentialId]: deriveAccountRecordV2(STORED.publicKey) };
    pending = [OPEN_REQUEST];
    await render();
    await settle();

    expect(lookedUp).toEqual([STORED.credentialId]);
    expect(readFor.at(-1)).toBe(deriveAccountRecordV2(STORED.publicKey).address);
    expect(readFor).not.toContain(deriveAccountRecordV1(STORED.publicKey).address);
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === 'Review and cancel')).toBe(true);
    expect(passkeyLogin).not.toHaveBeenCalled();
    expect(restoreAccount).not.toHaveBeenCalled();
  });

  it('says it is checking while the account of an entry without address is looked up', async () => {
    stored = [{ ...STORED, address: undefined }];
    axios.defaults.adapter = () => new Promise(() => undefined);
    pending = [OPEN_REQUEST];
    await render();

    expect(container.textContent).toContain('Checking this account for recovery requests…');
    expect(readFor.filter(Boolean)).toEqual([]);
  });

  it('says the requests could not be checked when that account cannot be looked up, and looks again on Try again', async () => {
    stored = [{ ...STORED, address: undefined }];
    pending = [OPEN_REQUEST];
    await render();
    await settle();

    expect(container.textContent).toContain('We couldn’t check for recovery requests on this account. Try again.');
    expect(readFor.filter(Boolean)).toEqual([]);

    serviceRecords = { [STORED.credentialId]: deriveAccountRecordV2(STORED.publicKey) };
    const tryAgain = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Try again');
    await act(async () => tryAgain?.click());
    await settle();

    expect(lookedUp).toEqual([STORED.credentialId, STORED.credentialId]);
    expect(readFor.at(-1)).toBe(deriveAccountRecordV2(STORED.publicKey).address);
  });

  it('reads the requests of the address stored with the account', async () => {
    pending = [OPEN_REQUEST];
    await render();

    expect(readFor.at(-1)).toBe(ACCOUNT);
  });
});

describe('signing in and creating an account on the connect screen', () => {
  it('signs in with the stored passkey picked, on the request’s network, and goes on as that account', async () => {
    login.mockResolvedValue({ address: ACCOUNT, username: 'alice.justan.id' });
    await render();

    await act(async () =>
      (dialogs.onboarding?.onAccountSelect as (account: unknown) => Promise<void>)({
        username: 'alice',
        credentialId: 'cred-alice',
        isImported: false,
      })
    );

    expect(login).toHaveBeenCalledWith({
      chainId: { id: 84532, rpcUrl: 'https://rpc.example' },
      credentialId: 'cred-alice',
      isImported: false,
      apiKey: 'test-key',
    });
    expect(onComplete).toHaveBeenCalledWith({
      address: ACCOUNT,
      credentialId: 'cred-alice',
      username: 'alice.justan.id',
      publicKey: STORED.publicKey,
    });
  });

  it('signs in through the paymaster the request names, keeping the stored name when the sign-in gives none', async () => {
    login.mockResolvedValue({ address: ACCOUNT });
    await render({ chainConfig: { id: 84532, rpcUrl: 'https://rpc.example', paymasterUrl: 'https://pm.example' } });

    await act(async () =>
      (dialogs.onboarding?.onAccountSelect as (account: unknown) => Promise<void>)({
        username: 'alice',
        credentialId: 'cred-alice',
        isImported: true,
      })
    );

    expect(login.mock.calls[0][0].chainId).toEqual({
      id: 84532,
      rpcUrl: 'https://rpc.example',
      paymaster: { url: 'https://pm.example' },
    });
    // No name from the sign-in: the stored one.
    expect(onComplete.mock.calls[0][0].username).toBe('alice');
  });

  it('stays on the sign-in screen when signing in fails, going on as nobody', async () => {
    login.mockRejectedValue(new Error('The operation either timed out or was not allowed.'));
    await render();

    await act(async () =>
      (dialogs.onboarding?.onAccountSelect as (account: unknown) => Promise<void>)({
        username: 'alice',
        credentialId: 'cred-alice',
        isImported: false,
      })
    );

    expect(onComplete).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="onboarding"]')).not.toBeNull();
    expect(dialogs.onboarding?.loggingInAccount).toBeNull();
  });

  it('creates the passkey under the trimmed name with the app’s ENS name, and goes on as the new account', async () => {
    register.mockResolvedValue({ address: ACCOUNT, credentialId: 'cred-new', publicKey: NEW_KEY });
    await render({ ensConfig: 'justan.id' });

    const created = await (dialogs.onboarding?.onCreateAccount as (username: string) => Promise<unknown>)('  bob  ');
    await act(async () => (dialogs.onboarding?.onAccountCreationComplete as (data: unknown) => Promise<void>)(created));

    expect(register).toHaveBeenCalledWith({ username: 'bob.justan.id', apiKey: 'test-key', defaultChainId: 11155111 });
    expect(created).toEqual({
      address: ACCOUNT,
      credentialId: 'cred-new',
      username: 'bob.justan.id',
      publicKey: NEW_KEY,
    });
    expect(refetchAuth).toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith(created);
  });

  it('refuses a blank name before any passkey prompt', async () => {
    await render();

    await expect(
      (dialogs.onboarding?.onCreateAccount as (username: string) => Promise<unknown>)('   ')
    ).rejects.toThrow('Username is required');
    expect(register).not.toHaveBeenCalled();
  });

  it('fails the creation when the new passkey comes back with no account address', async () => {
    register.mockResolvedValue({ address: undefined, credentialId: 'cred-new', publicKey: NEW_KEY });
    await render();

    await expect(
      (dialogs.onboarding?.onCreateAccount as (username: string) => Promise<unknown>)('bob')
    ).rejects.toThrow('Failed to get address from passkey registration');
    expect(onComplete).not.toHaveBeenCalled();
  });
});
