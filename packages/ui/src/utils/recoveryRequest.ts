import {
  SIGNATURE_RECOVERY_PROVIDER_ADDRESS,
  buildRecoveryApproveLink,
  recoveryApproveUrlHost,
  recoveryRequestCode,
  standardErrorCodes,
  type AccountOwner,
  type AdminBatchChain,
  type Ceremony,
  type CeremonyChain,
  type CeremonyChainStatus,
  type CeremonyGuardian,
  type CeremonyListEntry,
  type ReachableRecoveryChainConfig,
  type RecoveryCancelNetwork,
  type RecoveryCancelResult,
  type RecoveryCancelSkipReason,
  type RecoveryChainConfig,
  type RecoveryRequestOnChain,
} from '@jaw.id/core';
import type { Hex } from 'viem';
import { formatRecoveryDelay, recoveryRelayState } from './recoverySetup';

// ============================================================================
// Recovery requests: the vocabulary the start and status screens speak.
//
// The sibling of `recoverySetup.ts` for the recovering user. Core serves the request as the
// backend holds it (`getCeremony`); what lives here is how its per-network statuses read as one
// stage, how each network and each moment is labelled, and where the guardians' link points.
// ============================================================================

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The networks where a recovery can run for the account: answered the read, deployed there, the
 * recovery manager an owner, at least one guardian. The same test `Account.startRecovery` makes
 * before any prompt.
 */
export function recoveryOnNetworks(chains: RecoveryChainConfig[]): ReachableRecoveryChainConfig[] {
  return chains
    .filter(
      (chain): chain is ReachableRecoveryChainConfig =>
        chain.status === 'OK' && chain.deployed && chain.enrolled && chain.recoveries.length > 0
    )
    .sort((a, b) => a.chainId - b.chainId);
}

/**
 * Whether the request's guardians, threshold and approvals were read. All three come from the
 * network the request reads its guardians from (`configChainId`), and are null together while it
 * does not answer.
 */
export function ceremonyDetailsKnown<T extends Pick<Ceremony, 'threshold' | 'collected' | 'guardians'>>(
  ceremony: T
): ceremony is T & { threshold: number; collected: number; guardians: CeremonyGuardian[] } {
  return ceremony.threshold !== null && ceremony.collected !== null && ceremony.guardians !== null;
}

/** What a fact read from the request's guardians says while they could not be read. */
export const RECOVERY_DETAILS_UNREAD_TEXT = 'Couldn’t be loaded';

/**
 * The page a guardian opens for this request, as a screen shows it: `href` is core's
 * `buildRecoveryApproveLink`, the request id as the last path segment, in the form the browser
 * normalizes it to, never the string the app sent; `host` is the link's host as core reads it
 * (`recoveryApproveUrlHost`), in its ASCII form. Null when core refuses to build the link, for a
 * page its rule refuses (`isRecoveryApproveUrl`) or one that already ends with a request id, an id
 * that is not 32 bytes of hex, or a link too long: no link is shown then.
 */
export function recoveryApproveLink(approveUrl: string, requestId: Hex): { href: string; host: string } | null {
  let href: string;
  try {
    href = buildRecoveryApproveLink(approveUrl, requestId);
  } catch {
    return null;
  }
  const host = recoveryApproveUrlHost(href);
  return host === undefined ? null : { href, host };
}

/**
 * The short code the recovering user and a guardian compare on a call: core's
 * `recoveryRequestCode`, the one derivation every screen uses. Null for an id that is not 32 bytes
 * of hex, which no request has.
 */
export function recoveryCodeOf(requestId: Hex): string | null {
  try {
    return recoveryRequestCode(requestId);
  } catch {
    return null;
  }
}

/**
 * Where a request stands, folded from its networks. A network the request does not reach
 * (`NOT_INCLUDED`) decides nothing, and a request with no other network is `unknown`: nothing
 * about it could be loaded. One executed means the new passkey is in, whatever the other networks
 * say. A network still collecting approvals means the guardians have work to do. `held`: enough
 * guardians approved, but a daily limit kept the request from going out, and any guardian
 * approving again sends it. A network waiting out the delay, or where an owner's cancel did not
 * land, means the request is live there. `paused`: recovery is switched off on a network where the
 * request would otherwise move, and it picks up there when it is switched back on. The rest are
 * endings: `cancelled` once an owner's cancel landed; `closed` when every network found nothing
 * left to do (`SKIPPED`), which the backend says of any request no longer pending there, whether
 * it was cancelled straight on the network or completed by someone else; then `expired`, then
 * `failed`. Given the request as each network's manager holds it (`onChain`, as core reads it), a
 * network reads as the backend reports it once it catches up with the chain
 * (`recoveryChainsAsOnChain`): executed where core found the request's new key an owner, closed
 * where the request landed and core showed the manager holds none since.
 */
export type RecoveryRequestStage =
  | 'unknown'
  | 'collecting'
  | 'held'
  | 'waiting'
  | 'paused'
  | 'recovered'
  | 'cancelled'
  | 'closed'
  | 'expired'
  | 'failed';

export function recoveryRequestStage(
  ceremony: Pick<Ceremony, 'chains'>,
  onChain?: readonly RecoveryRequestOnChain[] | null
): RecoveryRequestStage {
  const deciding = recoveryChainsAsOnChain(ceremony, onChain).filter((chain) => chain.status !== 'NOT_INCLUDED');
  const has = (...statuses: CeremonyChainStatus[]) => deciding.some((chain) => statuses.includes(chain.status));
  if (deciding.length === 0) return 'unknown';
  if (has('EXECUTED')) return 'recovered';
  if (has('COLLECTING')) return 'collecting';
  if (has('QUEUE_BLOCKED')) return 'held';
  if (has('PENDING', 'REQUESTED', 'CANCEL_NOT_DELIVERED')) return 'waiting';
  if (has('DISABLED')) return 'paused';
  if (has('CANCELLED')) return 'cancelled';
  if (deciding.every((chain) => chain.status === 'SKIPPED')) return 'closed';
  if (has('EXPIRED')) return 'expired';
  return 'failed';
}

