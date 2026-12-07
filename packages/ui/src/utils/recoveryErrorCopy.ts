import {
  SUPPORTED_CHAINS,
  UIError,
  UIErrorCode,
  assertCeremonyForRequest,
  describeRecoveryError,
  getCeremony,
  isRecoveryApprovalRecorded,
  isRecoveryBackendError,
  standardErrorCodes,
  standardErrors,
  type Ceremony,
  type CeremonyApproval,
  type RecoveryErrorDescription,
  type RecoveryQuotaBucket,
  type RecoveryRetry,
} from '@jaw.id/core';
import type { Address, Hex } from 'viem';
import { isPasskeyCancel } from './passkeyCancel';

// ============================================================================
// What a recovery screen says when a recovery call fails: one function from
// `describeRecoveryError`'s description, and who is looking at which step, to
// a title, a body and the one thing the screen offers next. The App-Specific
// dialogs and the keys popup both use it, so a failure reads the same in both.
// ============================================================================

/** Who is looking at the screen. */
export type RecoveryViewer =
  /** The account's owner, setting up, repairing or cancelling. */
  | 'owner'
  /** The person who lost their passkey, starting a request or following it. */
  | 'recovering'
  /** A guardian approving someone else's request. */
  | 'guardian';

/** The step that failed. */
export type RecoveryStep =
  | 'setup'
  | 'repair'
  | 'activate'
  | 'start'
  | 'status'
  | 'approve'
  | 'cancel'
  | 'remove-passkey';

/**
 * What the screen offers after a failure:
 * - `retry-now`: send the same request again.
 * - `retry-after`: send it again once `afterMs` has passed; the screen counts down.
 * - `try-later`: a limit or a switch that resets with time; nothing to press now.
 * - `fix-and-retry`: the request must change first (read again, plan again), then send.
 * - `close`: nothing on this screen helps; closing is what is left.
 * - `none`: nothing to do; the screen goes on (a request on hold, a retry already running).
 */
export type RecoveryErrorAction =
  | { kind: 'retry-now' }
  | { kind: 'retry-after'; afterMs: number }
  | { kind: 'try-later' }
  | { kind: 'fix-and-retry' }
  | { kind: 'close' }
  | { kind: 'none' };

export interface RecoveryErrorContext {
  viewer: RecoveryViewer;
  step: RecoveryStep;
  /** The account's name as the viewer knows it: "Ask alice.eth to start a new one". */
  ownerName?: string;
  /** The screen is sending the same request again on its own right now. */
  retrying?: boolean;
}

export interface RecoveryErrorCopy {
  title: string;
  body: string;
  action: RecoveryErrorAction;
  /**
   * Whether it went through is not known: the screen looks (reads the request, or the networks)
   * before it offers to send it again.
   */
  check: boolean;
  /** Whether this is a failure at all. An approval saved and on hold is not one. */
  failed: boolean;
}

/** The default answer to a retry rule: soon counts down, later waits, after-fix rebuilds, no closes. */
function actionFor(retry: RecoveryRetry): RecoveryErrorAction {
  switch (retry.kind) {
    case 'soon':
      return { kind: 'retry-after', afterMs: retry.afterMs };
    case 'later':
      return { kind: 'try-later' };
    case 'after-fix':
      return { kind: 'fix-and-retry' };
    case 'no':
      return { kind: 'close' };
  }
}

/** A network by name; one this SDK does not know is "one of the networks", never its number. */
function networkName(chainId: number | null): string | null {
  if (chainId === null) return null;
  return SUPPORTED_CHAINS.find((chain) => chain.id === chainId)?.name ?? null;
}

