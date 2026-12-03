'use client';

import type { ReactNode } from 'react';
import { minimumRecoveryDelay, type Ceremony, type CeremonyApproval, type CeremonyListEntry } from '@jaw.id/core';
import type { Address, Hex } from 'viem';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { AccountAvatar } from '../AccountAvatar';
import { SuccessCheck } from '../SuccessCheck';
import { RecoveryFact, RecoveryNotice, chainName, chainNames } from '../RecoveryDialog/Sections';
import { RecoveryScreen, RecoveryScreenTitle } from '../RecoveryStartDialog/RecoveryScreen';
import { getDisplayAddress } from '../../utils';
import { useReverseIdentity } from '../../hooks/useReverseIdentity';
import { formatRecoveryDelay } from '../../utils/recoverySetup';
import {
  RECOVERY_DETAILS_UNREAD_TEXT,
  RECOVERY_EXPIRY_UNREAD_TEXT,
  RECOVERY_REQUEST_ENDING_TEXT,
  ceremonyDetailsKnown,
  formatRecoveryDueAt,
  formatRecoveryOpened,
  recoveryCodeOf,
  recoveryExpiryKnown,
  recoveryPausedChainIds,
  recoveryRequestStage,
  type GuardianApprovalBlock,
} from '../../utils/recoveryRequest';

// ============================================================================
// The guardian's approval, in pieces: the app's dialog (GuardianApproveDialog) and keys' guardian
// page put them together with their own header and buttons. Names are read on mainnet: a
// recovery is account-level, on every network.
// ============================================================================

const NAME_CHAIN_ID = 1;

/** A name as the guardian knows it: the address's reverse name, else its short address. */
export function useRecoveryName(address: Address | undefined, mainnetRpcUrl: string) {
  const identity = useReverseIdentity(address, NAME_CHAIN_ID, mainnetRpcUrl);
  return { name: identity.name ?? (address ? getDisplayAddress(undefined, address) : ''), avatar: identity.avatar };
}

/**
 * The wait a request runs once enough guardians approve, as the rows say it: "48h". Null when
 * none is set, or when the guardians could not be read.
 */
export function ceremonyWait(ceremony: Pick<Ceremony, 'guardians' | 'threshold'>): string | null {
  if (ceremony.guardians === null || ceremony.threshold === null) return null;
  const delay = minimumRecoveryDelay(ceremony.guardians, ceremony.threshold);
  return delay === null ? null : formatRecoveryDelay(delay);
}

/** The networks a request reaches: every network it lists except one set up after it went out. */
export function ceremonyNetworkIds(ceremony: Pick<Ceremony, 'chains'>): number[] {
  return ceremony.chains.filter((chain) => chain.status !== 'NOT_INCLUDED').map((chain) => chain.chainId);
}

/** Who approves, by name, with a small avatar: the "Approving as" and "Approved as" rows. */
function GuardianValue({ address, mainnetRpcUrl }: { address: Address; mainnetRpcUrl: string }) {
  const { name, avatar } = useRecoveryName(address, mainnetRpcUrl);
  return (
    <span className="flex min-w-0 items-center justify-end gap-1.5">
      <AccountAvatar seed={address} avatarUrl={avatar} size={16} className="rounded-xs size-4 flex-none" />
      <span className="truncate">{name}</span>
    </span>
  );
}

/**
 * What the guardian is approving: the account, when its new passkey was made, the wait before it
 * works, until when the approval can be given, and who approves when the guardian is signed in.
 */
export function GuardianRequestFacts({
  ceremony,
  guardian,
  mainnetRpcUrl,
}: {
  ceremony: Ceremony;
  /** The signed-in guardian: adds "Approving as". */
  guardian?: Address;
  mainnetRpcUrl: string;
}) {
  const account = useReverseIdentity(ceremony.account, NAME_CHAIN_ID, mainnetRpcUrl);
  const short = getDisplayAddress(undefined, ceremony.account);
  const wait = ceremonyWait(ceremony);

  return (
    <div className="border-border rounded-box overflow-hidden border">
      <RecoveryFact label="Account">
        <span className="flex min-w-0 items-center justify-end gap-2">
          <AccountAvatar
            seed={ceremony.account}
            avatarUrl={account.avatar}
            size={20}
            className="rounded-xs size-5 flex-none"
          />
          <span className="flex min-w-0 flex-col items-end gap-0.5">
            <span className="max-w-full truncate">{account.name ?? short}</span>
            {account.name && <span className="text-muted-foreground text-code font-mono font-normal">{short}</span>}
          </span>
        </span>
      </RecoveryFact>
      <RecoveryFact label="New passkey">{`Made ${formatRecoveryOpened(ceremony.createdAt, { midSentence: true })}`}</RecoveryFact>
      <RecoveryFact label="Waiting period">
        {!ceremonyDetailsKnown(ceremony)
          ? RECOVERY_DETAILS_UNREAD_TEXT
          : wait === null
            ? 'Not set'
            : `${wait} before it works`}
      </RecoveryFact>
      <RecoveryFact label="Approval valid until">
        {recoveryExpiryKnown(ceremony.expiry) ? formatRecoveryDueAt(ceremony.expiry) : RECOVERY_EXPIRY_UNREAD_TEXT}
      </RecoveryFact>
      {guardian && (
        <RecoveryFact label="Approving as">
          <GuardianValue address={guardian} mainnetRpcUrl={mainnetRpcUrl} />
        </RecoveryFact>
      )}
    </div>
  );
}

