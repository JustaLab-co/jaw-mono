// The words every recovery failure is shown in, for each viewer and step: every kind core can
// describe has a title and a body, none names a code or a status, and the action offered follows
// core's retry rule. The kinds are written out from core's `RecoveryErrorKind` docs, not read from
// the copy function, so a kind the function forgets shows up here.
import { describe, expect, it, vi } from 'vitest';
import {
  RecoveryBackendError,
  RecoveryConfigMismatchError,
  UIErrorCode,
  describeRecoveryError,
  standardErrors,
  type RecoveryErrorDescription,
  type RecoveryErrorKind,
  type RecoveryRetry,
} from '@jaw.id/core';
import {
  recoveryAppError,
  recoveryErrorCopy,
  recoveryErrorDetails,
  recoveryFailure,
  recoveryNotThereCopy,
  recoveryRefusedCopy,
  warnRecoveryAppRefused,
  type RecoveryErrorAction,
  type RecoveryErrorContext,
  type RecoveryViewer,
} from './recoveryErrorCopy';

const ACCOUNT = '0x2FA8A6b6C0E3c1d6C2D3cB4C1f0d0B6b0e61C41d';
const REQUEST_ID = `0x${'ab'.repeat(32)}` as const;
const SOON: RecoveryRetry = { kind: 'soon', afterMs: 2_000 };

/** One description per kind, with the retry and stored core gives it on its usual route. */
const KINDS: Record<RecoveryErrorKind, RecoveryErrorDescription> = {
  'request-expired': { kind: 'request-expired', retry: { kind: 'no' }, stored: false },
  'request-closed': { kind: 'request-closed', retry: { kind: 'no' }, stored: false },
  'request-not-found': { kind: 'request-not-found', retry: { kind: 'no' }, stored: false },
  'not-a-guardian': { kind: 'not-a-guardian', retry: { kind: 'no' }, stored: false },
  'invalid-approval': { kind: 'invalid-approval', retry: { kind: 'no' }, stored: false },
  'already-approved-held': { kind: 'already-approved-held', bucket: 'account', retry: { kind: 'later' }, stored: true },
  'daily-limit': { kind: 'daily-limit', bucket: 'account', retry: { kind: 'later' }, stored: false },
  busy: { kind: 'busy', retry: { kind: 'soon', afterMs: 1_000 }, stored: false },
  'no-connection': { kind: 'no-connection', retry: SOON, stored: false },
  'network-down': { kind: 'network-down', chainIds: [8453], retry: SOON, stored: false },
  'network-off': { kind: 'network-off', chainId: 8453, retry: { kind: 'later' }, stored: false },
  'network-unsupported': { kind: 'network-unsupported', chainId: 8453, retry: { kind: 'after-fix' }, stored: false },
  'not-set-up': { kind: 'not-set-up', retry: { kind: 'no' }, stored: false },
  'guardians-insufficient': { kind: 'guardians-insufficient', retry: { kind: 'no' }, stored: false },
  'already-owner': { kind: 'already-owner', retry: { kind: 'no' }, stored: false },
  'already-exists': { kind: 'already-exists', retry: { kind: 'no' }, stored: true },
  'cancel-already-queued': { kind: 'cancel-already-queued', batchId: REQUEST_ID, retry: { kind: 'no' }, stored: false },
  'nothing-to-cancel': {
    kind: 'nothing-to-cancel',
    chainId: 8453,
    reason: 'never_queued',
    retry: { kind: 'after-fix' },
    stored: false,
  },
  'change-not-found': { kind: 'change-not-found', retry: { kind: 'no' }, stored: false },
  'change-rejected': {
    kind: 'change-rejected',
    chainId: 8453,
    reason: 'SaltAlreadyUsed',
    retry: { kind: 'after-fix' },
    stored: false,
  },
  'too-large': { kind: 'too-large', retry: { kind: 'after-fix' }, stored: false },
  'rejected-by-wallet-service': { kind: 'rejected-by-wallet-service', retry: { kind: 'after-fix' }, stored: false },
  'app-not-allowed': { kind: 'app-not-allowed', retry: { kind: 'after-fix' }, stored: false },
  'service-unavailable': { kind: 'service-unavailable', retry: { kind: 'later' }, stored: false },
  'account-not-found': { kind: 'account-not-found', retry: { kind: 'no' }, stored: false },
  'passkey-in-use': { kind: 'passkey-in-use', retry: { kind: 'no' }, stored: false },
  'recovery-not-finished': {
    kind: 'recovery-not-finished',
    account: ACCOUNT,
    chainId: 8453,
    retry: { kind: 'later' },
    stored: false,
  },
  'account-not-on-network': {
    kind: 'account-not-on-network',
    account: ACCOUNT,
    chainId: 8453,
    retry: { kind: 'after-fix' },
    stored: false,
  },
  'list-incomplete': { kind: 'list-incomplete', account: ACCOUNT, retry: { kind: 'no' }, stored: false },
  'passkey-not-linked': {
    kind: 'passkey-not-linked',
    requestId: REQUEST_ID,
    account: ACCOUNT,
    credentialId: 'credential-1',
    retry: { kind: 'no' },
    stored: true,
  },
  'device-clock-wrong': { kind: 'device-clock-wrong', retry: { kind: 'after-fix' }, stored: false },
  'config-mismatch': {
    kind: 'config-mismatch',
    account: ACCOUNT,
    chainId: 8453,
    mismatch: 'chain',
    retry: { kind: 'no' },
    stored: false,
  },
  unknown: { kind: 'unknown', retry: { kind: 'no' }, stored: false },
};

