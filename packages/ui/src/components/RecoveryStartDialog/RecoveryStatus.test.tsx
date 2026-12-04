// @vitest-environment jsdom
// The recovering user's status screen: one view over the request, whatever stage it is at, its
// code for the guardians, and each network with its own status, read against the manager's own
// answer there. Names come from the identity cache, stubbed here: what is under test is which name
// a guardian is shown by, not how names are fetched.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  RecoveryBackendError,
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  deriveAccountRecordV1,
  deriveAccountRecordV2,
  recoveryRequestCode,
  type Ceremony,
  type CeremonyChain,
  type RecoveryRequestOnChain,
} from '@jaw.id/core';
import type { Hex } from 'viem';
import type { RecoveryFailureView } from '../RecoveryErrorNotice';
import { recoveryFailure } from '../../utils/recoveryErrorCopy';

/** ENS names by lowercased address, as the identity cache would answer them. */
const names: Record<string, string> = {};
vi.mock('../../hooks/useAddressIdentities', () => ({
  useAddressIdentities: (inputs: Array<{ address: string; chainId: number }>) =>
    Object.fromEntries(
      inputs.map(({ address, chainId }) => [
        `${address.toLowerCase()}:${chainId}`,
        { ensName: names[address.toLowerCase()] ?? null, ensAvatar: null },
      ])
    ),
}));
vi.mock('../../hooks/useReverseIdentity', () => ({
  useReverseIdentity: (address?: string) => ({
    name: (address && names[address.toLowerCase()]) ?? null,
    plainName: null,
    avatar: null,
  }),
}));
vi.mock('../../hooks/useChainIcons', () => ({ useChainIcons: () => ({}) }));

const { RecoveryStatus } = await import('./RecoveryStatus');

const HOUR = 3_600_000;
const ACCOUNT = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const REQUEST_ID = `0x${'7f'.repeat(32)}` as Hex;
const APPROVE_URL = 'https://keys.jaw.id/recover/approve';
const WALLET = `0x${'00'.repeat(12)}${'7a'.repeat(20)}` as Hex;
const PASSKEY = `0x${'51'.repeat(64)}` as Hex;
const OTHER_PASSKEY = `0x${'8f'.repeat(64)}` as Hex;

const guardian = (commitment: Hex, approvedAt: string | null, n: number) => ({
  recoveryId: `0x${String(n).repeat(64)}` as Hex,
  provider: SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  commitment,
  delay: 172_800,
  recognized: true,
  approvedAt,
});

const chain = (chainId: number, status: CeremonyChain['status'], executeAt: string | null = null): CeremonyChain => ({
  chainId,
  status,
  executeAt,
  requestTxHash: null,
  executeTxHash: null,
  reason: null,
});

