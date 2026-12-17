// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { Account, type UIRequest } from '@jaw.id/core';

// The ENS subname service is the network around the dialog: each test says what it answers.
const subnames = vi.hoisted(() => ({ isSubnameAvailable: vi.fn(), addSubname: vi.fn() }));
vi.mock('../utils/justaNameInstance', () => ({ getJustaNameInstance: () => ({ subnames }) }));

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

function open(
  onAccountCreated?: () => void,
  { config = { apiKey: 'test-key', defaultChainId: 1 } as object, request = CONNECT } = {}
) {
  const handler = new ReactUIHandler({ onAccountCreated });
  handler.init(config as never);
  const settled = vi.fn();
  act(() => {
    void handler.request(request).then(settled, settled);
  });
  return settled;
}

/** Account.create answers as a real create does: the account is stored under the username it was given. */
function createSucceeds(browser: ReturnType<typeof browserHoldsNothing>) {
  return vi.spyOn(Account, 'create').mockImplementation(async (_config, { username }) => {
    browser.afterCreateHolds(username as string);
    return { address: NEW_ACCOUNT, getMetadata: () => ({ username }) } as never;
  });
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

async function typeUsername(username: string) {
  const input = document.body.querySelector('input[placeholder="username"]') as HTMLInputElement;
  await act(async () => {
    // React tracks the value it last set, so the native setter is what makes it see a change.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, username);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function createAccount(username: string) {
  await typeUsername(username);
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

  it("creates the account on the requested chain with that chain's paymaster", async () => {
    const browser = browserHoldsNothing();
    const create = createSucceeds(browser);
    const settled = open(vi.fn(), {
      config: {
        apiKey: 'test-key',
        defaultChainId: 1,
        paymasters: { 8453: { url: 'https://paymaster.example/base' } },
      },
      request: { id: 'req-3', type: 'wallet_connect', data: { chainId: 8453 } } as unknown as UIRequest,
    });

    await createAccount('newbie');

    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    expect(create.mock.calls[0][0]).toMatchObject({
      chainId: 8453,
      apiKey: 'test-key',
      paymasterUrl: 'https://paymaster.example/base',
    });
    expect(create.mock.calls[0][1]).toEqual({ username: 'newbie' });
  });

  it('approves a silent connect with the new account', async () => {
    const browser = browserHoldsNothing();
    createSucceeds(browser);
    const onAccountCreated = vi.fn();
    const settled = open(onAccountCreated, {
      request: { id: 'req-4', type: 'wallet_connect', data: { chainId: 1, silent: true } } as unknown as UIRequest,
    });

    await createAccount('newbie');

    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    expect(onAccountCreated).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0][0]).toMatchObject({ approved: true, data: { accounts: [{ address: NEW_ACCOUNT }] } });
  });

  it('creates nothing and calls nothing without an API key', async () => {
    browserHoldsNothing();
    const create = vi.spyOn(Account, 'create');
    const onAccountCreated = vi.fn();
    open(onAccountCreated, { config: { defaultChainId: 1 } });

    await createAccount('newbie');

    await vi.waitFor(() => expect(document.body.textContent).toContain('API key is required'));
    expect(create).not.toHaveBeenCalled();
    expect(onAccountCreated).not.toHaveBeenCalled();
  });

  it('counts the account once it exists, even when it then cannot be read back from storage', async () => {
    browserHoldsNothing();
    vi.spyOn(Account, 'create').mockResolvedValue({ address: NEW_ACCOUNT, getMetadata: () => ({}) } as never);
    const onAccountCreated = vi.fn();
    const settled = open(onAccountCreated);

    await createAccount('newbie');

    await vi.waitFor(() => expect(document.body.textContent).toContain('Failed to retrieve created account data'));
    expect(onAccountCreated).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
  });

  describe('with an ENS domain', () => {
    const ENS_CONFIG = { apiKey: 'test-key', defaultChainId: 1, ens: 'jaw.eth' };
    const createButton = () => button('Create Account') as HTMLButtonElement;

    beforeEach(() => {
      subnames.isSubnameAvailable.mockReset();
      subnames.addSubname.mockReset();
    });

    it('creates the account under the subname, registers it, and calls back once', async () => {
      const browser = browserHoldsNothing();
      const create = createSucceeds(browser);
      subnames.isSubnameAvailable.mockResolvedValue({ isAvailable: true });
      subnames.addSubname.mockResolvedValue({});
      const onAccountCreated = vi.fn();
      const settled = open(onAccountCreated, { config: ENS_CONFIG });

      await typeUsername('newbie');
      await vi.waitFor(() => expect(createButton().disabled).toBe(false), { timeout: 2000 });
      expect(subnames.isSubnameAvailable).toHaveBeenCalledWith({ subname: 'newbie.jaw.eth', chainId: 1 });
      await act(async () => {
        createButton().click();
      });

      await vi.waitFor(() => expect(settled).toHaveBeenCalled());
      expect(create.mock.calls[0][1]).toEqual({ username: 'newbie.jaw.eth' });
      expect(subnames.addSubname).toHaveBeenCalledTimes(1);
      expect(subnames.addSubname.mock.calls[0][0]).toMatchObject({
        username: 'newbie',
        ensDomain: 'jaw.eth',
        chainId: 1,
      });
      expect(subnames.addSubname.mock.calls[0][1]).toMatchObject({ xApiKey: 'test-key', xAddress: NEW_ACCOUNT });
      expect(onAccountCreated).toHaveBeenCalledTimes(1);
      expect(settled.mock.calls[0][0]).toMatchObject({
        approved: true,
        data: { accounts: [{ address: NEW_ACCOUNT }] },
      });
    });

    it('offers no Create for a name that is taken', async () => {
      browserHoldsNothing();
      const create = vi.spyOn(Account, 'create');
      subnames.isSubnameAvailable.mockResolvedValue({ isAvailable: false });
      const onAccountCreated = vi.fn();
      open(onAccountCreated, { config: ENS_CONFIG });

      await typeUsername('taken');

      await vi.waitFor(() => expect(document.body.textContent).toContain('Unavailable'), { timeout: 2000 });
      expect(createButton().disabled).toBe(true);
      expect(create).not.toHaveBeenCalled();
      expect(onAccountCreated).not.toHaveBeenCalled();
    });

    it('counts the account but does not connect when the subname cannot be registered', async () => {
      const browser = browserHoldsNothing();
      createSucceeds(browser);
      subnames.isSubnameAvailable.mockResolvedValue({ isAvailable: true });
      subnames.addSubname.mockRejectedValue(new Error('subname service down'));
      const onAccountCreated = vi.fn();
      const settled = open(onAccountCreated, { config: ENS_CONFIG });

      await typeUsername('newbie');
      await vi.waitFor(() => expect(createButton().disabled).toBe(false), { timeout: 2000 });
      await act(async () => {
        createButton().click();
      });

      await vi.waitFor(() => expect(document.body.textContent).toContain('Failed to register subname'));
      expect(onAccountCreated).toHaveBeenCalledTimes(1);
      expect(settled).not.toHaveBeenCalled();
    });
  });
});