/** Who looks at which step: the three viewers, each at a step it takes. */
const VIEWERS: Array<[RecoveryViewer, RecoveryErrorContext]> = [
  ['owner', { viewer: 'owner', step: 'setup' }],
  ['owner', { viewer: 'owner', step: 'cancel' }],
  ['recovering', { viewer: 'recovering', step: 'start' }],
  ['recovering', { viewer: 'recovering', step: 'status' }],
  ['guardian', { viewer: 'guardian', step: 'approve', ownerName: 'alice.eth' }],
];

/**
 * The actions a retry rule allows: a wait counts down to the same wait, a limit that resets with
 * time offers nothing to press, a request that must change first is rebuilt or closed, and one
 * that will not pass is closed. `none` is for a screen that goes on by itself.
 */
function allowed(description: RecoveryErrorDescription, action: RecoveryErrorAction): boolean {
  // Guardians the service answered that a network does not hold: nothing was signed, and a read
  // again a moment later can answer what the network holds, so the screen offers exactly that.
  if (description.kind === 'config-mismatch') return action.kind === 'retry-now';
  const { retry } = description;
  if (action.kind === 'none') return true;
  switch (retry.kind) {
    case 'soon':
      return action.kind === 'retry-after' && action.afterMs === retry.afterMs;
    case 'later':
      return action.kind === 'try-later';
    case 'after-fix':
      return action.kind === 'fix-and-retry' || action.kind === 'close';
    case 'no':
      return action.kind === 'close';
  }
}

