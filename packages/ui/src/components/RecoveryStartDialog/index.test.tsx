// @vitest-environment jsdom
// The start screens: a name or an address finds the account, the backend's live read says whether
// it can be recovered, a lookup that failed says so and offers a retry, and "Create new passkey"
// hands on exactly the account the review screen showed. Back leads where the person came from, a
// failed start keeps Create off until its own notice starts again, and once the request exists its
// status replaces the start screens. The name lookup, the configs read and the request read are the
// network, stubbed here.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  RecoveryBackendError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  computeRequestId,
  type Ceremony,
  type ReachableRecoveryChainConfig,
  type UnreachableRecoveryChainConfig,
} from '@jaw.id/core';
import { getAddress, type Address, type Hex } from 'viem';

const getRecoveryConfig = vi.fn();
const getCeremony = vi.fn();
vi.mock('@jaw.id/core', async (importActual) => ({
  ...(await importActual<typeof import('@jaw.id/core')>()),
  getRecoveryConfig: (...args: unknown[]) => getRecoveryConfig(...args),
  getCeremony: (...args: unknown[]) => getCeremony(...args),
}));
const resolveEnsToAddress = vi.fn();
vi.mock('../../utils/ensResolve', () => ({
  resolveEnsToAddress: (...args: unknown[]) => resolveEnsToAddress(...args),
}));
vi.mock('../ShellDialog', () => ({ ShellDialog: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../hooks/useChainIcons', () => ({ useChainIcons: () => ({}) }));
vi.mock('../../hooks/useReverseIdentity', () => ({
  useReverseIdentity: () => ({ name: null, plainName: null, avatar: null }),
}));

const { RecoveryStartDialog } = await import('./index');
const { recoveryFailure } = await import('../../utils/recoveryErrorCopy');

const ACCOUNT: Address = getAddress('0x2fa8a6b6c0e3c1d6c2d3cb4c1f0d0b6b0e61c41d');
const method = (n: number, delay: number) => ({
  recoveryId: `0x${String(n).repeat(64)}` as Hex,
  provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  commitment: `0x${'00'.repeat(12)}${String(n).repeat(40)}` as Hex,
  delay,
  recognized: true,
});
const config = (
  chainId: number,
  overrides: Partial<ReachableRecoveryChainConfig> = {}
): ReachableRecoveryChainConfig => ({
  chainId,
  status: 'OK',
  deployed: true,
  enrolled: true,
  threshold: 2,
  recoveries: [method(1, 172_800), method(2, 172_800), method(3, 259_200)],
  ...overrides,
});
/** Recovery on Base and Ethereum, not on Optimism (never set up there). */
const RECOVERY_ON = { chains: [config(8453), config(1), config(10, { enrolled: false, recoveries: [] })] };
const RECOVERY_OFF = { chains: [config(8453, { recoveries: [], threshold: 0 }), config(1, { deployed: false })] };
const unreachable = (chainId: number): UnreachableRecoveryChainConfig => ({
  chainId,
  status: 'UNREACHABLE',
  deployed: null,
  enrolled: null,
  threshold: null,
  recoveries: null,
});

let container: HTMLDivElement;
let root: Root;
const onStart = vi.fn();
const onSignIn = vi.fn();

type DialogProps = Parameters<typeof RecoveryStartDialog>[0];

async function open(
  props: { account?: Address; withSignIn?: boolean; origin?: string } & Partial<
    Pick<DialogProps, 'isStarting' | 'failure' | 'requestId' | 'onBack' | 'onClose' | 'onRefusalChange'>
  > = {}
) {
  const { withSignIn, ...rest } = props;
  await act(async () =>
    root.render(
      <RecoveryStartDialog
        open
        onOpenChange={() => undefined}
        appName="Example App"
        approveUrl="https://keys.jaw.id/recover/approve"
        apiKey="test-key"
        mainnetRpcUrl="https://rpc"
        onStart={onStart}
        isStarting={false}
        onClose={() => undefined}
        onDone={() => undefined}
        onOpenAccount={() => undefined}
        onSignIn={withSignIn ? onSignIn : undefined}
        {...rest}
      />
    )
  );
}

/** Type into the account field and let the lookup run. */
/** Types `value`, then waits `pause` ms: long enough by default for the lookup to run. */
async function type(value: string, pause = 800) {
  const input = container.querySelector('input') as HTMLInputElement;
  // React tracks the value it last set, so the native setter is what makes it see a change.
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setValue?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(pause);
  });
}

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  onStart.mockReset();
  onSignIn.mockReset();
  getRecoveryConfig.mockReset();
  getRecoveryConfig.mockResolvedValue(RECOVERY_ON);
  getCeremony.mockReset();
  resolveEnsToAddress.mockReset();
  resolveEnsToAddress.mockResolvedValue(ACCOUNT.toLowerCase());
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('the requesting app', () => {
  it('is named with its host at the top of the screen when the host passes its origin', async () => {
    await open({ origin: 'https://app.example' });

    expect(container.textContent).toContain('Example Appapp.example');
  });

  it('is not named when no origin is passed', async () => {
    await open();

    expect(container.textContent).not.toContain('Example App');
  });
});

describe('finding the account to recover', () => {
  it('resolves a name on mainnet, reads its recovery and marks it on', async () => {
    await open();
    await type('Angelo.Justan.id');

    expect(resolveEnsToAddress).toHaveBeenCalledWith('angelo.justan.id', 1, 'https://rpc');
    expect(getRecoveryConfig).toHaveBeenCalledWith(ACCOUNT, 'test-key');
    expect(container.textContent).toContain('angelo.justan.id');
    expect(container.textContent).toContain('Recovery on');
    expect(button('Continue')?.disabled).toBe(false);
  });

  it('takes an address as it is, with no name lookup', async () => {
    await open();
    await type(ACCOUNT.toLowerCase());

    expect(resolveEnsToAddress).not.toHaveBeenCalled();
    expect(getRecoveryConfig).toHaveBeenCalledWith(ACCOUNT, 'test-key');
    expect(button('Continue')?.disabled).toBe(false);
  });

  it('says so and keeps Continue disabled when recovery is not set up for the account', async () => {
    getRecoveryConfig.mockResolvedValue(RECOVERY_OFF);
    await open();
    await type('angelo.justan.id');

    expect(container.textContent).toContain('Recovery isn’t set up for this account');
    expect(container.textContent).not.toContain('Recovery on');
    expect(button('Continue')?.disabled).toBe(true);
  });

  it('does not say recovery is off when a network did not answer, and names it', async () => {
    getRecoveryConfig.mockResolvedValue({ chains: [config(1, { deployed: false }), unreachable(8453)] });
    await open();
    await type('angelo.justan.id');

    expect(container.textContent).toContain('This account couldn’t be checked everywhere');
    expect(container.textContent).toContain('Base didn’t answer, so it isn’t known yet whether recovery is set up.');
    expect(container.textContent).not.toContain('Recovery isn’t set up for this account');
    expect(button('Continue')?.disabled).toBe(true);
  });

  it('marks recovery on from a network that answered while another did not', async () => {
    getRecoveryConfig.mockResolvedValue({ chains: [unreachable(8453), config(1)] });
    await open();
    await type('angelo.justan.id');

    expect(container.textContent).toContain('Recovery on');
    expect(button('Continue')?.disabled).toBe(false);
  });

  it('waits for a pause before looking anything up, and shows nothing while typing', async () => {
    await open();
    await type('angelo.justan.id', 300);

    expect(resolveEnsToAddress).not.toHaveBeenCalled();
    expect(container.querySelector('[role="status"]')).toBeNull();

    await type('angelo.justan.id');
    expect(resolveEnsToAddress).toHaveBeenCalledTimes(1);
  });

  it('does not look up a name that is not complete yet', async () => {
    await open();
    await type('angelotest23.j');

    expect(resolveEnsToAddress).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('No account found for this name.');
  });

  it('looks up at once on Enter, without waiting for the pause', async () => {
    await open();
    await type('angelo.justan.id', 0);
    const input = container.querySelector('input') as HTMLInputElement;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(resolveEnsToAddress).toHaveBeenCalledWith('angelo.justan.id', 1, 'https://rpc');
  });

  it('says when a name points nowhere', async () => {
    resolveEnsToAddress.mockRejectedValue(new Error('No address found for chain 1 on ENS name nobody.eth'));
    await open();
    await type('nobody.eth');

    expect(container.textContent).toContain('No account found for this name.');
    expect(getRecoveryConfig).not.toHaveBeenCalled();
    expect(button('Continue')?.disabled).toBe(true);
  });

  it('says the name service did not answer, never that the account was not found, and looks up again on Try again', async () => {
    resolveEnsToAddress.mockRejectedValueOnce(new Error('Failed to resolve angelo.justan.id: HTTP 503'));
    await open();
    await type('angelo.justan.id');

    expect(container.textContent).toContain('The name couldn’t be looked up');
    expect(container.textContent).toContain('The name service or the network didn’t answer. Try again.');
    expect(container.textContent).not.toContain('No account found');
    expect(button('Continue')?.disabled).toBe(true);

    await act(async () => button('Try again')?.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(resolveEnsToAddress).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Recovery on');
  });

  it('says the account could not be checked when its recovery read fails, and checks again on Try again', async () => {
    getRecoveryConfig.mockRejectedValueOnce(new Error('Network Error'));
    await open();
    await type(ACCOUNT.toLowerCase());

    expect(container.textContent).toContain('This account couldn’t be checked');
    await act(async () => button('Try again')?.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getRecoveryConfig).toHaveBeenCalledTimes(2);
    expect(button('Continue')?.disabled).toBe(false);
  });

  it('asks to check a typed address that has no recovery set up', async () => {
    getRecoveryConfig.mockResolvedValue(RECOVERY_OFF);
    await open();
    await type(ACCOUNT.toLowerCase());

    expect(container.textContent).toContain('No recovery is set up for this address');
    expect(container.textContent).toContain('Check that you typed it correctly.');
    expect(button('Continue')?.disabled).toBe(true);
  });
});

describe('a recovery already started', () => {
  it('signs in with the new passkey from the first screen when the host can', async () => {
    await open({ withSignIn: true });
    await act(async () => button('Sign in with your new passkey')?.click());

    expect(container.textContent).toContain('Already started?');
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  it('says how to see where it stands when the host offers no sign-in here', async () => {
    await open();

    expect(container.textContent).toContain('Already started? Sign in with your new passkey to see where it stands.');
    expect(button('Sign in with your new passkey')).toBeUndefined();
  });
});

describe('creating the new passkey', () => {
  it('shows the guardians, the wait and the networks from the lowest network with recovery on', async () => {
    await open({ account: ACCOUNT });

    const text = container.textContent ?? '';
    expect(text).toContain('New key, same account.');
    expect(text).toContain('3 · any 2 approve');
    expect(text).toContain('2 days after they approve');
    expect(text).toContain('Ethereum');
    expect(text).toContain('Base');
    expect(text).not.toContain('OP Mainnet');
  });

  it('starts with the account the review shows and the name it was found by', async () => {
    await open();
    await type('angelo.justan.id');
    await act(async () => button('Continue')?.click());
    await act(async () => button('Create new passkey')?.click());

    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledWith(ACCOUNT, 'angelo.justan.id');
  });

  it('names the passkey after the short address when the account has no name', async () => {
    await open({ account: ACCOUNT });
    await act(async () => button('Create new passkey')?.click());

    const [account, username] = onStart.mock.calls[0];
    expect(account).toBe(ACCOUNT);
    expect(username).toBe('0x2FA8...C41d');
  });

  it('cannot start when recovery is not set up for the account', async () => {
    getRecoveryConfig.mockResolvedValue(RECOVERY_OFF);
    await open({ account: ACCOUNT });

    expect(container.textContent).toContain('Recovery isn’t set up for this account');
    expect(button('Create new passkey')?.disabled).toBe(true);
    await act(async () => button('Create new passkey')?.click());
    expect(onStart).not.toHaveBeenCalled();
  });
});

describe('an account with no recovery set up', () => {
  const OTHER: Address = getAddress('0x8313000000000000000000000000000000031ff0');

  it('tells the host while it says recovery isn’t set up for a typed address, and stops once another is found', async () => {
    const onRefusalChange = vi.fn();
    getRecoveryConfig.mockImplementation(async (address: Address) =>
      address === ACCOUNT ? RECOVERY_OFF : RECOVERY_ON
    );
    await open({ onRefusalChange });
    await type(ACCOUNT.toLowerCase());

    expect(container.textContent).toContain('No recovery is set up for this address');
    expect(onRefusalChange).toHaveBeenLastCalledWith('not-set-up');

    await type(OTHER.toLowerCase());
    expect(container.textContent).toContain('Recovery on');
    expect(onRefusalChange).toHaveBeenLastCalledWith(null);
  });

  it('tells the host while the review of an account the app named says recovery isn’t set up there', async () => {
    const onRefusalChange = vi.fn();
    getRecoveryConfig.mockResolvedValue(RECOVERY_OFF);
    await open({ account: ACCOUNT, onRefusalChange });

    expect(container.textContent).toContain('Recovery isn’t set up for this account');
    expect(onRefusalChange).toHaveBeenLastCalledWith('not-set-up');
  });

  it('refuses nothing while a network did not answer, or while the account is being looked up', async () => {
    const onRefusalChange = vi.fn();
    getRecoveryConfig.mockResolvedValue({ chains: [config(1, { deployed: false }), unreachable(8453)] });
    await open({ onRefusalChange });
    await type(ACCOUNT.toLowerCase(), 300);
    expect(onRefusalChange).not.toHaveBeenCalledWith('not-set-up');
    await type(ACCOUNT.toLowerCase());

    expect(container.textContent).toContain('This account couldn’t be checked everywhere');
    expect(onRefusalChange).not.toHaveBeenCalledWith('not-set-up');
  });

  it('says nothing of guardians approving for an account that has none', async () => {
    getRecoveryConfig.mockResolvedValue(RECOVERY_OFF);
    await open({ account: ACCOUNT });

    expect(container.textContent).toContain('Recovery isn’t set up for this account');
    expect(container.textContent).not.toContain('guardians approve');
  });

  it('says nothing changes until the guardians approve for an account that has them', async () => {
    await open({ account: ACCOUNT });

    expect(container.textContent).toContain('Nothing changes until your guardians approve and the wait passes.');
  });
});

describe('moving between the start screens', () => {
  it('goes back from the review to the field when the person typed the account', async () => {
    await open();
    await type(ACCOUNT.toLowerCase());
    await act(async () => button('Continue')?.click());
    expect(container.textContent).toContain('New key, same account.');

    await act(async () => button('Back')?.click());

    expect(container.textContent).not.toContain('New key, same account.');
    expect(container.querySelector('input')).not.toBeNull();
  });

  it('goes back to where the person came from when the app named the account', async () => {
    const onBack = vi.fn();
    await open({ account: ACCOUNT, onBack });

    await act(async () => button('Back')?.click());
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('offers no Back on the review of an account the app named when there is nowhere to go back to, and Cancel closes', async () => {
    const onClose = vi.fn();
    await open({ account: ACCOUNT, onClose });

    expect(button('Back')).toBeUndefined();
    await act(async () => button('Cancel')?.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says the account could not be checked on the review when the app named it, and checks again on Try again', async () => {
    getRecoveryConfig.mockRejectedValueOnce(new Error('Network Error'));
    await open({ account: ACCOUNT });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(container.textContent).toContain('This account couldn’t be checked');
    expect(button('Create new passkey')?.disabled).toBe(true);
    await act(async () => button('Try again')?.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getRecoveryConfig).toHaveBeenCalledTimes(2);
    expect(button('Create new passkey')?.disabled).toBe(false);
  });
});

describe('after a start that failed', () => {
  const failure = {
    copy: {
      title: 'Something went wrong',
      body: 'Something went wrong on our side. Nothing was changed. Try again in a moment.',
      action: { kind: 'retry-now' as const },
      check: false,
      failed: true,
    },
  };

  it('keeps Create new passkey off while the failure is on screen, and its Try again starts for the account shown', async () => {
    await open({ account: ACCOUNT, failure });

    expect(container.textContent).toContain('Something went wrong on our side.');
    expect(button('Create new passkey')?.disabled).toBe(true);
    await act(async () => button('Try again')?.click());

    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledWith(ACCOUNT, '0x2FA8...C41d');
  });

  it('sends the failure’s own retry when it has one, and starts nothing itself', async () => {
    const onRetry = vi.fn();
    await open({ account: ACCOUNT, failure: { ...failure, onRetry } });

    await act(async () => button('Try again')?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onStart).not.toHaveBeenCalled();
  });
});

describe('while the passkey is created, and once the request exists', () => {
  const SUBJECT = `0x${'ab'.repeat(64)}` as Hex;
  const SALT = `0x${'01'.repeat(32)}` as Hex;
  const REQUEST_ID = computeRequestId(ACCOUNT, SUBJECT, SALT);
  const ceremony: Ceremony = {
    requestId: REQUEST_ID,
    account: ACCOUNT,
    subject: SUBJECT,
    salt: SALT,
    expiry: '2030-12-04T12:00:00.000Z',
    createdAt: '2030-11-04T12:00:00.000Z',
    configChainId: 8453,
    threshold: 2,
    collected: 0,
    guardians: [],
    chains: [
      { chainId: 8453, status: 'COLLECTING', executeAt: null, requestTxHash: null, executeTxHash: null, reason: null },
    ],
  };

  it('follows the device’s prompt while the passkey is created, with nothing to press', async () => {
    await open({ account: ACCOUNT, isStarting: true });

    expect(container.textContent).toContain('Creating your new passkey');
    expect(container.textContent).toContain('Follow your device’s prompt');
    expect(button('Create new passkey')).toBeUndefined();
  });

  it('shows where the request stands, read by its id, in place of the start screens', async () => {
    getCeremony.mockResolvedValue(ceremony);
    await open({ account: ACCOUNT, requestId: REQUEST_ID });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(getCeremony).toHaveBeenCalledWith(REQUEST_ID, 'test-key');
    expect(container.textContent).toContain('Ask your guardians.');
    expect(container.textContent).not.toContain('New key, same account.');
  });

  it('says why when the request’s reads stopped for good', async () => {
    const refused = new RecoveryBackendError({
      code: 'unknown',
      status: 403,
      detail: null,
      route: 'GET_CEREMONY',
      retry: { kind: 'no' },
      stored: false,
    });
    getCeremony.mockRejectedValue(refused);
    await open({ account: ACCOUNT, requestId: REQUEST_ID });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const { copy } = recoveryFailure(refused, { viewer: 'recovering', step: 'status' });
    expect(container.textContent).toContain(copy.title);
    expect(container.textContent).toContain(copy.body);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(getCeremony).toHaveBeenCalledTimes(1);
  });
});