/** Networks named inside a sentence: "Base", "Base and Ethereum", "Base, Ethereum and OP Mainnet". */
function networkNames(chainIds: readonly number[]): string | null {
  const names = chainIds.map((id) => networkName(id) ?? 'one of the networks');
  if (names.length === 0) return null;
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What the step sends, inside a sentence. */
const SENT: Record<RecoveryStep, string> = {
  setup: 'the change',
  repair: 'the change',
  activate: 'the change',
  start: 'your request',
  status: 'the request',
  approve: 'your approval',
  cancel: 'your cancel',
  'remove-passkey': 'the change',
};

/** That nothing the step sends was kept. */
const NOTHING: Record<RecoveryStep, string> = {
  setup: 'Nothing was changed.',
  repair: 'Nothing was changed.',
  activate: 'Nothing was changed.',
  start: 'Nothing was started.',
  status: 'Nothing was changed.',
  approve: 'Nothing was saved.',
  cancel: 'Nothing was cancelled.',
  'remove-passkey': 'Nothing was changed.',
};

/** Whether what the step sent was kept, as one sentence: saved, nothing, or maybe. */
function keptSentence(stored: boolean | null, step: RecoveryStep): string {
  if (stored === true) return `${capitalize(SENT[step])} was saved.`;
  if (stored === false) return NOTHING[step];
  return `${capitalize(SENT[step])} may have gone through, so check before you try again.`;
}

/** The daily limit a request ran into, as the sentence that names whose it is. */
const LIMIT_TEXT: Record<RecoveryQuotaBucket | 'unknown', string> = {
  account: 'This account has reached today’s limit for recovery requests.',
  workspace: 'This app has reached today’s limit for recovery requests.',
  source: 'This device or connection has reached today’s limit for recovery requests.',
  ceremonies: 'This app or connection has reached today’s limit for new recovery requests.',
  unknown: 'Today’s limit for recovery requests was reached.',
};

const ON_HOLD_TEXT =
  'The request is on hold because a daily limit was reached. It moves again when a guardian approves again tomorrow.';

const SERVICE_FAILURE_TEXT = 'Something went wrong on our side.';

/**
 * The words for a recovery failure, for the viewer at the step that failed: a title, a body that
 * says what happened, whether anything was saved or sent and what to do next, and the one action
 * the screen offers. Never names a code, a status or an id: a Details disclosure can show the code
 * (`recoveryErrorDetails`).
 *
 * Every `kind` has words: the switch below is exhaustive, so a kind added to core without words
 * fails the build here.
 */
export function recoveryErrorCopy(
  described: RecoveryErrorDescription,
  context: RecoveryErrorContext
): RecoveryErrorCopy {
  const { viewer, step } = context;
  // A read stores nothing: on the status screen, an outcome that is not known is nothing kept.
  const description: RecoveryErrorDescription =
    step === 'status' && described.stored === null ? { ...described, stored: false } : described;
  const owner = context.ownerName || 'the account’s owner';
  const action = actionFor(description.retry);
  const kept = keptSentence(description.stored, step);
  const check = description.stored === null;
  const copy = (title: string, body: string, override?: Partial<RecoveryErrorCopy>): RecoveryErrorCopy => ({
    title,
    body,
    action,
    check,
    failed: true,
    ...override,
  });

  switch (description.kind) {
    case 'request-expired':
      return copy(
        'This request has expired',
        viewer === 'guardian'
          ? `It can no longer be approved. Nothing was sent. Ask ${owner} to start a new one.`
          : viewer === 'recovering'
            ? 'It can no longer be approved. Start a new request if you still need a new passkey.'
            : 'It can no longer complete, so there is nothing left to cancel.'
      );

    case 'request-closed':
      return copy(
        'This request has all its approvals',
        viewer === 'guardian'
          ? 'It takes no more approvals, so nothing more is needed from you. Nothing was sent.'
          : viewer === 'recovering'
            ? 'It takes no more approvals and moves on by itself.'
            : 'It takes no more approvals. Check where it stands before you do anything else.'
      );

    case 'request-not-found':
      return copy(
        'This request can’t be found',
        viewer === 'guardian'
          ? 'Check the link you were sent. Nothing was approved.'
          : viewer === 'recovering'
            ? 'Start a new request if you still need a new passkey.'
            : 'There is nothing to cancel. Nothing was changed.'
      );

    case 'not-a-guardian':
      return copy(
        'This account isn’t a guardian of this request',
        `Only the guardians ${viewer === 'guardian' ? owner : 'the account’s owner'} chose can approve it. Nothing was sent.`
      );

    case 'invalid-approval':
      return copy(
        'The approval couldn’t be checked',
        viewer === 'guardian' ? 'Nothing was saved. Open the link again and approve once more.' : 'Nothing was saved.'
      );

    case 'already-approved-held':
      // The approval is kept: this is where the request stands, not a failure.
      return copy(
        viewer === 'guardian' ? 'Your approval was saved' : 'This request is on hold',
        viewer === 'guardian'
          ? `Your approval was saved. ${ON_HOLD_TEXT}`
          : `Enough guardians approved, and their approvals are saved. ${ON_HOLD_TEXT}`,
        { action: { kind: 'none' }, check: false, failed: false }
      );

    case 'daily-limit':
      return copy(
        'Today’s limit was reached',
        `${LIMIT_TEXT[description.bucket ?? 'unknown']} ${kept} Try again tomorrow.`
      );

    case 'busy': {
      if (context.retrying) {
        return copy('The service is busy', 'The service is busy. Trying again…', { action: { kind: 'none' } });
      }
      const next =
        description.stored === true
          ? `${capitalize(SENT[step])} was saved, but nothing moved on yet. Try again in a moment.`
          : description.stored === false
            ? `${kept} Try again in a moment.`
            : kept;
      return copy('The service is busy', `The service is busy. ${next}`);
    }

    case 'no-connection': {
      const reach = 'You’re offline or the service can’t be reached.';
      const title = 'You’re offline or the service can’t be reached';
      if (context.retrying) return copy(title, `${reach} Trying again…`, { action: { kind: 'none' } });
      const sent = description.stored === false ? 'Nothing was sent.' : kept;
      return copy(title, `${reach} ${sent}${description.retry.kind === 'later' ? ' Try again later.' : ''}`);
    }

    case 'network-down': {
      const names = networkNames(description.chainIds);
      const subject = names ?? 'A network';
      const sent = description.stored === false ? 'Nothing was sent.' : kept;
      return copy(`${subject} didn’t answer`, `${subject} didn’t answer. ${sent}`);
    }

    case 'network-off': {
      const where = networkName(description.chainId) ?? 'one of the networks';
      const paused = `Recovery is paused on ${where}.`;
      if (step === 'setup' || step === 'repair') {
        return copy(
          `Recovery is paused on ${where}`,
          `${paused} ${kept} The other networks still take changes, so review the change again and send it without that network.`
        );
      }
      if (step === 'cancel') {
        return copy(
          `Recovery is paused on ${where}`,
          `${paused} ${kept} A cancel still goes to the networks where recovery is on, so review it again and send it there.`
        );
      }
      return copy(
        `Recovery is paused on ${where}`,
        `${paused} ${kept} Everything else in the account works as usual. Try again later.`
      );
    }

    case 'network-unsupported': {
      const where = networkName(description.chainId) ?? 'one of the networks';
      return copy(
        `Recovery doesn’t run on ${where}`,
        `${kept} Recovery still works on the other networks the account uses.`
      );
    }

    case 'not-set-up':
      return copy(
        'Recovery isn’t set up for this account',
        description.stored === true
          ? `${capitalize(SENT[step])} was saved, but recovery isn’t on for this account right now, so the request can’t move on yet.`
          : viewer === 'recovering'
            ? `It can’t be recovered with guardians until recovery is set up. ${kept}`
            : `${kept} Recovery has to be set up before this can go ahead.`
      );

    case 'guardians-insufficient':
      return copy(
        'This account needs more approvals than it has guardians',
        `${kept} Recovery can’t run until the account’s guardians are put right.`
      );

    case 'already-owner':
      return copy('This passkey already controls the account', `${kept} Sign in with it instead.`);

    case 'already-exists':
      return copy(
        step === 'start' ? 'This request is already open' : 'This was already sent',
        description.stored === true
          ? step === 'start'
            ? 'A request like this one is already open. Sign in with your new passkey to see where it stands.'
            : `${capitalize(SENT[step])} was saved earlier.`
          : description.stored === null
            ? `It may already be on its way, so check before you try again.`
            : `${kept} Try again to send a fresh one.`
      );

    case 'cancel-already-queued':
      return copy(
        'A cancel is already on its way',
        'Nothing new was sent. The earlier cancel is still going out to the networks.'
      );

    case 'nothing-to-cancel': {
      const where = networkName(description.chainId);
      return copy(
        where ? `Nothing to cancel on ${where}` : 'Nothing to cancel',
        `The request isn’t waiting ${where ? `on ${where}` : 'there'} any more. Nothing was cancelled.`
      );
    }

    case 'change-not-found':
      return copy('This change can’t be found', `It may have run out of time. ${kept}`);

    case 'change-rejected': {
      const where = networkName(description.chainId);
      return copy(
        where ? `${where} refused the change` : 'A network refused the change',
        `${kept} Review it and try again.`
      );
    }

    case 'too-large':
    case 'rejected-by-wallet-service':
    case 'unknown':
      return copy(
        'Something went wrong',
        description.stored === false
          ? `${SERVICE_FAILURE_TEXT} Nothing was changed. Try again in a moment.`
          : description.stored === true
            ? `${SERVICE_FAILURE_TEXT} ${kept} Check where it stands before you try again.`
            : `${SERVICE_FAILURE_TEXT} ${capitalize(SENT[step])} may have been saved, so check before you try again.`,
        { check: description.stored !== false }
      );

    case 'app-not-allowed':
      // The app's key or origin: nothing the user can change, so the screen offers no retry.
      return copy(
        'This app isn’t allowed to use recovery right now',
        `This app isn’t allowed to use recovery right now. Contact the app. ${kept}`,
        { action: { kind: 'close' } }
      );

    case 'service-unavailable':
      return copy(
        'Recovery isn’t available right now',
        `${kept} ${description.retry.kind === 'soon' ? 'Try again in a moment.' : 'Try again later.'}`
      );

    case 'account-not-found':
      return copy('This account can’t be found', `Check the account’s name or address. ${kept}`);

    case 'passkey-in-use':
      return copy(
        'This passkey belongs to another account',
        `${kept} Start again to make a new passkey for this account.`
      );

    case 'recovery-not-finished': {
      const where = networkName(description.chainId) ?? 'this network';
      return copy(
        `Recovery hasn’t finished on ${where}`,
        'Your new passkey can’t sign for the account there yet. It can once your guardians approve and the wait passes.',
        { check: false }
      );
    }

    case 'account-not-on-network': {
      const where = networkName(description.chainId) ?? 'this network';
      return copy(
        `Your account isn’t on ${where}`,
        'Your new passkey can’t sign in to it there. Sign in on a network where the account is.',
        { check: false }
      );
    }

    case 'list-incomplete':
      return copy('Not every recovery request could be checked', 'Nothing was changed. Try again in a moment.', {
        check: false,
      });

    case 'passkey-not-linked':
      // The request is open whatever became of the link: the screen follows it.
      return copy(
        'Your request is open',
        'Your guardians can approve it, but your new passkey couldn’t be linked to the account yet. Signing in with it won’t find the account until it is linked.',
        { action: { kind: 'none' }, check: false }
      );

    case 'device-clock-wrong':
      // The change's expiry is set from this device's clock, and the service refused it.
      return copy(
        'Your device’s clock looks wrong',
        'Your device’s clock looks wrong, so this couldn’t be sent. Set the date and time to automatic and try again.',
        { action: { kind: 'fix-and-retry' }, check: false }
      );

    case 'config-mismatch': {
      // Nothing was planned or signed from the answer that did not check out.
      const where = networkName(description.chainId) ?? 'one of the networks';
      return copy(
        `We couldn’t confirm the recovery settings on ${where}`,
        `We couldn’t confirm this account’s recovery settings on ${where}. Nothing was changed. Try again in a moment.`,
        { action: { kind: 'retry-now' }, check: false }
      );
    }

    default: {
      const unworded: never = description;
      return unworded;
    }
  }
}

/**
 * The words once a look found that the last request is not there. An approval is not on the
 * request, so nothing was saved and it can go again; `promptsAgain` says the passkey is asked once
 * more. A change or a cancel can take a few minutes to reach the networks, so it says to wait
 * before sending a second one.
 */
export function recoveryNotThereCopy(step: RecoveryStep, promptsAgain = false): RecoveryErrorCopy {
  const retry = { action: { kind: 'retry-now' } as const, check: false, failed: true };
  switch (step) {
    case 'approve':
      return {
        title: 'Your approval didn’t go through',
        body: `It isn’t on the request, so nothing was saved. Try again${promptsAgain ? ' and confirm it once more' : ''}.`,
        ...retry,
      };
    case 'setup':
    case 'repair':
      return {
        title: 'The change isn’t there yet',
        body: 'A change can take a few minutes to reach the networks. If it still isn’t there after that, try again.',
        ...retry,
      };
    case 'cancel':
      return {
        title: 'The cancel isn’t there yet',
        body: 'A cancel can take a few minutes to reach the networks. If the request still isn’t cancelled after that, try again.',
        ...retry,
      };
    default:
      return { title: 'It didn’t go through', body: 'Nothing was saved. Try again.', ...retry };
  }
}

/** The words once a look found a cancel whose answer never arrived on every network that had the request. */
export const RECOVERY_CANCEL_FOUND_COPY: RecoveryErrorCopy = {
  title: 'Your cancel went through',
  body: 'Every network that had the request reads it as cancelled. Nothing more to do.',
  action: { kind: 'none' },
  check: false,
  failed: false,
};

/** The words for any error a recovery call threw: `recoveryErrorCopy` of its description. */
export function recoveryErrorCopyOf(error: unknown, context: RecoveryErrorContext): RecoveryErrorCopy {
  return recoveryErrorCopy(describeRecoveryError(error), context);
}

/** A recovery failure as a screen keeps it: the error the app is answered with, and what it says. */
export interface RecoveryFailure {
  error: unknown;
  description: RecoveryErrorDescription;
  copy: RecoveryErrorCopy;
  /** The code for the Details disclosure. */
  details: string | null;
}

/**
 * The words when core refused the request before anything was signed (-32602): the request the
 * screen holds can't go as it is, and nothing left the device.
 */
export function recoveryRefusedCopy(step: RecoveryStep): RecoveryErrorCopy {
  const close = { action: { kind: 'close' } as const, check: false, failed: true };
  switch (step) {
    case 'cancel':
      return {
        title: 'This request can’t be cancelled from here',
        body: 'It isn’t waiting on a network this passkey can cancel it on. Nothing was signed.',
        ...close,
      };
    case 'setup':
    case 'repair':
      return {
        title: 'This change can’t be sent as it is',
        body: 'Nothing was signed. Ask the app to check the guardians it sent.',
        ...close,
      };
    case 'start':
      return {
        title: 'This account can’t be recovered from here',
        body: 'Recovery isn’t set up for it on a network that answered. Nothing was started.',
        ...close,
      };
    default:
      return { title: 'This can’t go ahead', body: 'Nothing was signed.', ...close };
  }
}

/**
 * A recovery failure, read once: its description, its words for this screen, and its code for
 * Details. A refusal of the app's key or origin also tells the developer, once.
 *
 * Core's own refusals carry a JSON-RPC code and come before anything is signed or sent: -32602 is
 * worded as a refusal of the request as it is (`recoveryRefusedCopy`), and any other is known to
 * have kept nothing.
 */
export function recoveryFailure(error: unknown, context: RecoveryErrorContext): RecoveryFailure {
  warnRecoveryAppRefused(error);
  const described = describeRecoveryError(error);
  const code = (error as { code?: unknown } | null)?.code;
  const coreRefusal =
    described.kind === 'unknown' &&
    !isRecoveryBackendError(error) &&
    typeof code === 'number' &&
    code !== standardErrorCodes.provider.userRejectedRequest;
  const description: RecoveryErrorDescription = coreRefusal ? { ...described, stored: false } : described;
  const copy =
    coreRefusal && code === standardErrorCodes.rpc.invalidParams
      ? recoveryRefusedCopy(context.step)
      : recoveryErrorCopy(description, context);
  return { error, description, copy, details: recoveryErrorDetails(error) };
}

/**
 * Whether an approval whose answer never arrived was recorded, from the request read again: the
 * guardian's own approval, when its key is known (`isRecoveryApprovalRecorded`). Without the key it
 * cannot be told: a count that went up may be another guardian's approval, so it is null, and the
 * screen offers to send it again (`recoveryApprovalUnknownCopy`).
 *
 * @throws what reading the request throws; nothing is sent
 */
export async function checkRecoveryApproval({
  requestId,
  guardian,
  apiKey,
}: {
  requestId: Hex;
  /** The guardian's key or address, when this device knows it. */
  guardian?: Address | Hex;
  apiKey?: string;
}): Promise<{ recorded: boolean | null; ceremony: Ceremony }> {
  const ceremony = await getCeremony(requestId, apiKey);
  assertCeremonyForRequest(ceremony, requestId);
  return { recorded: guardian ? isRecoveryApprovalRecorded(ceremony, guardian) : null, ceremony };
}

/**
 * The words once a look could not tell whether an approval was recorded: it offers to send it
 * again, which records it once whatever became of the first. `promptsAgain` says the passkey is
 * asked once more.
 */
export function recoveryApprovalUnknownCopy(promptsAgain = false): RecoveryErrorCopy {
  return {
    title: 'We couldn’t tell if your approval was saved',
    body: `Send it again${promptsAgain ? ' and confirm it once more' : ''}. An approval sent twice still counts once.`,
    action: { kind: 'retry-now' },
    check: false,
    failed: true,
  };
}

/** What an approval found recorded on a read of its request answers, as `approveRecovery` would. */
export function recoveryApprovalFrom(ceremony: Ceremony): CeremonyApproval {
  return {
    collected: ceremony.collected ?? 0,
    threshold: ceremony.threshold ?? 0,
    queued: ceremony.chains.some(
      (chain) => chain.status !== 'COLLECTING' && chain.status !== 'QUEUE_BLOCKED' && chain.status !== 'NOT_INCLUDED'
    ),
  };
}

/**
 * The code behind a recovery failure, for a Details disclosure a person can read out to support:
 * the backend's code, or core's error name. Null for an error that names neither.
 */
export function recoveryErrorDetails(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth++) {
    const fields = current as { name?: unknown; code?: unknown; data?: unknown; cause?: unknown };
    if (isRecoveryBackendError(current)) return String(fields.code);
    const data = fields.data as { code?: unknown; retry?: unknown; name?: unknown } | undefined;
    if (data && typeof data === 'object') {
      if (typeof data.code === 'string' && data.retry) return data.code;
      if (typeof data.name === 'string' && data.name.startsWith('Recovery')) return data.name;
    }
    if (typeof fields.name === 'string' && /^(Recovery|AccountNotOnNetwork)\w*Error$/.test(fields.name)) {
      return fields.name;
    }
    current = fields.cause;
  }
  return null;
}

