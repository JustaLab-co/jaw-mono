// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { Account, type UIRequest } from '@jaw.id/core';

import { ReactUIHandler } from './ReactUIHandler';

const NEW_ACCOUNT = '0x00000000000000000000000000000000000000c3';
const CONNECT = { id: 'req-1', type: 'wallet_connect', data: { chainId: 1 } } as unknown as UIRequest;

const stored = (username: string) => ({
  username,
  address: NEW_ACCOUNT,
  credentialId: `cred-${username}`,
  creationDate: Date.now(),
  publicKey: '0x00',
});

function open(onAccountCreated?: () => void) {
  const handler = new ReactUIHandler({ onAccountCreated });
  handler.init({ apiKey: 'test-key', defaultChainId: 1 } as never);
  const settled = vi.fn();
  act(() => {
    void handler.request(CONNECT).then(settled, settled);
  });
  return settled;
}

/** Nothing stored yet, so the dialog opens on the sign-in view with its create form. */
function browserHoldsNothing() {
  let accounts: ReturnType<typeof stored>[] = [];
  vi.spyOn(Account, 'getStoredAccounts').mockImplementation(() => accounts as never);
  vi.spyOn(Account, 'getAuthenticatedAddress').mockReturnValue(undefined as never);
  return {
    afterCreateHolds: (username: string) => {
      accounts = [stored(username)];
    },
  };
}

const button = (label: string) =>
  Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes(label)) as HTMLElement;

async function createAccount(username: string) {
  const input = document.body.querySelector('input[placeholder="username"]') as HTMLInputElement;
  await act(async () => {
    // React tracks the value it last set, so the native setter is what makes it see a change.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, username);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    button('Create Account').click();
  });
}

async function importAccount() {
  vi.spyOn(Account, 'import').mockResolvedValue({
    address: NEW_ACCOUNT,
    getMetadata: () => ({ username: 'imported' }),
  } as never);
  const trigger = button('Show more accounts') ?? button('Sign in') ?? button('Use existing');
  await act(async () => {
    trigger.click();
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: false,
    media,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});

afterEach(async () => {
  await act(async () => undefined);
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ReactUIHandler onAccountCreated', () => {
  it('is called once when a new account is created, and the connect still resolves', async () => {
    const browser = browserHoldsNothing();
    vi.spyOn(Account, 'create').mockImplementation(async (_config, { username }) => {
      browser.afterCreateHolds(username as string);
      return { address: NEW_ACCOUNT, getMetadata: () => ({ username }) } as never;
    });
    const onAccountCreated = vi.fn();
    const settled = open(onAccountCreated);

    await createAccount('newbie');

    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    expect(onAccountCreated).toHaveBeenCalledTimes(1);
    expect(onAccountCreated).toHaveBeenCalledWith();
    expect(settled.mock.calls[0][0]).toMatchObject({ approved: true, data: { accounts: [{ address: NEW_ACCOUNT }] } });
  });

  it('is not called when creation fails', async () => {
    browserHoldsNothing();
    vi.spyOn(Account, 'create').mockRejectedValue(new Error('passkey refused'));
    const onAccountCreated = vi.fn();
    open(onAccountCreated);

    await createAccount('newbie');

    await vi.waitFor(() => expect(document.body.textContent).toContain('Account creation failed'));
    expect(onAccountCreated).not.toHaveBeenCalled();
  });

  it('is not called when an existing passkey is imported', async () => {
    browserHoldsNothing();
    const create = vi.spyOn(Account, 'create');
    const onAccountCreated = vi.fn();
    const settled = open(onAccountCreated);

    await importAccount();

    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    expect(create).not.toHaveBeenCalled();
    expect(onAccountCreated).not.toHaveBeenCalled();
  });

  it('a callback that throws does not stop the account from connecting', async () => {
    const browser = browserHoldsNothing();
    vi.spyOn(Account, 'create').mockImplementation(async (_config, { username }) => {
      browser.afterCreateHolds(username as string);
      return { address: NEW_ACCOUNT, getMetadata: () => ({ username }) } as never;
    });
    const settled = open(() => {
      throw new Error('analytics broke');
    });

    await createAccount('newbie');

    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    expect(settled.mock.calls[0][0]).toMatchObject({ approved: true, data: { accounts: [{ address: NEW_ACCOUNT }] } });
  });
});
