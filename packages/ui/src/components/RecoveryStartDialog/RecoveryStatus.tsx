'use client';

import type { ReactNode } from 'react';
import { Check, Clock } from 'lucide-react';
import type { Ceremony, CeremonyChain, CeremonyGuardian, RecoveryRequestOnChain } from '@jaw.id/core';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { CopyButton } from '../CopyButton';
import { SuccessCheck } from '../SuccessCheck';
import {
  Badge,
  GuardianIdentity,
  NetworkIcon,
  RecoveryNotice,
  SectionHeading,
  UnrecognizedMethodIdentity,
  chainName,
  chainNames,
} from '../RecoveryDialog/Sections';
import { cn } from '../../lib/utils';
import { getDisplayAddress } from '../../utils';
import { useChainIcons } from '../../hooks/useChainIcons';
import { useReverseIdentity } from '../../hooks/useReverseIdentity';
import type { RecoveryRequestProblem } from '../../hooks/useRecoveryRequest';
import {
  ceremonyDetailsKnown,
  formatRecoveryDueAt,
  formatRecoveryMoment,
  formatRecoveryOpenUntil,
  formatRecoveryTimeLeft,
  recoveryApproveLink,
  recoveryChainsAsOnChain,
  recoveryClosedOnChainIds,
  recoveryClosedOnText,
  recoveryCodeOf,
  recoveryExpiryKnown,
  recoveryNetworkText,
  recoveryPausedChainIds,
  recoveryRequestEndingText,
  recoveryRequestStage,
} from '../../utils/recoveryRequest';
import { RecoveryScreen, RecoveryScreenTitle } from './RecoveryScreen';
import { RecoveryErrorNotice, type RecoveryFailureView } from '../RecoveryErrorNotice';

/** Names on these screens are read on mainnet: a recovery is account-level, on every network. */
const NAME_CHAIN_ID = 1;

export interface RecoveryStatusProps {
  /** The request as the backend holds it (`useRecoveryRequest`); null until the first read lands. */
  ceremony: Ceremony | null;
  /**
   * The request as the manager holds it on each network (`useRecoveryRequest` with `onChain`). A
   * network the backend reports as ended while the manager still holds the request reads as open.
   */
  onChain?: RecoveryRequestOnChain[] | null;
  /** The last read failed. */
  failed?: boolean;
  /** The request can't be shown: the backend has none by this id, or what came back is not it. */
  problem?: RecoveryRequestProblem | null;
  /**
   * The page guardians open; the request id is appended as a path segment. The link is shown in
   * the form the browser normalizes it to, with its host on the line above. Absent, or a page core's
   * `isRecoveryApproveUrl` refuses, the screen asks the user to get the link from the app instead.
   */
  approveUrl?: string;
  apiKey?: string;
  mainnetRpcUrl: string;
  /** Why the last action on this screen failed (signing in with the new passkey, say). */
  error?: string;
  /** The last action's failure, in `recoveryErrorCopy`'s words, with the one action it allows. */
  failure?: RecoveryFailureView | null;
  /**
   * The last read of the request failed for good (the read is not tried again): in
   * `recoveryErrorCopy`'s words. The last request read stays on screen above it.
   */
  readFailure?: RecoveryFailureView | null;
  /** Done (or "Done for now") while the request is open. */
  onDone: () => void;
  /** "Start again" after an ending. Absent, an ending offers Done. */
  onStartAgain?: () => void;
  /** "Open my account" once the recovery executed: sign in with the new passkey. */
  onOpenAccount: () => void;
  isOpeningAccount?: boolean;
  /**
   * Shown on the completion screen once the new passkey signed in here: the offer to remove the
   * old passkey. Absent, the screen says the old passkey still works in a sentence.
   */
  oldPasskey?: ReactNode;
  /** "Continue" once the new passkey signed in here, in place of "Open my account". */
  onContinue?: () => void;
  /**
   * The network the new passkey signs in on. When the request executed on other networks but not
   * on this one, the screen names the networks the passkey works on and offers no way in: signing
   * in here would be refused again.
   */
  chainId?: number;
}