/**
 * The request's code, which the recovering user sees on their own screen: the guardian approves
 * only when the person who contacted them reads the same one.
 */
export function GuardianRequestCode({ requestId, owner }: { requestId: Hex; owner: string }) {
  const code = recoveryCodeOf(requestId);
  if (!code) return null;
  return (
    <p className="text-foreground text-body-sm border-border rounded-box border p-3">
      Request code: <span className="font-mono font-semibold tracking-wide">{code}</span>. Approve only if {owner} reads
      you this same code, on a call or in person.
    </p>
  );
}

/** One checkbox row, the whole row its label. */
function CheckRow({
  checked,
  onChange,
  disabled,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <label className="border-border rounded-box flex min-h-11 cursor-pointer items-start gap-2.5 border p-3">
      <Checkbox
        checked={checked}
        onCheckedChange={(value) => onChange(value === true)}
        disabled={disabled}
        className="mt-0.5"
      />
      <span className="text-foreground text-body-sm">{children}</span>
    </label>
  );
}

/**
 * The two things a guardian confirms before approving: they reached the owner themselves, on a
 * channel they already had, and nobody is pushing them. Approve stays off until both are ticked.
 */
export function GuardianChecks({
  owner,
  contacted,
  calm,
  onContactedChange,
  onCalmChange,
  disabled,
}: {
  /** The account's name, as the guardian knows it. */
  owner: string;
  contacted: boolean;
  calm: boolean;
  onContactedChange: (checked: boolean) => void;
  onCalmChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <>
      <CheckRow checked={contacted} onChange={onContactedChange} disabled={disabled}>
        I contacted {owner} myself, on a number or account I already had, and they confirmed they started this.
      </CheckRow>
      <CheckRow checked={calm} onChange={onCalmChange} disabled={disabled}>
        No one is rushing me. If anything feels off, I won’t approve.
      </CheckRow>
    </>
  );
}

/**
 * Why this guardian can't approve: none of the request's guardians, its guardians could not be
 * read yet, it expired, it isn't the request its link names, recovery is paused where it would
 * move, or the request moved on.
 */
export function GuardianBlockNotice({
  block,
  ceremony,
  owner,
}: {
  block: GuardianApprovalBlock;
  ceremony: Pick<Ceremony, 'chains' | 'configChainId' | 'expiry'>;
  owner: string;
}) {
  if (block === 'not-guardian') {
    return (
      <RecoveryNotice tone="destructive" title={`This account isn’t a guardian of ${owner}`}>
        Only the guardians {owner} chose can approve it.
      </RecoveryNotice>
    );
  }

  if (block === 'unreadable') {
    return (
      <RecoveryNotice tone="warning" title="This request’s guardians couldn’t be loaded">
        {`${chainName(ceremony.configChainId)} didn’t answer, so you can’t approve until they load. This screen tries again on its own.`}
      </RecoveryNotice>
    );
  }

  if (block === 'expired') {
    return (
      <RecoveryNotice tone="info" title="This request has expired">
        It can no longer be approved. If {owner} still needs a new passkey, they start a new request.
      </RecoveryNotice>
    );
  }

  if (block === 'unverified') {
    return (
      <RecoveryNotice tone="destructive" title="This request couldn’t be verified">
        What came back for it isn’t the request its link names. Don’t approve it.
      </RecoveryNotice>
    );
  }

  const stage = recoveryRequestStage(ceremony);
  if (stage === 'paused') {
    const paused = recoveryPausedChainIds(ceremony);
    const landed = ceremony.chains.some((chain) => chain.status === 'DISABLED' && chain.executeAt !== null);
    return (
      <RecoveryNotice tone="info" title="This request is paused">
        {`Recovery is paused on ${chainNames(paused)}. It picks up again there once it’s switched back on.${
          landed || !recoveryExpiryKnown(ceremony.expiry)
            ? ''
            : ` If it stays paused, the request expires on ${formatRecoveryDueAt(ceremony.expiry)}.`
        }`}
      </RecoveryNotice>
    );
  }
  const detail =
    stage === 'waiting'
      ? 'Enough guardians already approved it. Nothing left for you to do.'
      : stage === 'recovered'
        ? 'The recovery already went through. Nothing left for you to do.'
        : stage === 'closed'
          ? RECOVERY_REQUEST_ENDING_TEXT.closed.title
          : stage === 'cancelled' || stage === 'expired' || stage === 'failed'
            ? RECOVERY_REQUEST_ENDING_TEXT[stage].detail
            : null;
  return (
    <RecoveryNotice tone="info" title="This request can’t be approved any more">
      {detail}
    </RecoveryNotice>
  );
}