/**
 * The statuses a network can still move on: the ones the backend lists as pending. A request with
 * any of them on a network is live there.
 */
const LIVE_STATUSES: readonly CeremonyChainStatus[] = [
  'COLLECTING',
  'QUEUE_BLOCKED',
  'PENDING',
  'REQUESTED',
  'DISABLED',
  'CANCEL_NOT_DELIVERED',
];

/**
 * Whether the backend says the request landed on a network and keeps it open there: waiting out its
 * delay (`REQUESTED`), or paused or left with a cancel that did not land after it landed (the
 * backend sets `executeAt` only once the request landed). Core's rule for the same networks.
 */
function landedAndListedOpen(chain: CeremonyChain): boolean {
  return (
    chain.status === 'REQUESTED' ||
    ((chain.status === 'DISABLED' || chain.status === 'CANCEL_NOT_DELIVERED') && chain.executeAt !== null)
  );
}

/**
 * Where the chain is ahead of the backend on one network, from the request as core read it there:
 * - `executed`: the manager holds no request and the request's new key is an owner of the account
 *   (core's `executed`): the recovery completed there, whatever the backend reports yet.
 * - `closed`: the backend says the request landed and keeps it open, and core showed the manager
 *   holds none from after it landed (`pending: false`, which core gives only then): it was
 *   cancelled straight on the network. The backend keeps reporting it open until the wait would
 *   have ended there, then `SKIPPED`.
 * - null: the backend's own status stands. A network core could not read or could not prove
 *   (`pending: null`) is never closed.
 */
export function recoveryNetworkOnChainState(
  chain: CeremonyChain,
  onChain: RecoveryRequestOnChain | undefined
): 'executed' | 'closed' | null {
  if (chain.status === 'EXECUTED') return null;
  if (onChain?.executed === true) return 'executed';
  if (landedAndListedOpen(chain) && onChain?.pending === false) return 'closed';
  return null;
}

/** Each network's state on chain (`recoveryNetworkOnChainState`), by network. */
function onChainStates(
  ceremony: Pick<Ceremony, 'chains'>,
  onChain: readonly RecoveryRequestOnChain[] | null | undefined
): Array<{ chain: CeremonyChain; state: 'executed' | 'closed' | null }> {
  return ceremony.chains.map((chain) => ({
    chain,
    state: recoveryNetworkOnChainState(
      chain,
      (onChain ?? []).find((entry) => entry.chainId === chain.chainId)
    ),
  }));
}

/**
 * The networks where the request is closed on chain although the backend still reports it open
 * there (`recoveryNetworkOnChainState` says `closed`). A network that could not be read, or whose
 * read could not be shown to be from after the request landed, is never one of them.
 *
 * @param onChain - The request as each network's manager holds it, when it was read
 */
export function recoveryClosedOnChainIds(
  ceremony: Pick<Ceremony, 'chains'>,
  onChain: readonly RecoveryRequestOnChain[] | null | undefined
): number[] {
  return onChainStates(ceremony, onChain)
    .filter(({ state }) => state === 'closed')
    .map(({ chain }) => chain.chainId);
}

/**
 * The networks where the recovery completed on chain although the backend does not report it
 * executed there yet (`recoveryNetworkOnChainState` says `executed`).
 *
 * @param onChain - The request as each network's manager holds it, when it was read
 */
export function recoveryExecutedOnChainIds(
  ceremony: Pick<Ceremony, 'chains'>,
  onChain: readonly RecoveryRequestOnChain[] | null | undefined
): number[] {
  return onChainStates(ceremony, onChain)
    .filter(({ state }) => state === 'executed')
    .map(({ chain }) => chain.chainId);
}

/**
 * The request's networks as the backend reports them once it catches up with the chain: `EXECUTED`
 * where the recovery completed on chain (`recoveryExecutedOnChainIds`), `SKIPPED` where the request
 * is closed on chain (`recoveryClosedOnChainIds`), and every other network as the backend reports it.
 *
 * @param onChain - The request as each network's manager holds it, when it was read
 */
export function recoveryChainsAsOnChain(
  ceremony: Pick<Ceremony, 'chains'>,
  onChain: readonly RecoveryRequestOnChain[] | null | undefined
): CeremonyChain[] {
  return onChainStates(ceremony, onChain).map(({ chain, state }) =>
    state === 'executed'
      ? { ...chain, status: 'EXECUTED' as const }
      : state === 'closed'
        ? { ...chain, status: 'SKIPPED' as const }
        : chain
  );
}

/** What a screen says of the networks `recoveryClosedOnChainIds` finds: "Closed on Base." */
export function recoveryClosedOnText(chainIds: number[], names: (chainIds: number[]) => string): string {
  return `Closed on ${names(chainIds)}.`;
}

/** No network can move any more: nothing left to poll. */
export function isRecoveryRequestSettled(ceremony: Pick<Ceremony, 'chains'>): boolean {
  return ceremony.chains.length > 0 && !ceremony.chains.some((chain) => LIVE_STATUSES.includes(chain.status));
}

/** The endings: a title and one line, each followed by "Start again". */
export type RecoveryRequestEnding = Extract<RecoveryRequestStage, 'cancelled' | 'closed' | 'expired' | 'failed'>;

export const RECOVERY_REQUEST_ENDING_TEXT: Record<RecoveryRequestEnding, { title: string; detail: string }> = {
  cancelled: {
    title: 'Recovery cancelled.',
    detail: 'An owner of this account cancelled the request. Nothing in the account changed.',
  },
  // The backend's SKIPPED on every network says only that the request is not pending any more.
  closed: {
    title: 'This request is no longer open.',
    detail: 'It was cancelled, or it was completed outside this wallet. Check who controls your account.',
  },
  expired: {
    title: 'Request expired.',
    detail: 'It closed before it could finish. Nothing in the account changed.',
  },
  failed: {
    title: 'Recovery didn’t go through.',
    detail: 'Something went wrong on the network. Nothing in the account changed.',
  },
};