/**
 * Where a recovery request stands, for the user recovering: one view over the request, whatever
 * stage it is at. Collecting, or on hold after enough approvals: the guardians, the link to send
 * them and when it closes. Waiting: the approvals and each network's time left. Paused: the
 * networks where recovery is switched off. Executed: the networks and the way in. Cancelled,
 * expired or failed: a plain ending. A network shows its own status whatever the others do, as the
 * backend reports it once it catches up with the chain (`recoveryChainsAsOnChain`): a network where
 * the request's new passkey is already an owner reads as recovered, and one where the request is
 * closed on chain reads as closed, which an ending names ("Closed on Base."). A network that could
 * not be checked keeps the backend's status.
 * Guardians that could not be read are never shown as an empty list.
 */
export function RecoveryStatus({
  ceremony,
  onChain,
  failed,
  problem,
  approveUrl,
  apiKey,
  mainnetRpcUrl,
  error,
  failure,
  readFailure,
  onDone,
  onStartAgain,
  onOpenAccount,
  isOpeningAccount = false,
  oldPasskey,
  onContinue,
  chainId,
}: RecoveryStatusProps) {
  const identity = useReverseIdentity(ceremony?.account, NAME_CHAIN_ID, mainnetRpcUrl);

  const errorLine = (
    <>
      {/* The last read failed: what is on screen is where the request stood at the read before. */}
      {ceremony && failed && !readFailure && (
        <p className="text-muted-foreground text-body-sm">
          Couldn’t refresh. This is where it stood at the last check. This screen tries again on its own.
        </p>
      )}
      {readFailure && <RecoveryErrorNotice failure={readFailure} />}
      {failure && <RecoveryErrorNotice failure={failure} />}
      {error && !failure && (
        <div className="bg-destructive/10 rounded-box p-3">
          <p className="text-destructive dark:text-negative text-body">{error}</p>
        </div>
      )}
    </>
  );

  const doneButton = (label: string) => (
    <Button onClick={onDone} className="rounded-box text-button h-11 w-full font-semibold focus-visible:ring-1">
      {label}
    </Button>
  );

  const stage = ceremony ? recoveryRequestStage(ceremony, onChain) : 'unknown';
  // Each network as the backend reports it once it catches up with the chain.
  const chains = ceremony ? recoveryChainsAsOnChain(ceremony, onChain) : [];
  if (!ceremony || problem || stage === 'unknown') {
    return (
      <RecoveryScreen footer={doneButton('Done')}>
        {problem === 'not-found' ? (
          <RecoveryNotice tone="destructive" title="This request doesn’t exist or is no longer available">
            Start a new request if you still need a new passkey.
          </RecoveryNotice>
        ) : problem === 'unverified' ? (
          <RecoveryNotice tone="destructive" title="This request couldn’t be verified">
            What came back for it isn’t the request you started, so it isn’t shown.
          </RecoveryNotice>
        ) : ceremony ? (
          <RecoveryNotice tone="destructive" title="This request couldn’t be loaded">
            No network is listed for it yet. This screen tries again on its own.
          </RecoveryNotice>
        ) : readFailure ? null : failed ? (
          <RecoveryNotice tone="destructive" title="This request couldn’t be loaded">
            Check your connection. This screen tries again on its own.
          </RecoveryNotice>
        ) : (
          <div className="flex min-h-[200px] items-center justify-center">
            <Spinner className="size-5" />
          </div>
        )}
        {errorLine}
      </RecoveryScreen>
    );
  }

  const name = identity.name ?? getDisplayAddress(undefined, ceremony.account);
  const known = ceremonyDetailsKnown(ceremony);
  // The guardians and the count come from one network; while it doesn't answer, none are shown.
  const unread = (
    <RecoveryNotice tone="warning" title="Your guardians couldn’t be loaded">
      {`${chainName(ceremony.configChainId)} didn’t answer. This screen tries again on its own.`}
    </RecoveryNotice>
  );

  if (stage === 'collecting' || stage === 'held') {
    const link = approveUrl ? recoveryApproveLink(approveUrl, ceremony.requestId) : null;
    const code = recoveryCodeOf(ceremony.requestId);
    return (
      <RecoveryScreen
        footer={
          <>
            {doneButton('Done for now')}
            <p className="text-muted-foreground text-body-sm text-center">
              Sign in with your new passkey any time to check on it.
            </p>
          </>
        }
      >
        <div>
          {stage === 'held' ? (
            <>
              <AccountPill>{`${name} · recovery on hold`}</AccountPill>
              <RecoveryScreenTitle title="On hold.">
                Enough guardians approved, but a daily limit held the request back. Ask any one of them to open the link
                below and approve again later today. That sends it on.
              </RecoveryScreenTitle>
            </>
          ) : (
            <>
              <AccountPill>{`${name} · recovery started`}</AccountPill>
              <RecoveryScreenTitle title="Ask your guardians.">
                {link
                  ? 'Call or message each one yourself and send them the link below.'
                  : 'Call or message each one yourself.'}
                {known && ` Any ${ceremony.threshold} of ${ceremony.guardians.length} can approve.`}
              </RecoveryScreenTitle>
            </>
          )}
        </div>

        {known ? (
          <GuardianRows
            label={`Guardians · ${ceremony.collected} of ${ceremony.threshold} approved`}
            guardians={ceremony.guardians}
            mainnetRpcUrl={mainnetRpcUrl}
            pending={<Badge tone="muted">Waiting</Badge>}
          />
        ) : (
          unread
        )}

        {link ? (
          <div className="flex flex-col gap-2">
            <SectionHeading label="Link for your guardians" />
            <p className="text-muted-foreground text-body-sm min-w-0">
              This link opens a page on{' '}
              <span className="text-foreground break-all font-mono font-medium">{link.host}</span>.
            </p>
            <div className="border-border rounded-box flex min-w-0 items-center gap-2 border p-1 pl-3">
              <span className="text-secondary-foreground text-body-xs min-w-0 flex-1 truncate font-mono">
                {link.href}
              </span>
              <CopyButton
                value={link.href}
                size={13}
                label="Copy link"
                className="bg-secondary text-foreground hover:bg-secondary/80 rounded-chip text-button h-11 gap-1.5 px-3"
              >
                Copy
              </CopyButton>
            </div>
          </div>
        ) : (
          <RecoveryNotice tone="info">Ask the app for the link to send your guardians.</RecoveryNotice>
        )}

        {code && (
          <p className="text-foreground text-body-sm border-border rounded-box border p-3">
            Your request code: <span className="font-mono font-semibold tracking-wide">{code}</span>. Your guardians
            will see the same code. Read it to them when they contact you.
          </p>
        )}

        <RecoveryNotice tone="info">
          Ask each guardian to contact you before they approve, on a number or account you already used with them.
        </RecoveryNotice>

        <div className="text-body-sm flex justify-between gap-3 px-3">
          <span className="text-muted-foreground">Open until</span>
          <span className="text-foreground font-medium">{formatRecoveryOpenUntil(ceremony.expiry)}</span>
        </div>
        {errorLine}
      </RecoveryScreen>
    );
  }

  if (stage === 'waiting') {
    // Where an owner's cancel did not land, the relayer never finishes the request on its own.
    const undelivered = chains.filter((chain) => chain.status === 'CANCEL_NOT_DELIVERED').map((chain) => chain.chainId);
    return (
      <RecoveryScreen
        footer={
          <>
            {doneButton('Done')}
            <p className="text-muted-foreground text-body-sm text-center">
              You’ll see this whenever you sign in with your new passkey until it finishes.
            </p>
          </>
        }
      >
        <div>
          <AccountPill>{`${name} · recovery in progress`}</AccountPill>
          <RecoveryScreenTitle title="Waiting period.">
            {undelivered.length === 0
              ? 'Your guardians approved. Recovery finishes on its own when the wait ends on each network.'
              : `Your guardians approved. It doesn’t finish on its own on ${chainNames(undelivered)}, where an owner of the account tried to cancel it.`}
          </RecoveryScreenTitle>
        </div>

        {known ? (
          <GuardianRows
            label={`Approvals · ${ceremony.collected} of ${ceremony.threshold}`}
            guardians={ceremony.guardians}
            mainnetRpcUrl={mainnetRpcUrl}
            pending={<span className="text-muted-foreground text-body-sm flex-none">Not needed</span>}
            dimPending
          />
        ) : (
          unread
        )}

        <div className="flex flex-col gap-2">
          <SectionHeading label="Networks" />
          <CeremonyNetworks chains={chains} onChain={onChain} apiKey={apiKey} />
        </div>

        <RecoveryNotice tone="info" icon={Clock}>
          Nothing left for you to do. Your old passkey can still cancel this until then. That’s what the wait is for.
        </RecoveryNotice>
        {errorLine}
      </RecoveryScreen>
    );
  }

  if (stage === 'paused') {
    // A request already on a network waits for no expiry there: only one still to go out does.
    const landed = chains.some((chain) => chain.status === 'DISABLED' && chain.executeAt !== null);
    return (
      <RecoveryScreen footer={doneButton('Done')}>
        <div>
          <AccountPill>{`${name} · recovery paused`}</AccountPill>
          <RecoveryScreenTitle title="Paused.">
            {`Recovery is paused on ${chainNames(recoveryPausedChainIds({ chains }))}. It picks up again there once it’s switched back on.${
              landed
                ? ''
                : recoveryExpiryKnown(ceremony.expiry)
                  ? ` If it stays paused, the request expires on ${formatRecoveryDueAt(ceremony.expiry)}.`
                  : ' We couldn’t check when the request expires if it stays paused.'
            } Nothing for you to do now.`}
          </RecoveryScreenTitle>
        </div>

        <div className="flex flex-col gap-2">
          <SectionHeading label="Networks" />
          <CeremonyNetworks chains={chains} onChain={onChain} apiKey={apiKey} />
        </div>
        {errorLine}
      </RecoveryScreen>
    );
  }

  const executed = chains.filter((chain) => chain.status === 'EXECUTED').map((chain) => chain.chainId);
  const worksOn = (
    <RecoveryNotice tone="warning" title="Works on these networks only">
      {`Your new passkey works where the recovery went through: ${chainNames(executed)}.`}
    </RecoveryNotice>
  );
  if (stage === 'recovered' && chainId !== undefined && !executed.includes(chainId)) {
    return (
      <RecoveryScreen className="pt-10" footer={doneButton('Done')}>
        <RecoveryScreenTitle title="Recovered on other networks.">
          Your new passkey now controls {name} on {chainNames(executed)}. This app uses {chainName(chainId)}.
        </RecoveryScreenTitle>
        <CeremonyNetworks chains={chains.filter((chain) => chain.status === 'EXECUTED')} apiKey={apiKey} />
        {worksOn}
        {errorLine}
      </RecoveryScreen>
    );
  }

  if (stage === 'recovered') {
    return (
      <RecoveryScreen
        className="pt-10"
        footer={
          oldPasskey && onContinue ? (
            <Button
              onClick={onContinue}
              className="rounded-box text-button h-11 w-full font-semibold focus-visible:ring-1"
            >
              Continue
            </Button>
          ) : (
            <Button
              onClick={onOpenAccount}
              disabled={isOpeningAccount}
              className="rounded-box text-button h-11 w-full font-semibold focus-visible:ring-1"
            >
              {isOpeningAccount && <Spinner className="size-4" />}
              Open my account
            </Button>
          )
        }
      >
        <SuccessCheck size={48} />
        <RecoveryScreenTitle title="You’re back in.">
          Your new passkey now controls {name}. Nothing in the account moved.
          {!oldPasskey && ' Your old passkey still works too. If someone else may have it, remove it.'}
        </RecoveryScreenTitle>
        <CeremonyNetworks chains={chains} onChain={onChain} apiKey={apiKey} />
        {worksOn}
        {oldPasskey}
        {errorLine}
      </RecoveryScreen>
    );
  }

  const ending = recoveryRequestEndingText(stage, onChain, chainNames);
  // A network where the request landed and is closed on chain, while the backend still reports it open.
  const closedOn = recoveryClosedOnChainIds(ceremony, onChain);
  return (
    <RecoveryScreen
      footer={
        onStartAgain ? (
          <Button
            onClick={onStartAgain}
            className="rounded-box text-button h-11 w-full font-semibold focus-visible:ring-1"
          >
            Start again
          </Button>
        ) : (
          doneButton('Done')
        )
      }
    >
      <RecoveryScreenTitle title={ending.title}>
        {closedOn.length > 0 ? `${recoveryClosedOnText(closedOn, chainNames)} ${ending.detail}` : ending.detail}
      </RecoveryScreenTitle>
      {errorLine}
    </RecoveryScreen>
  );
}