describe('the words for every recovery failure', () => {
  const cases = Object.values(KINDS).flatMap((description) =>
    VIEWERS.map(([viewer, context]) => [description.kind, viewer, context.step, description, context] as const)
  );

  it.each(cases)(
    'says what happened to %s for the %s at %s, without a code or a status, and offers what its retry rule allows',
    (_kind, _viewer, _step, description, context) => {
      const copy = recoveryErrorCopy(description, context);

      expect(copy.title.trim().length).toBeGreaterThan(0);
      expect(copy.body.trim().length).toBeGreaterThan(0);
      const text = `${copy.title} ${copy.body}`;
      // No status number, chain id or count, and no backend code (snake_case) or hex id.
      expect(text).not.toMatch(/\d/);
      expect(text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
      expect(text).not.toMatch(/0x/i);
      expect(text).not.toContain('—');
      expect(allowed(description, copy.action)).toBe(true);
    }
  );

  it('covers every kind core describes', () => {
    expect(Object.keys(KINDS)).toHaveLength(33);
  });
});

describe('the words for a wrong clock and for settings that could not be confirmed', () => {
  it.each(VIEWERS)('tells the %s to set the clock to automatic, and to fix it before trying again', (_v, context) => {
    expect(recoveryErrorCopy(KINDS['device-clock-wrong'], context)).toEqual({
      title: 'Your device’s clock looks wrong',
      body: 'Your device’s clock looks wrong, so this couldn’t be sent. Set the date and time to automatic and try again.',
      action: { kind: 'fix-and-retry' },
      check: false,
      failed: true,
    });
  });

  it('names the network whose recovery settings could not be confirmed, says nothing changed, and offers Try again', () => {
    expect(recoveryErrorCopy(KINDS['config-mismatch'], { viewer: 'owner', step: 'setup' })).toEqual({
      title: 'We couldn’t confirm the recovery settings on Base',
      body: 'We couldn’t confirm this account’s recovery settings on Base. Nothing was changed. Try again in a moment.',
      action: { kind: 'retry-now' },
      check: false,
      failed: true,
    });
  });

  it('reads a RecoveryConfigMismatchError thrown by core as that notice', () => {
    const failure = recoveryFailure(new RecoveryConfigMismatchError(ACCOUNT, 8453, 'recovery-id'), {
      viewer: 'owner',
      step: 'repair',
    });

    expect(failure.copy.body).toBe(
      'We couldn’t confirm this account’s recovery settings on Base. Nothing was changed. Try again in a moment.'
    );
    expect(failure.copy.action).toEqual({ kind: 'retry-now' });
  });
});

describe('the words the screens must say', () => {
  const guardian: RecoveryErrorContext = { viewer: 'guardian', step: 'approve', ownerName: 'alice.eth' };

  it('tells a guardian their approval was saved and the request is on hold, and never shows it as a failure', () => {
    const copy = recoveryErrorCopy(KINDS['already-approved-held'], guardian);

    expect(copy.body).toBe(
      'Your approval was saved. The request is on hold because a daily limit was reached. It moves again when a guardian approves again tomorrow.'
    );
    expect(copy.failed).toBe(false);
    expect(copy.action).toEqual({ kind: 'none' });
  });

  it.each([
    ['account', 'This account has reached today’s limit for recovery requests.'],
    ['workspace', 'This app has reached today’s limit for recovery requests.'],
    ['source', 'This device or connection has reached today’s limit for recovery requests.'],
    ['ceremonies', 'This app or connection has reached today’s limit for new recovery requests.'],
    [null, 'Today’s limit for recovery requests was reached.'],
  ] as const)(
    'names whose daily limit was reached (%s), says nothing was saved, and offers no retry today',
    (bucket, sentence) => {
      const copy = recoveryErrorCopy(
        { kind: 'daily-limit', bucket, retry: { kind: 'later' }, stored: false },
        { viewer: 'recovering', step: 'start' }
      );

      expect(copy.body).toBe(`${sentence} Nothing was started. Try again tomorrow.`);
      expect(copy.action).toEqual({ kind: 'try-later' });
    }
  );

  it('says the service is busy and that it is trying again while the screen retries, then offers Try again', () => {
    expect(recoveryErrorCopy(KINDS.busy, { viewer: 'owner', step: 'setup', retrying: true })).toMatchObject({
      body: 'The service is busy. Trying again…',
      action: { kind: 'none' },
    });
    expect(recoveryErrorCopy(KINDS.busy, { viewer: 'owner', step: 'setup' })).toMatchObject({
      body: 'The service is busy. Nothing was changed. Try again in a moment.',
      action: { kind: 'retry-after', afterMs: 1_000 },
    });
  });

  it('names the network that did not answer and says nothing was sent', () => {
    expect(recoveryErrorCopy(KINDS['network-down'], { viewer: 'owner', step: 'setup' })).toMatchObject({
      title: 'Base didn’t answer',
      body: 'Base didn’t answer. Nothing was sent.',
      action: { kind: 'retry-after', afterMs: 2_000 },
    });
  });

  it('says recovery is paused on the network, and what still works', () => {
    expect(recoveryErrorCopy(KINDS['network-off'], guardian)).toMatchObject({
      title: 'Recovery is paused on Base',
      body: 'Recovery is paused on Base. Nothing was saved. Everything else in the account works as usual. Try again later.',
      action: { kind: 'try-later' },
    });
    expect(
      recoveryErrorCopy({ ...KINDS['network-off'], retry: { kind: 'after-fix' } }, { viewer: 'owner', step: 'setup' })
        .body
    ).toBe(
      'Recovery is paused on Base. Nothing was changed. The other networks still take changes, so review the change again and send it without that network.'
    );
  });

  it('tells a guardian an expired request has to be started again by its owner', () => {
    expect(recoveryErrorCopy(KINDS['request-expired'], guardian)).toMatchObject({
      title: 'This request has expired',
      body: 'It can no longer be approved. Nothing was sent. Ask alice.eth to start a new one.',
    });
  });

  it('tells the user to contact the app when its key is refused, and the developer the code, once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const refused = new RecoveryBackendError({
      code: 'origin_not_allowed',
      status: 403,
      detail: null,
      route: 'APPROVE_CEREMONY',
      retry: { kind: 'after-fix' },
      stored: false,
    });

    const failure = recoveryFailure(refused, guardian);
    warnRecoveryAppRefused(refused);

    expect(failure.copy).toMatchObject({
      title: 'This app isn’t allowed to use recovery right now',
      body: 'This app isn’t allowed to use recovery right now. Contact the app. Nothing was saved.',
      action: { kind: 'close' },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('origin_not_allowed');
    warn.mockRestore();
  });

  it.each([
    [false, 'Something went wrong on our side. Nothing was changed. Try again in a moment.', false],
    [true, 'Something went wrong on our side. The change was saved. Check where it stands before you try again.', true],
    [null, 'Something went wrong on our side. The change may have been saved, so check before you try again.', true],
  ] as const)('says honestly whether an unknown failure kept anything (stored %s)', (stored, body, check) => {
    const copy = recoveryErrorCopy(
      { kind: 'unknown', retry: { kind: 'no' }, stored },
      { viewer: 'owner', step: 'setup' }
    );

    expect(copy.body).toBe(body);
    expect(copy.check).toBe(check);
  });

  it('says the user is offline or the service can’t be reached, and that nothing was sent', () => {
    expect(recoveryErrorCopy(KINDS['no-connection'], { viewer: 'recovering', step: 'status' }).body).toBe(
      'You’re offline or the service can’t be reached. Nothing was sent.'
    );
  });

  it('asks to look before sending again when no answer arrived to an approval', () => {
    const copy = recoveryErrorCopy({ kind: 'no-connection', retry: SOON, stored: null }, guardian);

    expect(copy.check).toBe(true);
    expect(copy.body).toBe(
      'You’re offline or the service can’t be reached. Your approval may have gone through, so check before you try again.'
    );
  });

  it('treats an outcome that is not known on the status screen as nothing kept: a read stores nothing', () => {
    const copy = recoveryErrorCopy(
      { kind: 'unknown', retry: { kind: 'no' }, stored: null },
      {
        viewer: 'recovering',
        step: 'status',
      }
    );

    expect(copy.check).toBe(false);
    expect(copy.body).toBe('Something went wrong on our side. Nothing was changed. Try again in a moment.');
  });
});