/** Core's own recovery errors, by name: `describeRecoveryError` reads each of them. */
const CORE_RECOVERY_ERRORS: ReadonlySet<string> = new Set([
  'RecoveryNotFinishedError',
  'AccountNotOnNetworkError',
  'RecoveryListIncompleteError',
  'RecoveryPasskeyNotLinkedError',
]);

const warned = new Set<string>();

/**
 * Tells the app's developer, once per code, that the recovery backend refused the app's key or
 * origin: the screen tells the user to contact the app, and the developer is the one who can fix
 * it in the dashboard.
 */
export function warnRecoveryAppRefused(error: unknown): void {
  if (describeRecoveryError(error).kind !== 'app-not-allowed') return;
  const code = recoveryErrorDetails(error) ?? 'unknown';
  if (warned.has(code)) return;
  warned.add(code);
  console.warn(
    `[JAW] The recovery service refused this app (${code}). Check the API key and its allowed origins at dashboard.jaw.id.`
  );
}

/**
 * The error a recovery screen answers the app with, the same in the App-Specific dialogs and the
 * keys popup, so `describeRecoveryError` reads it the same on the app's side:
 * - a dismissed passkey prompt is the user's no (4001);
 * - a recovery backend failure is that error itself: core's serializer gives it its numeric code
 *   and carries `{ code, status, detail, retry, stored }` as its `data`;
 * - core's own recovery errors, and its refusals before any prompt (-32602), are kept as they are;
 * - anything else is internal (-32603) with its message.
 */
export function recoveryAppError(error: unknown): Error {
  if (isPasskeyCancel(error)) return UIError.userRejected('User cancelled the passkey prompt');
  if (isRecoveryBackendError(error)) return error;
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number' && Number.isInteger(code)) return error;
    // Core's recovery errors that carry no code: the serializer keeps their fields as `data`.
    if (CORE_RECOVERY_ERRORS.has(error.name)) return error;
  }
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'The recovery request failed';
  return new UIError(standardErrorCodes.rpc.internal as UIErrorCode, message);
}

/**
 * Core's own refusal of a cancel for another account's request (`Account.cancelRecovery`), for a
 * cancel screen that shows that refusal instead of signing: closing it answers the app with the
 * same -32602 core gives.
 */
export function recoveryNotForAccountError(requestId: Hex): Error {
  return standardErrors.rpc.invalidParams({ message: `Recovery request ${requestId} is not for this account` });
}

/**
 * Core's own refusal of a start for an account with no recovery set up (`Account.startRecovery`),
 * for a start screen closed while it says so: the app gets the same -32602 core gives.
 */
export function recoveryNotSetUpError(): Error {
  return standardErrors.rpc.invalidParams({ message: 'Recovery is not set up for this account' });
}