/** The account and the request's stage, above the title. */
function AccountPill({ children }: { children: string }) {
  return (
    <div className="mb-3 flex pr-8">
      <Badge tone="muted" className="min-w-0 truncate">
        {children}
      </Badge>
    </div>
  );
}

/** The guardians, each with its approval time, or what it shows while it has not approved. */
function GuardianRows({
  label,
  guardians,
  mainnetRpcUrl,
  pending,
  dimPending,
}: {
  label: string;
  guardians: CeremonyGuardian[];
  mainnetRpcUrl: string;
  /** Shown in place of the approval time while a guardian has not approved. */
  pending: ReactNode;
  /** A guardian whose approval is no longer needed: shown faded. */
  dimPending?: boolean;
}) {
  return (
    <div className="flex flex-col gap-2">
      <SectionHeading label={label} />
      <div className="border-border rounded-box overflow-hidden border">
        {guardians.map((guardian) => (
          <div
            key={guardian.recoveryId}
            className={cn(
              'border-border/40 flex min-h-12 items-center gap-2 border-t px-3 py-2 first:border-t-0',
              dimPending && !guardian.approvedAt && 'opacity-60'
            )}
          >
            {guardian.recognized ? (
              <GuardianIdentity
                commitment={guardian.commitment}
                chainId={NAME_CHAIN_ID}
                mainnetRpcUrl={mainnetRpcUrl}
              />
            ) : (
              <UnrecognizedMethodIdentity provider={guardian.provider} />
            )}
            {guardian.approvedAt ? (
              <span className="text-success text-body-sm flex flex-none items-center gap-1 font-semibold">
                <Check className="size-3.5" strokeWidth={2.5} aria-hidden />
                <span className="sr-only">Approved </span>
                {formatRecoveryMoment(guardian.approvedAt)}
              </span>
            ) : (
              pending
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Each network the request reaches, with its own status (`recoveryChainsAsOnChain`). */
function CeremonyNetworks({
  chains,
  onChain,
  apiKey,
}: {
  chains: CeremonyChain[];
  onChain?: RecoveryRequestOnChain[] | null;
  apiKey?: string;
}) {
  const icons = useChainIcons(apiKey);

  return (
    <div className="border-border rounded-box overflow-hidden border">
      {chains.map((chain) => (
        <div
          key={chain.chainId}
          className="border-border/40 flex min-h-11 items-center justify-between gap-3 border-t px-3 py-2 first:border-t-0"
        >
          <span className="flex min-w-0 items-center gap-2">
            <NetworkIcon icon={icons[chain.chainId]} />
            <span className="text-foreground text-body-sm font-medium">{chainName(chain.chainId)}</span>
          </span>
          <CeremonyNetworkState chain={chain} onChain={onChain?.find((entry) => entry.chainId === chain.chainId)} />
        </div>
      ))}
    </div>
  );
}

function CeremonyNetworkState({ chain, onChain }: { chain: CeremonyChain; onChain?: RecoveryRequestOnChain }) {
  // A network closed or completed on chain comes as SKIPPED or EXECUTED (`recoveryChainsAsOnChain`),
  // with no time left.
  const left = chain.status === 'REQUESTED' && chain.executeAt ? formatRecoveryTimeLeft(chain.executeAt) : null;
  if (left && chain.executeAt) {
    return (
      <span className="flex flex-none flex-col items-end gap-0.5">
        <span className="text-foreground text-body-sm font-semibold">{left}</span>
        <span className="text-muted-foreground text-body-xs">{formatRecoveryMoment(chain.executeAt)}</span>
      </span>
    );
  }

  const text = recoveryNetworkText(chain, onChain);
  const moving = chain.status === 'PENDING' || chain.status === 'REQUESTED';
  const stillOpen = onChain?.pending === true;
  const ended = !stillOpen && (chain.status === 'CANCELLED' || chain.status === 'EXPIRED' || chain.status === 'FAILED');
  return (
    <span
      className={cn(
        'text-body-sm flex flex-none items-center gap-1.5 font-medium',
        chain.status === 'EXECUTED' && 'text-success font-semibold',
        ended && 'text-destructive dark:text-negative',
        // Neither landed nor ended: waiting, on hold, paused, left out of the request, or with a
        // cancel that did not land.
        chain.status !== 'EXECUTED' && !ended && 'text-muted-foreground'
      )}
    >
      {moving && <Spinner className="size-3.5" />}
      {chain.status === 'EXECUTED' && <Check className="size-3.5" strokeWidth={2.5} aria-hidden />}
      {text}
    </span>
  );
}