/**
 * A request held back after enough approvals: any guardian approving again sends it, so the
 * guardian is told why Approve is still offered. Nothing for any other request.
 */
export function GuardianHeldNotice({ ceremony }: { ceremony: Pick<Ceremony, 'chains'> }) {
  if (recoveryRequestStage(ceremony) !== 'held') return null;
  return (
    <RecoveryNotice tone="info" title="This request is on hold">
      Enough guardians approved, but a daily limit held it back. Approving again sends it on, even if you already
      approved. If the limit still holds, try again later today.
    </RecoveryNotice>
  );
}

/**
 * More than one request is open for the account: say how many, when each was opened and each
 * one's code, so the guardian approves only the one whose code the owner reads them. Someone else
 * may have opened one alongside.
 */
export function OpenRequestsNotice({
  requests,
  requestId,
  owner,
}: {
  /** The account's requests that can still complete, newest first. */
  requests: Pick<CeremonyListEntry, 'requestId' | 'createdAt'>[];
  /** The request on screen. */
  requestId: Hex;
  owner: string;
}) {
  if (requests.length < 2) return null;
  return (
    <RecoveryNotice tone="warning" title={`${requests.length} recovery requests are open for this account`}>
      {requests.map((request) => (
        <span key={request.requestId} className="block">
          {request.requestId.toLowerCase() === requestId.toLowerCase() ? 'This one' : 'Another'}: opened{' '}
          {formatRecoveryOpened(request.createdAt, { midSentence: true })}, code{' '}
          <span className="font-mono">{recoveryCodeOf(request.requestId) ?? 'unknown'}</span>
        </span>
      ))}
      <span className="mt-1 block">
        Only one of them can be the real one. Approve only the request whose code {owner} reads you.
      </span>
    </RecoveryNotice>
  );
}

/**
 * After the guardian signed: who approved, the count so far, the networks the approval counts on,
 * and what happens next. The count shows only now, once this approval is in.
 */
export function GuardianApproved({
  ceremony,
  approval,
  guardian,
  mainnetRpcUrl,
  onDone,
}: {
  ceremony: Ceremony;
  approval: CeremonyApproval;
  /** The guardian who approved. */
  guardian?: Address;
  mainnetRpcUrl: string;
  /** Done. Absent on a full page, which has nothing to close: the screen has no footer. */
  onDone?: () => void;
}) {
  const { name: owner } = useRecoveryName(ceremony.account, mainnetRpcUrl);
  // Unknown while the request's guardians can't be read: the sentence then names no wait.
  const delay = ceremonyDetailsKnown(ceremony)
    ? (minimumRecoveryDelay(ceremony.guardians, ceremony.threshold) ?? 0)
    : null;
  const reached = approval.queued || approval.collected >= approval.threshold;
  const networks = ceremonyNetworkIds(ceremony);
  const waits =
    delay === null
      ? 'the request waits on the networks listed before it can complete'
      : delay === 0
        ? 'the request can complete on the networks listed with no wait'
        : `the request waits ${formatRecoveryDelay(delay)} on the networks listed`;
  const cancelLine =
    delay === 0 ? `${owner} has no time to cancel it.` : `${owner} can cancel it during that wait if they see it.`;

  return (
    <RecoveryScreen
      className="pt-10"
      footer={
        onDone && (
          <Button onClick={onDone} className="rounded-box text-button h-11 w-full font-semibold focus-visible:ring-1">
            Done
          </Button>
        )
      }
    >
      <SuccessCheck size={48} />
      <RecoveryScreenTitle title="You approved.">Your approval counts on the networks listed.</RecoveryScreenTitle>

      <div className="border-border rounded-box mt-2 overflow-hidden border">
        {guardian && (
          <RecoveryFact label="Approved as">
            <GuardianValue address={guardian} mainnetRpcUrl={mainnetRpcUrl} />
          </RecoveryFact>
        )}
        <RecoveryFact label="Approvals">{`${approval.collected} of ${approval.threshold}`}</RecoveryFact>
        <RecoveryFact label="Networks">{chainNames(networks)}</RecoveryFact>
      </div>

      <RecoveryNotice tone="info" title="What happens now">
        {reached
          ? `Enough guardians approved, so ${waits}.`
          : `Once ${approval.threshold} guardians approve, ${waits}.`}{' '}
        {cancelLine}
      </RecoveryNotice>
    </RecoveryScreen>
  );
}