/**
 * The networks where the manager itself holds the request, whatever the backend says there:
 * anyone can execute it there once its delay passes.
 */
export function recoveryLiveOnChain(onChain: readonly RecoveryRequestOnChain[] | null | undefined): number[] {
  return (onChain ?? []).filter((entry) => entry.pending === true).map((entry) => entry.chainId);
}

/**
 * An ending as the status screen says it. Where the manager still holds the request on a network,
 * the account can still change there, so the line says the request is open there instead of that
 * nothing changed. `names` turns network ids into a sentence's names.
 */
export function recoveryRequestEndingText(
  stage: RecoveryRequestEnding,
  onChain: readonly RecoveryRequestOnChain[] | null | undefined,
  names: (chainIds: number[]) => string,
  now: Date = new Date()
): { title: string; detail: string } {
  const live = (onChain ?? []).filter((entry) => entry.pending === true);
  if (live.length === 0) return RECOVERY_REQUEST_ENDING_TEXT[stage];

  const due = earliest(live.map((entry) => entry.executeAt));
  const where = `The request is still open on ${names(live.map((entry) => entry.chainId))}${
    due ? `, where it can complete from ${formatRecoveryDueAt(due, now)}` : ''
  }.`;
  const lead = {
    cancelled: 'An owner of this account cancelled the request on some networks.',
    closed: 'It is no longer open on some networks.',
    expired: 'It closed on some networks before it could finish.',
    failed: 'Something went wrong on the network.',
  }[stage];
  return {
    title: stage === 'cancelled' ? 'Not cancelled everywhere.' : 'Recovery didn’t finish.',
    detail: `${lead} ${where}`,
  };
}

/** One network's own status, as its row says it. REQUESTED shows the time left instead. */
export const RECOVERY_REQUEST_NETWORK_TEXT: Record<CeremonyChainStatus, string> = {
  COLLECTING: 'Waiting for approvals',
  QUEUE_BLOCKED: 'On hold',
  NOT_INCLUDED: 'Set up after this request',
  PENDING: 'Starting…',
  REQUESTED: 'Finishing…',
  EXECUTED: 'Recovered',
  CANCELLED: 'Cancelled',
  CANCEL_NOT_DELIVERED: 'Cancel didn’t go through',
  EXPIRED: 'Expired',
  FAILED: 'Didn’t go through',
  SKIPPED: 'Closed',
  DISABLED: 'Paused',
};

/**
 * One network's row: its status, unless the backend reports an ending there while the manager
 * still holds the request, which reads as still open, or the chain is ahead of the backend there
 * (`recoveryNetworkOnChainState`): recovered where the recovery completed on chain, closed where
 * the request was closed on chain.
 */
export function recoveryNetworkText(chain: CeremonyChain, onChain?: RecoveryRequestOnChain): string {
  const ended = chain.status === 'FAILED' || chain.status === 'EXPIRED' || chain.status === 'SKIPPED';
  const state = recoveryNetworkOnChainState(chain, onChain);
  if (state === 'executed') return RECOVERY_REQUEST_NETWORK_TEXT.EXECUTED;
  if (ended && onChain?.pending === true) return 'Still open';
  if (state === 'closed') return RECOVERY_REQUEST_NETWORK_TEXT.SKIPPED;
  return RECOVERY_REQUEST_NETWORK_TEXT[chain.status];
}