function ceremony(overrides: Partial<Ceremony> = {}): Ceremony {
  return {
    requestId: REQUEST_ID,
    account: ACCOUNT,
    subject: `0x${'ab'.repeat(64)}`,
    salt: `0x${'01'.repeat(32)}`,
    expiry: new Date(Date.now() + 30 * 24 * HOUR).toISOString(),
    createdAt: new Date().toISOString(),
    configChainId: 8453,
    threshold: 2,
    collected: 0,
    guardians: [guardian(WALLET, null, 1), guardian(PASSKEY, null, 2), guardian(OTHER_PASSKEY, null, 3)],
    chains: [chain(8453, 'COLLECTING'), chain(1, 'COLLECTING')],
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
const callbacks = { onDone: vi.fn(), onStartAgain: vi.fn(), onOpenAccount: vi.fn() };

async function show(
  value: Ceremony | null,
  props: {
    failed?: boolean;
    withStartAgain?: boolean;
    chainId?: number;
    onChain?: RecoveryRequestOnChain[];
    problem?: 'not-found' | 'unverified';
    approveUrl?: string | null;
    oldPasskey?: ReactNode;
    onContinue?: () => void;
    error?: string;
    readFailure?: RecoveryFailureView | null;
  } = {}
) {
  await act(async () =>
    root.render(
      <RecoveryStatus
        ceremony={value}
        onChain={props.onChain}
        failed={props.failed}
        problem={props.problem}
        approveUrl={props.approveUrl === null ? undefined : (props.approveUrl ?? APPROVE_URL)}
        mainnetRpcUrl="https://rpc"
        onDone={callbacks.onDone}
        onStartAgain={props.withStartAgain === false ? undefined : callbacks.onStartAgain}
        onOpenAccount={callbacks.onOpenAccount}
        oldPasskey={props.oldPasskey}
        onContinue={props.onContinue}
        chainId={props.chainId}
        error={props.error}
        readFailure={props.readFailure}
      />
    )
  );
  return container.textContent ?? '';
}

const button = (label: string) =>
  [...container.querySelectorAll('button')].find(
    (b) => b.textContent?.trim() === label || b.getAttribute('aria-label') === label
  );

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  for (const key of Object.keys(names)) delete names[key];
  names[ACCOUNT.toLowerCase()] = 'angelo.justan.id';
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('while the guardians are approving', () => {
  it('asks the user to contact them, with each guardian waiting or approved and how many are needed', async () => {
    const text = await show(
      ceremony({
        collected: 1,
        guardians: [
          guardian(WALLET, new Date().toISOString(), 1),
          guardian(PASSKEY, null, 2),
          guardian(OTHER_PASSKEY, null, 3),
        ],
      })
    );

    expect(text).toContain('angelo.justan.id · recovery started');
    expect(text).toContain('Ask your guardians.');
    expect(text).toContain('Any 2 of 3 can approve.');
    expect(text).toContain('Guardians · 1 of 2 approved');
    expect(text.split('Waiting').length - 1).toBe(2);
    expect(text).toContain(
      'Ask each guardian to contact you before they approve, on a number or account you already used with them.'
    );
    expect(text).not.toContain('That call is the check.');
    expect(text).toContain('Open until');
    expect(text).toContain('30 days');
    expect(button('Done for now')).toBeDefined();
  });

  it('copies the guardians’ link: the approve page with the request id appended', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await show(ceremony());

    await act(async () => button('Copy link')?.click());

    expect(writeText).toHaveBeenCalledWith(`${APPROVE_URL}/${REQUEST_ID}`);
    expect(container.textContent).toContain(`keys.jaw.id/recover/approve/${REQUEST_ID}`);
  });

  it('shows the request code the guardians will see, and asks the user to read it to them', async () => {
    const text = await show(ceremony());

    expect(text).toContain(
      `Your request code: ${recoveryRequestCode(REQUEST_ID)}. Your guardians will see the same code. Read it to them when they contact you.`
    );
  });

  it('ends the screen with Done for now', async () => {
    await show(ceremony());
    await act(async () => button('Done for now')?.click());

    expect(callbacks.onDone).toHaveBeenCalledTimes(1);
  });
});

describe('where the guardians are sent', () => {
  it('shows the link’s host on its own line above the link', async () => {
    const text = await show(ceremony(), { approveUrl: 'https://app.example:8443/guardians' });

    expect(text).toContain('This link opens a page on app.example:8443.');
    expect(text.indexOf('This link opens a page on')).toBeLessThan(text.indexOf('https://app.example:8443/guardians/'));
  });

  it('shows the host line wherever the link is shown, the default page included', async () => {
    const text = await show(ceremony());

    expect(text).toContain(`This link opens a page on ${new URL(APPROVE_URL).host}.`);
  });

  it('shows and copies the link in the form the browser normalizes it to, never as the app wrote it', async () => {
    const text = await show(ceremony(), { approveUrl: 'https://App.Example:443/a/../guardians/' });
    const expected = `https://app.example/guardians/${ceremony().requestId}`;

    expect(text).toContain('This link opens a page on app.example.');
    expect(text).toContain(expected);
    expect(text).not.toContain('App.Example');
    expect(text).not.toContain(':443');
    expect(text).not.toContain('/a/../');

    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Copy link"]')?.click());
    expect(writeText).toHaveBeenCalledWith(expected);
  });

  it('shows no link for a page core’s rule refuses, and asks for the link from the app', async () => {
    for (const approveUrl of ['https://user:pass@app.example/guardians', 'http://app.example/guardians']) {
      const text = await show(ceremony(), { approveUrl });

      expect(text).not.toContain('app.example');
      expect(text).toContain('Ask the app for the link to send your guardians.');
    }
  });

  it('shows no link for a page with a query string or a fragment, even an empty one', async () => {
    for (const approveUrl of ['https://keys.jaw.id/recover/approve?', 'https://keys.jaw.id/recover/approve#x']) {
      const text = await show(ceremony(), { approveUrl });

      expect(text).not.toContain('This link opens a page on');
      expect(text).not.toContain(REQUEST_ID);
      expect(text).toContain('Ask the app for the link to send your guardians.');
    }
  });

  it('puts one slash before the request id after a page that ends with one', async () => {
    const text = await show(ceremony(), { approveUrl: 'https://keys.jaw.id/recover/approve/' });

    expect(text).toContain(`https://keys.jaw.id/recover/approve/${REQUEST_ID}`);
    expect(text).not.toContain('approve//');
  });

  // A host this long runs past the screen's width on one line: it wraps, whole, and is never cut
  // short with an ellipsis, so the guardian's destination reads in full.
  it('shows a long host whole, wrapping instead of being cut short', async () => {
    const host = `${Array.from({ length: 6 }, (_, n) => `guardian-approvals-${n}`).join('.')}.example`;
    const text = await show(ceremony(), { approveUrl: `https://${host}/recover` });

    expect(text).toContain(`This link opens a page on ${host}.`);
    const shown = [...container.querySelectorAll('span')].find((span) => span.textContent === host);
    expect(shown).toBeDefined();
    expect(shown?.className).toContain('break-all');
    expect(shown?.className).not.toContain('truncate');
    expect(shown?.className).not.toContain('text-ellipsis');
  });
});

describe('a request whose expiry can’t be read', () => {
  it('says it couldn’t be checked where the screen shows when the request is open until, never a date or that it expired', async () => {
    const text = await show(ceremony({ expiry: 'not a date' }));

    expect(text).toContain('Open untilCouldn’t be checked');
    expect(text).not.toMatch(/Invalid Date|NaN|expired/i);
  });

  it('says it couldn’t check when a paused request expires', async () => {
    const text = await show(ceremony({ expiry: '', collected: 2, chains: [chain(8453, 'DISABLED')] }));

    expect(text).toContain('We couldn’t check when the request expires if it stays paused.');
    expect(text).not.toMatch(/Invalid Date|NaN|expires on/i);
  });
});

describe('a failure on the status screen', () => {
  it('says why the last action failed, on whatever stage the request is at', async () => {
    const message = 'Couldn’t sign in with this passkey. Check your connection and try again.';
    for (const value of [ceremony(), ceremony({ chains: [chain(8453, 'EXECUTED'), chain(1, 'EXECUTED')] })]) {
      expect(await show(value, { error: message, chainId: 8453 })).toContain(message);
    }
  });
});

describe('guardian names', () => {
  it('names a wallet guardian by its address’s name', async () => {
    names[`0x${'7a'.repeat(20)}`] = 'ghadi.justan.id';

    expect(await show(ceremony())).toContain('ghadi.justan.id');
  });

  it('names a passkey guardian by the JAW account its key created, v2 before v1', async () => {
    names[deriveAccountRecordV1(PASSKEY).address.toLowerCase()] = 'old.justan.id';
    names[deriveAccountRecordV2(PASSKEY).address.toLowerCase()] = 'leo.justan.id';
    names[deriveAccountRecordV1(OTHER_PASSKEY).address.toLowerCase()] = 'mariano.justan.id';
    const text = await show(ceremony());

    expect(text).toContain('leo.justan.id');
    expect(text).not.toContain('old.justan.id');
    expect(text).toContain('mariano.justan.id');
  });

  it('shows a passkey guardian whose accounts have no name by its short key', async () => {
    expect(await show(ceremony())).toContain('0x5151...5151');
  });
});

describe('during the waiting period', () => {
  it('shows the approvals, the ones not needed, and each network’s time left and own status', async () => {
    const executeAt = new Date(Date.now() + 47 * HOUR + 12.5 * 60_000).toISOString();
    const text = await show(
      ceremony({
        collected: 2,
        guardians: [
          guardian(WALLET, new Date().toISOString(), 1),
          guardian(PASSKEY, new Date().toISOString(), 2),
          guardian(OTHER_PASSKEY, null, 3),
        ],
        chains: [chain(8453, 'REQUESTED', executeAt), chain(1, 'PENDING'), chain(10, 'FAILED')],
      })
    );

    expect(text).toContain('angelo.justan.id · recovery in progress');
    expect(text).toContain('Waiting period.');
    expect(text).toContain('Approvals · 2 of 2');
    expect(text).toContain('Not needed');
    expect(text).toContain('47h 12m left');
    expect(text).toContain('Starting…');
    expect(text).toContain('OP MainnetDidn’t go through');
    expect(text).toContain('That’s what the wait is for.');
    expect(button('Done')).toBeDefined();
  });

  it('shows a network whose manager holds no request as closed, with no time left, while another still waits', async () => {
    const executeAt = new Date(Date.now() + 47 * HOUR + 12.5 * 60_000).toISOString();
    const text = await show(
      ceremony({ collected: 2, chains: [chain(8453, 'REQUESTED', executeAt), chain(1, 'REQUESTED', executeAt)] }),
      {
        onChain: [
          { chainId: 8453, pending: false, executeAt: null },
          { chainId: 1, pending: true, executeAt },
        ],
      }
    );

    expect(text).toContain('Waiting period.');
    expect(text).toContain('BaseClosed');
    expect(text).toContain('Ethereum47h 12m left');
    expect(text.match(/\d+h \d+m left/g)).toHaveLength(1);
  });
});

describe('while the request is held back after enough approvals', () => {
  it('says it is on hold and keeps the link, so a guardian can approve again', async () => {
    const text = await show(
      ceremony({
        collected: 2,
        chains: [{ ...chain(8453, 'QUEUE_BLOCKED'), reason: 'quota_exceeded: account' }, chain(1, 'QUEUE_BLOCKED')],
      })
    );

    expect(text).toContain('angelo.justan.id · recovery on hold');
    expect(text).toContain('On hold.');
    expect(text).toContain('Ask any one of them to open the link below and approve again later today.');
    expect(text).toContain('Guardians · 2 of 2 approved');
    expect(text).toContain(`keys.jaw.id/recover/approve/${REQUEST_ID}`);
    expect(text).not.toContain('didn’t go through');
    expect(button('Start again')).toBeUndefined();
  });
});

describe('while recovery is paused', () => {
  it('names the network it is paused on, says it picks up again there, and when it expires if it stays paused', async () => {
    const text = await show(ceremony({ collected: 2, chains: [chain(8453, 'DISABLED'), chain(1, 'CANCELLED')] }));

    expect(text).toContain('angelo.justan.id · recovery paused');
    expect(text).toContain('Recovery is paused on Base. It picks up again there once it’s switched back on.');
    expect(text).toMatch(/If it stays paused, the request expires on .+\(\d+ days left\)\./);
    expect(text).toContain('BasePaused');
    expect(text).not.toContain('Recovery cancelled.');
    expect(button('Start again')).toBeUndefined();
  });

  it('names no expiry for a request that already reached the network it is paused on', async () => {
    const executeAt = new Date(Date.now() + 47 * HOUR).toISOString();
    const text = await show(ceremony({ collected: 2, chains: [chain(8453, 'DISABLED', executeAt)] }));

    expect(text).toContain('It picks up again there once it’s switched back on.');
    expect(text).not.toContain('expires');
  });
});

describe('each network’s own status during the wait', () => {
  it('shows a network the request never reached as left out, not as a failure', async () => {
    const executeAt = new Date(Date.now() + 47 * HOUR).toISOString();
    const text = await show(
      ceremony({ collected: 2, chains: [chain(8453, 'REQUESTED', executeAt), chain(10, 'NOT_INCLUDED')] })
    );

    expect(text).toContain('Waiting period.');
    expect(text).toContain('OP MainnetSet up after this request');
    expect(text).not.toContain('Didn’t go through');
  });

  it('shows a network where the owner’s cancel did not land, and does not say it finishes on its own there', async () => {
    const text = await show(
      ceremony({ collected: 2, chains: [chain(8453, 'CANCEL_NOT_DELIVERED'), chain(1, 'CANCELLED')] })
    );

    expect(text).toContain('BaseCancel didn’t go through');
    expect(text).toContain('EthereumCancelled');
    expect(text).toContain(
      'Your guardians approved. It doesn’t finish on its own on Base, where an owner of the account tried to cancel it.'
    );
    expect(text).not.toContain('Recovery finishes on its own');
  });
});

describe('when the guardians could not be read', () => {
  const unread = { threshold: null, collected: null, guardians: null };

  it('says so while collecting, and shows no count or empty list as if it were real', async () => {
    const text = await show(ceremony(unread));

    expect(text).toContain('Ask your guardians.');
    expect(text).toContain('Your guardians couldn’t be loaded');
    expect(text).toContain('Base didn’t answer. This screen tries again on its own.');
    expect(text).not.toMatch(/Guardians ·|of 0|NaN|null|Any /);
  });

  it('says so during the wait, with each network still shown', async () => {
    const executeAt = new Date(Date.now() + 47 * HOUR + 12.5 * 60_000).toISOString();
    const text = await show(ceremony({ ...unread, chains: [chain(8453, 'REQUESTED', executeAt)] }));

    expect(text).toContain('Waiting period.');
    expect(text).toContain('Your guardians couldn’t be loaded');
    expect(text).not.toMatch(/Approvals ·|NaN|null/);
    expect(text).toContain('Base47h 12m left');
  });
});

describe('once the recovery executed', () => {
  it('says the new passkey controls the account, that the old one still works, and where the new one works', async () => {
    const text = await show(ceremony({ collected: 2, chains: [chain(8453, 'EXECUTED'), chain(1, 'FAILED')] }));

    expect(text).toContain('You’re back in.');
    expect(text).toContain(
      'Your new passkey now controls angelo.justan.id. Nothing in the account moved. Your old passkey still works too. If someone else may have it, remove it.'
    );
    expect(text).toContain('Recovered');
    expect(text).toContain('Didn’t go through');
    expect(text).toContain('Works on these networks only');
    expect(text).toContain('Your new passkey works where the recovery went through: Base.');
    expect(text).not.toContain('yet');
  });

  it.each([
    ['paused', 'DISABLED'],
    ['on hold', 'QUEUE_BLOCKED'],
    ['still waiting', 'REQUESTED'],
  ] as const)('gives the way in when another network is %s', async (_, status) => {
    const text = await show(ceremony({ collected: 2, chains: [chain(8453, 'EXECUTED'), chain(1, status)] }), {
      chainId: 8453,
    });

    expect(text).toContain('You’re back in.');
    expect(button('Open my account')).toBeDefined();
  });

  it('opens the account when it executed on the network the passkey signs in on', async () => {
    const text = await show(ceremony({ chains: [chain(8453, 'EXECUTED'), chain(1, 'EXECUTED')] }), { chainId: 8453 });

    expect(text).toContain('You’re back in.');
    expect(button('Open my account')).toBeDefined();
  });

  it('names the networks it works on, and offers no way in, when it never executed on the sign-in network', async () => {
    // The account was never used on Optimism before the recovery: no request went there.
    const text = await show(ceremony({ chains: [chain(8453, 'EXECUTED'), chain(1, 'EXECUTED')] }), { chainId: 10 });

    expect(text).toContain('Recovered on other networks.');
    expect(text).toContain(
      'Your new passkey now controls angelo.justan.id on Base and Ethereum. This app uses OP Mainnet.'
    );
    expect(text).not.toContain('yet');
    expect(text).toContain('Base');
    expect(text).toContain('Ethereum');
    expect(text).toContain('Works on these networks only');
    expect(text).not.toContain('You’re back in.');
    expect(button('Open my account')).toBeUndefined();

    await act(async () => button('Done')?.click());
    expect(callbacks.onDone).toHaveBeenCalledTimes(1);
  });

  it('lists only the networks it executed on', async () => {
    const text = await show(ceremony({ chains: [chain(8453, 'EXECUTED'), chain(10, 'FAILED')] }), { chainId: 10 });

    expect(text).toContain('Recovered on other networks.');
    expect(text).not.toContain('Didn’t go through');
  });

  it('opens the account with the new passkey', async () => {
    await show(ceremony({ chains: [chain(8453, 'EXECUTED')] }));
    await act(async () => button('Open my account')?.click());

    expect(callbacks.onOpenAccount).toHaveBeenCalledTimes(1);
  });

  it('shows the offer to remove the old passkey in place of the sentence once the new passkey signed in, then Continue', async () => {
    const onContinue = vi.fn();
    const text = await show(ceremony({ chains: [chain(8453, 'EXECUTED')] }), {
      oldPasskey: <p>the offer to remove the old passkey</p>,
      onContinue,
    });

    expect(text).toContain('the offer to remove the old passkey');
    expect(text).not.toContain('Your old passkey still works too.');
    expect(button('Open my account')).toBeUndefined();
    await act(async () => button('Continue')?.click());
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});

describe('without a guardian page from the app', () => {
  it('asks the user to get the link from the app, and shows no link to any page', async () => {
    const text = await show(ceremony(), { approveUrl: null });

    expect(text).toContain('Ask the app for the link to send your guardians.');
    expect(text).not.toContain('keys.jaw.id');
    expect(text).not.toContain('Link for your guardians');
    expect(text).not.toContain('send them the link below');
    expect(button('Copy link')).toBeUndefined();
    // The request code still lets them check they're looking at the same request.
    expect(text).toContain(recoveryRequestCode(REQUEST_ID));
  });
});

describe('a guardian using another verification contract', () => {
  it('is flagged, and never shown under a name', async () => {
    const OTHER = '0x9999999999999999999999999999999999999999';
    names[`0x${'7a'.repeat(20)}`] = 'mallory.eth';
    const text = await show(
      ceremony({ guardians: [{ ...guardian(WALLET, null, 1), provider: OTHER, recognized: false }] })
    );

    expect(text).toContain('Unrecognized recovery method');
    expect(text).toContain(OTHER);
    expect(text).not.toContain('mallory.eth');
  });
});

describe('the endings', () => {
  it.each([
    ['cancelled', 'CANCELLED', 'Recovery cancelled.'],
    ['expired', 'EXPIRED', 'Request expired.'],
    ['failed', 'FAILED', 'Recovery didn’t go through.'],
  ] as const)('a %s request ends plainly, with Start again', async (_, status, title) => {
    const text = await show(ceremony({ chains: [chain(8453, status), chain(1, status)] }));

    expect(text).toContain(title);
    expect(text).toContain('Nothing in the account changed.');
    await act(async () => button('Start again')?.click());
    expect(callbacks.onStartAgain).toHaveBeenCalledTimes(1);
  });

  // The backend says SKIPPED of any request no longer pending there, a request someone else
  // completed included, so the screen claims neither a cancel nor a failure.
  it('says a request found with nothing left to do on every network is no longer open, and to check who controls the account', async () => {
    const text = await show(ceremony({ chains: [chain(8453, 'SKIPPED'), chain(10, 'NOT_INCLUDED')] }));

    expect(text).toContain(
      'This request is no longer open.It was cancelled, or it was completed outside this wallet. Check who controls your account.'
    );
    expect(text).not.toContain('Recovery cancelled.');
    expect(text).not.toContain('Something went wrong');
  });

  it('says a request that failed is still open where the manager holds it, never that nothing changed', async () => {
    const executeAt = new Date(Date.now() + 47 * HOUR).toISOString();
    const text = await show(ceremony({ chains: [chain(8453, 'FAILED'), chain(1, 'FAILED')] }), {
      onChain: [
        { chainId: 8453, pending: true, executeAt },
        { chainId: 1, pending: false, executeAt: null },
      ],
    });

    expect(text).toContain('Recovery didn’t finish.');
    expect(text).toContain('The request is still open on Base, where it can complete from');
    expect(text).not.toContain('Nothing in the account changed.');
  });

  // A cancel sent straight to the manager leaves the backend reporting the network as waiting out
  // the delay until that wait would have ended.
  it('says a request whose manager holds none where the backend still reports it waiting is closed there, never that it is still waiting', async () => {
    const executeAt = new Date(Date.now() + 47 * HOUR).toISOString();
    const text = await show(ceremony({ collected: 2, chains: [chain(8453, 'REQUESTED', executeAt)] }), {
      onChain: [{ chainId: 8453, pending: false, executeAt: null }],
    });

    expect(text).toContain('This request is no longer open.');
    expect(text).toContain(
      'Closed on Base. It was cancelled, or it was completed outside this wallet. Check who controls your account.'
    );
    expect(text).not.toContain('Waiting period.');
    expect(text).not.toMatch(/\d+h \d+m left/);
    await act(async () => button('Start again')?.click());
    expect(callbacks.onStartAgain).toHaveBeenCalledTimes(1);
  });

  it('offers Done instead when the host cannot start again', async () => {
    await show(ceremony({ chains: [chain(8453, 'CANCELLED')] }), { withStartAgain: false });

    expect(button('Start again')).toBeUndefined();
    expect(button('Done')).toBeDefined();
  });
});

describe('before the request is read', () => {
  it('waits on a spinner, and says so when the read fails', async () => {
    expect(await show(null)).not.toContain('couldn’t be loaded');
    expect(await show(null, { failed: true })).toContain('This request couldn’t be loaded');
  });

  it('says a request with no network couldn’t be loaded, never that guardians are still approving', async () => {
    const text = await show(ceremony({ chains: [] }));

    expect(text).toContain('This request couldn’t be loaded');
    expect(text).not.toContain('Ask your guardians.');
  });

  it.each([
    ['not-found', 'This request doesn’t exist or is no longer available'],
    ['unverified', 'This request couldn’t be verified'],
  ] as const)('says when the request is %s, and shows nothing of it', async (problem, title) => {
    const text = await show(null, { problem });

    expect(text).toContain(title);
    expect(button('Done')).toBeDefined();
  });
});

describe('the status when a read of the request fails', () => {
  it('keeps where the request stood on screen and says it couldn’t refresh', async () => {
    const text = await show(ceremony(), { failed: true });

    expect(text).toContain('Couldn’t refresh. This is where it stood at the last check.');
    expect(text).toContain('Ask your guardians.');
  });

  it('says why in plain words once the reads stopped for good, and never the code', async () => {
    const refused = recoveryFailure(
      new RecoveryBackendError({
        code: 'api_key_invalid',
        status: 401,
        detail: null,
        route: 'GET_CEREMONY',
        retry: { kind: 'after-fix' },
        stored: false,
      }),
      { viewer: 'recovering', step: 'status' }
    );
    const text = await show(null, { failed: true, readFailure: { copy: refused.copy } });

    expect(text).toContain('This app isn’t allowed to use recovery right now. Contact the app.');
    expect(text).not.toContain('tries again on its own');
    expect(text).not.toContain('api_key_invalid');
  });
});