describe('the words after a look', () => {
  it('offers an approval that is not on the request again, saying the passkey is asked once more', () => {
    expect(recoveryNotThereCopy('approve', true)).toMatchObject({
      title: 'Your approval didn’t go through',
      body: 'It isn’t on the request, so nothing was saved. Try again and confirm it once more.',
      action: { kind: 'retry-now' },
      check: false,
    });
  });

  it('words core’s refusal before anything is signed as nothing signed, offering no retry', () => {
    expect(recoveryRefusedCopy('cancel')).toMatchObject({
      body: 'It isn’t waiting on a network this passkey can cancel it on. Nothing was signed.',
      action: { kind: 'close' },
    });
    expect(
      recoveryFailure(standardErrors.rpc.invalidParams({ message: 'x' }), { viewer: 'owner', step: 'cancel' }).copy
    ).toEqual(recoveryRefusedCopy('cancel'));
  });
});

describe('what the app is answered with', () => {
  it('answers a recovery backend failure with the error itself, so its data reaches the app', () => {
    const error = new RecoveryBackendError({
      code: 'quota_exceeded',
      status: 429,
      detail: 'account',
      route: 'APPROVE_CEREMONY',
      retry: { kind: 'later' },
      stored: true,
    });

    expect(recoveryAppError(error)).toBe(error);
    expect(describeRecoveryError(recoveryAppError(error)).kind).toBe('already-approved-held');
    expect(recoveryErrorDetails(error)).toBe('quota_exceeded');
  });

  it('answers a dismissed passkey prompt as the user’s no', () => {
    const dismissed = Object.assign(new Error('cancelled'), { name: 'NotAllowedError' });

    expect(recoveryAppError(dismissed)).toMatchObject({ code: UIErrorCode.USER_REJECTED });
  });

  it('answers anything else as internal, with its message', () => {
    expect(recoveryAppError(new Error('boom'))).toMatchObject({ code: -32603, message: 'boom' });
  });
});