/** The networks where recovery is switched off while the request would move there. */
export function recoveryPausedChainIds(ceremony: Pick<Ceremony, 'chains'>): number[] {
  return ceremony.chains.filter((chain) => chain.status === 'DISABLED').map((chain) => chain.chainId);
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * A moment in the reader's own locale: the one formatter every recovery screen's date and time go
 * through. `locale` is for a caller that must pin one; the screens leave it to the reader's.
 */
export function formatRecoveryLocale(date: Date, options: Intl.DateTimeFormatOptions, locale?: string): string {
  return date.toLocaleString(locale, options);
}

const time = (date: Date) => formatRecoveryLocale(date, { hour: 'numeric', minute: '2-digit' });
const weekday = (date: Date) => formatRecoveryLocale(date, { weekday: 'short' });
const dayMonth = (date: Date) => formatRecoveryLocale(date, { day: 'numeric', month: 'short' });

/**
 * A moment as the rows say it, in the reader's locale: "2:48 PM" today, "Thu 2:52 PM" within the
 * week ahead or behind, "Dec 4, 2:52 PM" further out (in American English).
 */
export function formatRecoveryMoment(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (sameDay(date, now)) return time(date);
  if (Math.abs(date.getTime() - now.getTime()) < 6 * DAY) return `${weekday(date)} ${time(date)}`;
  return `${dayMonth(date)}, ${time(date)}`;
}

/** How long a network still waits: "47h 12m left", "12m left"; null once it is due. */
export function formatRecoveryTimeLeft(iso: string, now: Date = new Date()): string | null {
  const left = new Date(iso).getTime() - now.getTime();
  if (left <= 0) return null;
  const hours = Math.floor(left / HOUR);
  const minutes = Math.floor((left % HOUR) / MINUTE);
  return hours > 0 ? `${hours}h ${minutes}m left` : `${Math.max(minutes, 1)}m left`;
}

/** What a screen says for a request's expiry that can't be read: never that it expired. */
export const RECOVERY_EXPIRY_UNREAD_TEXT = 'Couldn’t be checked';

/** Whether a request's expiry reads as a moment. One that doesn't is never taken as expired. */
export function recoveryExpiryKnown(expiry: string): boolean {
  return Number.isFinite(Date.parse(expiry));
}

/**
 * When the request closes, and in how many days: "Thu, Dec 4 · 30 days" in American English;
 * `RECOVERY_EXPIRY_UNREAD_TEXT` for an expiry that can't be read.
 */
export function formatRecoveryOpenUntil(iso: string, now: Date = new Date()): string {
  if (!recoveryExpiryKnown(iso)) return RECOVERY_EXPIRY_UNREAD_TEXT;
  const date = new Date(iso);
  const days = Math.max(0, Math.ceil((date.getTime() - now.getTime()) / DAY));
  const day = formatRecoveryLocale(date, { weekday: 'short', day: 'numeric', month: 'short' });
  return `${day} · ${days === 1 ? '1 day' : `${days} days`}`;
}

/** A date and a time in the reader's own locale: "Thu, Dec 4, 2:52 PM" in American English. */
export function formatRecoveryDateTime(iso: string): string {
  return formatRecoveryLocale(new Date(iso), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** How long until a moment, in the words the rows use: "47h 12m left", "30 days left"; null once it passed. */
function timeLeftHint(iso: string, now: Date): string | null {
  const left = new Date(iso).getTime() - now.getTime();
  if (left <= 0) return null;
  if (left < 3 * DAY) return formatRecoveryTimeLeft(iso, now);
  return `${Math.floor(left / DAY)} days left`;
}

/** A moment ahead, with the time left beside it: "Thu, Dec 4, 2:52 PM (47h 12m left)". */
export function formatRecoveryDueAt(iso: string, now: Date = new Date()): string {
  const left = timeLeftHint(iso, now);
  return left ? `${formatRecoveryDateTime(iso)} (${left})` : formatRecoveryDateTime(iso);
}

/** "Today" or "Yesterday" for a moment that recent, else null. */
function recentDay(date: Date, now: Date): 'Today' | 'Yesterday' | null {
  if (sameDay(date, now)) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return sameDay(date, yesterday) ? 'Yesterday' : null;
}

/**
 * When a request was opened, as a row says it: "Today, 2:36 PM", "Yesterday, 9:02 AM",
 * "Dec 4, 2:36 PM" (in American English). `midSentence` lowers the day word for a row that leads
 * with a verb ("Made today, 2:35 PM").
 */
export function formatRecoveryOpened(
  iso: string,
  { midSentence = false }: { midSentence?: boolean } = {},
  now: Date = new Date()
): string {
  const date = new Date(iso);
  const recent = recentDay(date, now);
  const day = recent ? (midSentence ? recent.toLowerCase() : recent) : dayMonth(date);
  return `${day}, ${time(date)}`;
}

/** The same inside a sentence: "today at 2:36 PM", "yesterday at 9:02 AM", "on Dec 4 at 2:36 PM". */
export function formatRecoveryOpenedAt(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  const recent = recentDay(date, now);
  return `${recent ? recent.toLowerCase() : `on ${dayMonth(date)}`} at ${time(date)}`;
}

/** The earliest of some moments, as ISO 8601; undefined when none is known. */
function earliest(moments: ReadonlyArray<string | null | undefined>): string | undefined {
  return moments.filter((moment): moment is string => !!moment).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
}

// ============================================================================
// The guardian approving and the owner cancelling.
// ============================================================================

/**
 * Why a guardian can't approve a request: the key signed in on this device is none of its
 * guardians, the request no longer collects approvals (enough came in, or it ended), or its
 * guardians could not be read, so nothing can be checked against them yet. Core adds two of its
 * own before any prompt: the request has `expired`, or it is `unverified`, not the one its id
 * names.
 */
export type GuardianApprovalBlock = 'not-guardian' | 'closed' | 'unreadable' | 'expired' | 'unverified';

/**
 * What stops this guardian approving, or null when nothing does. A request held back after enough
 * approvals still takes one: approving again sends it. A key that is not known on this device is
 * not judged here: core refuses it (-32602) before any prompt.
 */
export function guardianApprovalBlock(
  ceremony: Pick<Ceremony, 'chains' | 'guardians'>,
  guardianKey?: Hex
): GuardianApprovalBlock | null {
  const stage = recoveryRequestStage(ceremony);
  const takesApprovals = stage === 'collecting' || stage === 'held';
  if (ceremony.guardians === null) return takesApprovals ? 'unreadable' : 'closed';
  if (
    guardianKey &&
    !ceremony.guardians.some(
      (guardian) =>
        guardian.provider.toLowerCase() === SIGNATURE_RECOVERY_PROVIDER_ADDRESS.toLowerCase() &&
        guardian.commitment.toLowerCase() === guardianKey.toLowerCase()
    )
  ) {
    return 'not-guardian';
  }
  return takesApprovals ? null : 'closed';
}

/**
 * What core's refusal of an approval (-32602, before any prompt) says, as a block: the signer is
 * none of the guardians, the request expired, its guardians' network did not answer, or the
 * ceremony is not the one its id names. Null for any other error, which is no refusal of this
 * guardian: the network, say. A request whose expiry can't be read is never taken as expired: its
 * refusal is null too, and the screen says core refused it in the words for any refusal.
 */
export function guardianApprovalRefusal(error: unknown): GuardianApprovalBlock | null {
  if ((error as { code?: unknown } | null)?.code !== standardErrorCodes.rpc.invalidParams) return null;
  const message = error instanceof Error ? error.message : String((error as { message?: unknown }).message ?? '');
  if (/not a guardian/i.test(message)) return 'not-guardian';
  if (/no valid expiry/i.test(message)) return null;
  if (/expired at/i.test(message)) return 'expired';
  if (/could not be read|did not answer/i.test(message)) return 'unreadable';
  return 'unverified';
}

/**
 * Whether the request may still be sent to a network: its job is queued or in flight, or it is
 * paused or left with a cancel that did not land before it landed there. What core's cancel looks
 * at before the chain's own answer (`recoveryCancelSkip`). Where it landed, the manager's own
 * answer decides.
 */
function mayStillLand(chain: CeremonyChain): boolean {
  return (
    chain.status === 'PENDING' ||
    ((chain.status === 'CANCEL_NOT_DELIVERED' || chain.status === 'DISABLED') && chain.executeAt === null)
  );
}

/**
 * Whether the request can still complete on a network, and from when when that is known: the
 * manager holds it there, or the backend says it is queued, waiting out its delay, or left with a
 * cancel that did not land.
 */
export function recoveryCanComplete(
  chain: CeremonyChain,
  onChain?: RecoveryRequestOnChain
): { canComplete: boolean; executeAt: string | null } {
  if (onChain?.pending === true) return { canComplete: true, executeAt: onChain.executeAt ?? chain.executeAt };
  // Not on chain yet, but its job is queued or in flight, so it may still land.
  const mayLand = chain.status === 'PENDING' || (chain.status === 'CANCEL_NOT_DELIVERED' && chain.executeAt === null);
  if (onChain?.pending === false) return { canComplete: mayLand, executeAt: null };
  const queued =
    mayLand ||
    chain.status === 'REQUESTED' ||
    ((chain.status === 'CANCEL_NOT_DELIVERED' || chain.status === 'DISABLED') && chain.executeAt !== null);
  return { canComplete: queued, executeAt: queued ? chain.executeAt : null };
}

/**
 * Whether a request is for another account than `account`, the one a cancel is signed for. Core
 * refuses such a cancel before it signs (-32602), so a cancel screen says so instead of offering
 * one. False while either is not known.
 */
export function recoveryRequestForAnotherAccount(
  ceremony: Pick<Ceremony, 'account'> | null | undefined,
  account: string | null | undefined
): boolean {
  return !!ceremony && !!account && ceremony.account.toLowerCase() !== account.toLowerCase();
}

/**
 * Whether there is nothing to cancel: the manager holds the request on no network, and no network
 * has it in a state where the backend may still send it (`mayStillLand`). A network where the
 * request landed and core showed the manager holds none since, or where the recovery completed,
 * has nothing left to cancel. A network whose chain could not be read, or whose read could not be
 * shown to be from after the request landed (`pending: null`), is never taken as nothing to cancel.
 */
export function recoveryNothingToCancel(
  ceremony: Pick<Ceremony, 'chains'>,
  onChain: readonly RecoveryRequestOnChain[] | null
): boolean {
  if (!onChain) return false;
  return ceremony.chains.every((chain) => {
    const read = onChain.find((entry) => entry.chainId === chain.chainId);
    return read?.pending === false && !mayStillLand(chain);
  });
}

/**
 * A network after a cancel was relayed:
 * - `cancelled`: the cancel landed there.
 * - `on-its-way`: the cancel is queued or in flight there.
 * - `nothing-there`: no request was left there to cancel.
 * - `went-through`: the recovery executed there.
 * - `not-cancelled`: the cancel ended there without landing; the request may still be open.
 * - `paused`: recovery is switched off there and the cancel waits.
 * - `not-sent`: the cancel was not sent there, for `reason`.
 */
export type RecoveryCancelOutcome =
  | 'cancelled'
  | 'on-its-way'
  | 'nothing-there'
  | 'went-through'
  | 'not-cancelled'
  | 'paused'
  | 'not-sent';

export type RecoveryCancelNetworkOutcome = {
  chainId: number;
  outcome: RecoveryCancelOutcome;
  /** Why the cancel was not sent there, for `not-sent`. */
  reason?: RecoveryCancelSkipReason;
};

/**
 * Each network of a relayed cancel: what core sent where (`RecoveryCancelResult.networks`), the
 * relayer's latest status per network, and the request as the backend last read it, whose
 * `CANCELLED` and `EXECUTED` are the request's own word.
 */
export function recoveryCancelOutcomes(
  networks: readonly RecoveryCancelNetwork[],
  relayed: readonly AdminBatchChain[],
  ceremony: Pick<Ceremony, 'chains'> | null
): RecoveryCancelNetworkOutcome[] {
  return networks.map((network): RecoveryCancelNetworkOutcome => {
    const { chainId } = network;
    const status = ceremony?.chains.find((chain) => chain.chainId === chainId)?.status;
    if (status === 'CANCELLED') return { chainId, outcome: 'cancelled' };
    if (status === 'EXECUTED') return { chainId, outcome: 'went-through' };
    if (network.status === 'skipped') {
      return network.reason === 'nothing-to-cancel'
        ? { chainId, outcome: 'nothing-there' }
        : { chainId, outcome: 'not-sent', reason: network.reason };
    }
    if (status === 'CANCEL_NOT_DELIVERED') return { chainId, outcome: 'not-cancelled' };
    const job = relayed.find((chain) => chain.chainId === chainId);
    switch (job ? recoveryRelayState(job.status) : 'updating') {
      case 'active':
        return { chainId, outcome: 'cancelled' };
      case 'up-to-date':
        return { chainId, outcome: 'nothing-there' };
      case 'failed':
        return { chainId, outcome: 'not-cancelled' };
      case 'paused':
        return { chainId, outcome: 'paused' };
      default:
        return { chainId, outcome: 'on-its-way' };
    }
  });
}

/**
 * The cancel as a whole: `cancelled` only once every network that had the request reads
 * cancelled; `on-its-way` while the rest are still in flight; `not-everywhere` as soon as one
 * network did not, or will not, take it; `nothing` when no network had anything to cancel.
 */
export type RecoveryCancelHeadline = 'cancelled' | 'on-its-way' | 'not-everywhere' | 'nothing';

export function recoveryCancelHeadline(outcomes: readonly RecoveryCancelNetworkOutcome[]): RecoveryCancelHeadline {
  const had = outcomes.filter((network) => network.outcome !== 'nothing-there');
  if (had.length === 0) return 'nothing';
  if (had.every((network) => network.outcome === 'cancelled')) return 'cancelled';
  if (had.every((network) => network.outcome === 'cancelled' || network.outcome === 'on-its-way')) {
    return 'on-its-way';
  }
  return 'not-everywhere';
}

/**
 * The networks a relayed cancel sent now could still reach, after one was relayed: where the last
 * one ended without landing, and where it was not sent because a read did not answer. A network
 * where recovery is paused is none of them: the relay refuses a cancel that names it, so "Cancel
 * again" there would fail the same way.
 */
export function recoveryCancelAgainChainIds(outcomes: readonly RecoveryCancelNetworkOutcome[]): number[] {
  return outcomes
    .filter(
      (network) =>
        network.outcome === 'not-cancelled' || (network.outcome === 'not-sent' && network.reason === 'unreachable')
    )
    .map((network) => network.chainId);
}

/**
 * The networks where the request can only be cancelled with a transaction from the account, after
 * a cancel was relayed: where recovery is paused, so the relay did not or will not take it.
 */
export function recoveryCancelPausedChainIds(outcomes: readonly RecoveryCancelNetworkOutcome[]): number[] {
  return outcomes
    .filter(
      (network) => network.outcome === 'paused' || (network.outcome === 'not-sent' && network.reason === 'switched-off')
    )
    .map((network) => network.chainId);
}

/**
 * Whether a cancel whose answer never arrived went through, from the request read again: every
 * network that had it reads cancelled at the backend, and no network's manager holds it any more.
 * A network whose chain could not be read (`pending: null`) is never taken as cancelled.
 *
 * @param onChain - The request as each network's manager holds it, read with the request
 */
export function recoveryCancelFound(
  ceremony: Pick<Ceremony, 'chains'>,
  onChain: readonly RecoveryRequestOnChain[]
): boolean {
  const reached = ceremony.chains.filter((chain) => chain.status !== 'NOT_INCLUDED');
  return (
    reached.length > 0 &&
    reached.every((chain) => chain.status === 'CANCELLED') &&
    reached.every((chain) => onChain.find((entry) => entry.chainId === chain.chainId)?.pending === false) &&
    onChain.every((entry) => entry.pending === false)
  );
}

/**
 * What a cancel found to have gone through answers the app with, as a relayed cancel would: every
 * network of the request, `cancel-requested` where it reads cancelled, else left out with nothing
 * to cancel there. Nothing is known of the relayed batch, so it names none.
 */
export function recoveryCancelFoundResult(ceremony: Pick<Ceremony, 'chains'>): RecoveryCancelResult {
  return {
    door: 'relay',
    chains: [],
    networks: ceremony.chains.map(
      (chain): RecoveryCancelNetwork =>
        chain.status === 'CANCELLED'
          ? { chainId: chain.chainId, status: 'cancel-requested' }
          : { chainId: chain.chainId, status: 'skipped', reason: 'nothing-to-cancel' }
    ),
  };
}

/**
 * What a cancel sent as a transaction on one network answers the app with, when no relayed cancel
 * answered it yet: the networks as the screen last showed them, with that one `cancel-requested`.
 *
 * @param shown - Every network as the screen last showed it (the review's), in its order
 */
export function recoveryNetworkCancelResult(
  shown: readonly RecoveryCancelNetwork[],
  chainId: number
): RecoveryCancelResult {
  const networks = shown.map(
    (network): RecoveryCancelNetwork =>
      network.chainId === chainId ? { chainId, status: 'cancel-requested' } : network
  );
  return {
    door: 'relay',
    chains: [],
    networks: networks.some((network) => network.chainId === chainId)
      ? networks
      : [...networks, { chainId, status: 'cancel-requested' }],
  };
}

/**
 * Where a cancel sent as a transaction on one network (`Account.cancelRecoveryOnNetwork`) left the
 * request there:
 * - `done`: the transaction landed and the manager there no longer holds the request.
 * - `still-open`: the transaction landed, but the manager there still holds the request.
 * - `unchecked`: the transaction landed, but the manager there couldn't be read again.
 * - `reverted`: the transaction reverted (`RecoveryNetworkCancelError`); the request is as it was.
 * - `failed`: it failed some other way: before anything was sent, or with no result back.
 * - `completed`: the request's new passkey is an owner of the account there: the recovery already
 *   completed there, whatever the transaction did.
 */
export type RecoveryNetworkCancelOutcome = 'done' | 'still-open' | 'unchecked' | 'reverted' | 'failed' | 'completed';

/** Whether an error is core's `RecoveryNetworkCancelError`, from this copy of core or another. */
function isNetworkCancelReverted(error: unknown): boolean {
  const fields = error as { name?: unknown; data?: { name?: unknown } } | null;
  return fields?.name === 'RecoveryNetworkCancelError' || fields?.data?.name === 'RecoveryNetworkCancelError';
}

/**
 * The outcome of a cancel sent as a transaction on one network, from what
 * `Account.cancelRecoveryOnNetwork` answered (`gone`) or threw, and whether the request's new
 * passkey is now an owner of the account there (`recoveryNewPasskeyIsOwner`; null when that is not
 * known).
 */
export function recoveryNetworkCancelOutcome(
  sent: { gone: boolean | null } | { error: unknown },
  newPasskeyIsOwner: boolean | null
): RecoveryNetworkCancelOutcome {
  if (newPasskeyIsOwner === true) return 'completed';
  if ('error' in sent) return isNetworkCancelReverted(sent.error) ? 'reverted' : 'failed';
  if (sent.gone === true) return 'done';
  return sent.gone === false ? 'still-open' : 'unchecked';
}

/**
 * Whether the request's new passkey (its `subject`) is an owner of the account on the network
 * `account` is on, from the owners read there; null when they could not be read.
 */
export async function recoveryNewPasskeyIsOwner(
  account: { listOwners: () => Promise<AccountOwner[]> },
  subject: Hex
): Promise<boolean | null> {
  try {
    const owners = await account.listOwners();
    return owners.some((owner) => owner.ownerBytes.toLowerCase() === subject.toLowerCase());
  } catch {
    return null;
  }
}

/**
 * Whether the screen offers to send a cancel as a transaction on the network again: it may not have
 * stopped the request there.
 */
export function recoveryNetworkCancelRetryable(outcome: RecoveryNetworkCancelOutcome): boolean {
  return outcome !== 'done' && outcome !== 'completed';
}

/**
 * What a cancel sent as a transaction on one network came to, as its line says it. `name` is the
 * network's name.
 */
export function recoveryNetworkCancelText(outcome: RecoveryNetworkCancelOutcome, name: string): string {
  switch (outcome) {
    case 'done':
      return `Cancelled on ${name}. The request can no longer complete there.`;
    case 'completed':
      return `The recovery already completed on ${name}. Its new passkey is an owner of this account there.`;
    case 'still-open':
      return `The transaction went through, but the request is still open on ${name}. Try again to cancel it there.`;
    case 'unchecked':
      return `The transaction went through, but we couldn’t check ${name} afterwards, so the request may still be open there. Try again to cancel it there.`;
    case 'reverted':
      return `The cancel didn’t go through on ${name}. The request is still open there. Try again to cancel it there.`;
    case 'failed':
      return `The cancel may not have gone through on ${name}.`;
  }
}

/**
 * The soonest a request could take effect, as the cancel screen says it: the earliest time a
 * network or the backend already knows for a request it holds (the manager's own `executeAt` where
 * it holds the request, whatever the backend says there, and the backend's for a request waiting
 * out its delay, left with a cancel that did not land, or paused after it was queued). With none
 * known, the wait counted from now once the request is queued or held somewhere, else from what is
 * still missing ("2 days after the next approval"). Without the request's threshold and approvals,
 * the wait can't be counted.
 *
 * @param onChain - The request as each network's manager holds it, when it was read
 */
export function formatRecoveryCouldFinish(
  ceremony: Pick<Ceremony, 'chains' | 'collected' | 'threshold'>,
  delay: number | null,
  now: Date = new Date(),
  onChain?: readonly RecoveryRequestOnChain[] | null
): string {
  const held = (onChain ?? []).filter((entry) => entry.pending === true);
  // A network closed or completed on chain is waiting out nothing, whatever the backend still reports there.
  const open = recoveryChainsAsOnChain(ceremony, onChain);
  const due = earliest([
    ...held.map((entry) => entry.executeAt),
    ...open
      .filter(
        (chain) =>
          chain.status === 'REQUESTED' || chain.status === 'CANCEL_NOT_DELIVERED' || chain.status === 'DISABLED'
      )
      .map((chain) => chain.executeAt),
  ]);
  if (due) return formatRecoveryMoment(due, now);
  if (ceremony.threshold === null || ceremony.collected === null) return RECOVERY_DETAILS_UNREAD_TEXT;
  if (delay === null) return 'Not set';

  // Queued on a network, or held by its manager: the wait runs from now, not from an approval.
  const pending =
    held.length > 0 ||
    open.some(
      (chain) => chain.status === 'PENDING' || chain.status === 'REQUESTED' || chain.status === 'CANCEL_NOT_DELIVERED'
    );
  const missing = Math.max(ceremony.threshold - ceremony.collected, 1);
  const after = missing === 1 ? 'the next approval' : `${missing} more approvals`;
  if (delay === 0) return pending ? 'Any moment now' : `Right after ${after}`;
  const wait = formatRecoveryDelay(delay);
  return pending ? `${wait} from now` : `${wait} after ${after}`;
}

// ============================================================================
// The owner's warning where they sign in.
// ============================================================================

/**
 * One of the account's open requests, as the warning reads it: the list entry, the request as the
 * manager holds it on each network, the networks where a manager may hold it that could not be
 * read (`uncheckedChainIds`, as core's `readRecoveryRequests` gives them; absent when there are
 * none), and the approvals so far when the request is still collecting them (null when they were
 * not read).
 */
export type PendingRecovery = CeremonyListEntry & {
  onChain: RecoveryRequestOnChain[];
  uncheckedChainIds?: number[];
  threshold: number | null;
  collected: number | null;
};

/**
 * What the owner's warning says about one request, most pressing first. Each network reads as the
 * backend reports it once it catches up with the chain (`recoveryChainsAsOnChain`): one where the
 * recovery completed on chain reads as executed, which the warning says nothing of, as for any
 * executed network, and one where the request is closed on chain reads as closed.
 * - `cancel-failed`: an owner's cancel ended on a network without landing; the request is open there.
 * - `reported-closed`: the manager on a network holds the request while the backend reports it
 *   closed there (failed, cancelled, skipped, not included, expired) or does not list it there:
 *   anyone can complete it once its wait ends.
 * - `waiting`: enough guardians approved and the request waits out its delay on a network, or the
 *   manager holds it there whatever the backend says.
 * - `held`: enough guardians approved, but a daily limit held it back.
 * - `collecting`: guardians are still approving.
 * - `paused`: recovery is switched off where the request would move.
 * - `unchecked`: a network where a manager may hold the request could not be read, with none of
 *   the above: it counts as open until it can be checked.
 * - `open`: listed as open with none of the above.
 */
export type RecoveryWarningStage =
  | 'cancel-failed'
  | 'reported-closed'
  | 'waiting'
  | 'held'
  | 'collecting'
  | 'paused'
  | 'unchecked'
  | 'open';

/**
 * The networks whose manager holds the request while the backend reports it closed there, or does
 * not list it there at all.
 */
export function recoveryReportedClosedChainIds(request: Pick<PendingRecovery, 'chains' | 'onChain'>): number[] {
  return recoveryLiveOnChain(request.onChain).filter((chainId) => {
    const status = request.chains.find((chain) => chain.chainId === chainId)?.status;
    return status === undefined || !LIVE_STATUSES.includes(status);
  });
}

export function recoveryWarningStage(
  request: Pick<PendingRecovery, 'chains' | 'onChain' | 'uncheckedChainIds'>
): RecoveryWarningStage {
  const chains = recoveryChainsAsOnChain(request, request.onChain);
  const has = (status: CeremonyChainStatus) => chains.some((chain) => chain.status === status);
  if (has('CANCEL_NOT_DELIVERED')) return 'cancel-failed';
  if (recoveryReportedClosedChainIds(request).length > 0) return 'reported-closed';
  const approved =
    has('PENDING') ||
    has('REQUESTED') ||
    chains.some((chain) => chain.status === 'DISABLED' && chain.executeAt !== null) ||
    recoveryLiveOnChain(request.onChain).length > 0;
  if (approved) return 'waiting';
  if (has('QUEUE_BLOCKED')) return 'held';
  // A network closed or completed on chain was reached, so the approvals were enough: none are asked for.
  const reached =
    recoveryClosedOnChainIds(request, request.onChain).length > 0 ||
    recoveryExecutedOnChainIds(request, request.onChain).length > 0;
  if (has('COLLECTING') && !reached) return 'collecting';
  if (has('DISABLED')) return 'paused';
  if ((request.uncheckedChainIds ?? []).length > 0) return 'unchecked';
  return 'open';
}

/** The soonest the request can complete on any network, when that is known. */
export function recoveryWarningDueAt(request: Pick<PendingRecovery, 'chains' | 'onChain'>): string | undefined {
  return earliest([
    ...request.onChain.filter((entry) => entry.pending === true).map((entry) => entry.executeAt),
    ...recoveryChainsAsOnChain(request, request.onChain)
      .filter((chain) => ['REQUESTED', 'CANCEL_NOT_DELIVERED', 'DISABLED'].includes(chain.status))
      .map((chain) => chain.executeAt),
  ]);
}

const WARNING_ORDER: readonly RecoveryWarningStage[] = [
  'cancel-failed',
  'reported-closed',
  'waiting',
  'held',
  'collecting',
  'paused',
  'unchecked',
  'open',
];

/**
 * The requests in the order the warning takes them: the one that can complete soonest first, then
 * by stage, the newest first among the rest.
 */
export function sortRecoveryWarnings<
  T extends Pick<PendingRecovery, 'chains' | 'onChain' | 'uncheckedChainIds' | 'createdAt'>,
>(requests: readonly T[]): T[] {
  const due = (request: T) => {
    const at = recoveryWarningDueAt(request);
    return at === undefined ? Number.POSITIVE_INFINITY : Date.parse(at);
  };
  const rank = (request: T) => WARNING_ORDER.indexOf(recoveryWarningStage(request));
  return [...requests].sort(
    (a, b) => due(a) - due(b) || rank(a) - rank(b) || Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
}

/** When a held request can complete, inside a sentence: "on Thu, Dec 4, 2:52 PM (…)", "at any moment". */
function completesWhen(due: string | undefined, now: Date): string {
  if (!due) return 'once its waiting period ends';
  return Date.parse(due) <= now.getTime() ? 'at any moment' : `on ${formatRecoveryDueAt(due, now)}`;
}

/**
 * Whether the warning's line for this request already tells the owner to cancel it, so the
 * warning adds no "If this wasn't you, cancel it now." after it.
 */
export function recoveryWarningSaysCancel(request: Pick<PendingRecovery, 'chains' | 'onChain'>): boolean {
  return recoveryWarningStage(request) === 'reported-closed';
}

/**
 * The warning's line for one request, before "If this wasn't you, cancel it now." unless
 * `recoveryWarningSaysCancel`. Whatever the stage, the line names the networks it couldn't check
 * where the request may still be open (`uncheckedChainIds`). `names` turns network ids into a
 * sentence's names.
 */
export function recoveryWarningText(
  request: PendingRecovery,
  names: (chainIds: number[]) => string,
  now: Date = new Date()
): string {
  const unchecked = request.uncheckedChainIds ?? [];
  const uncheckedLine =
    unchecked.length > 0 ? ` We couldn’t check ${names(unchecked)}, so it may still be open there.` : '';
  const stage = recoveryWarningStage(request);
  switch (stage) {
    case 'cancel-failed': {
      const undelivered = recoveryChainsAsOnChain(request, request.onChain).filter(
        (chain) => chain.status === 'CANCEL_NOT_DELIVERED'
      );
      return `A cancel didn’t go through on ${names(undelivered.map((chain) => chain.chainId))}. The request is still open there.${uncheckedLine}`;
    }
    case 'reported-closed': {
      const where = recoveryReportedClosedChainIds(request);
      const due = earliest(
        request.onChain.filter((entry) => where.includes(entry.chainId)).map((entry) => entry.executeAt)
      );
      return `A recovery request is still open on ${names(where)} although it was reported as closed. It can complete ${completesWhen(due, now)}.${uncheckedLine} Cancel it now.`;
    }
    case 'waiting': {
      const when = completesWhen(recoveryWarningDueAt(request), now);
      return `Your guardians approved a request to add a new passkey. It completes ${when} unless you cancel it.${uncheckedLine}`;
    }
    case 'held':
      return `Your guardians approved a request to add a new passkey. A daily limit is holding it for now, and it goes ahead if a guardian approves again later today.${uncheckedLine}`;
    case 'collecting': {
      const missing =
        request.threshold !== null && request.collected !== null
          ? Math.max(request.threshold - request.collected, 1)
          : null;
      return `Someone asked to add a new passkey to this account. ${
        missing === null
          ? 'It still needs guardian approvals.'
          : `It needs ${missing} more guardian ${missing === 1 ? 'approval' : 'approvals'}.`
      }${uncheckedLine}`;
    }
    case 'paused':
      return `Someone asked to add a new passkey to this account. Recovery is paused on ${names(
        recoveryPausedChainIds({ chains: recoveryChainsAsOnChain(request, request.onChain) })
      )}, so the request can’t move there until recovery is back on.${uncheckedLine}`;
    case 'unchecked':
    case 'open':
      return `Someone asked to add a new passkey to this account.${uncheckedLine}`;
  }
}
