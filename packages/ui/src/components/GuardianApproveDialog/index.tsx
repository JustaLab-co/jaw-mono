'use client';

import { useState } from 'react';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { ShellDialog } from '../ShellDialog';
import { ProcessingScreen } from '../ProcessingScreen';
import { DialogAppHeader } from '../DialogAppHeader';
import { AppAvatar } from '../AppAvatar';
import { RecoveryNotice } from '../RecoveryDialog/Sections';
import { RecoveryScreen } from '../RecoveryStartDialog/RecoveryScreen';
import { RecoveryErrorNotice } from '../RecoveryErrorNotice';
import { useReverseIdentity } from '../../hooks/useReverseIdentity';
import {
  GuardianApproved,
  GuardianBlockNotice,
  GuardianChecks,
  GuardianHeldNotice,
  GuardianRequestCode,
  GuardianRequestFacts,
  OpenRequestsNotice,
  useRecoveryName,
} from './GuardianApproval';
import type { GuardianApproveDialogProps } from './types';

/**
 * A guardian approving a recovery request from inside an app: the app's own dialog in
 * App-Specific mode, the keys popup in Cross-Platform. The app can't vouch for the request, so the
 * screen asks the guardian to compare its code with the owner and to confirm two things themselves
 * before Approve turns on, and shows the approval count only once they signed.
 *
 * What is signed is the request this screen shows: Approve hands core the object on screen, which
 * the hook checked against its id before it was shown.
 */
export const GuardianApproveDialog = ({
  open,
  onOpenChange,
  origin,
  appName,
  appLogoUrl,
  mainnetRpcUrl,
  ceremony,
  failed,
  readFailure,
  problem,
  openRequests,
  guardian,
  block,
  onApprove,
  isApproving,
  approval,
  error,
  failure,
  onCancel,
  onDone,
}: GuardianApproveDialogProps) => {
  const [contacted, setContacted] = useState(false);
  const [calm, setCalm] = useState(false);

  const shown = problem ? null : ceremony;
  const { name: owner } = useRecoveryName(shown?.account, mainnetRpcUrl);
  const guardianIdentity = useReverseIdentity(guardian, 1, mainnetRpcUrl);
  // A failure on screen offers its own next step; Approve waits until it is cleared.
  const canApprove = !!shown && !block && contacted && calm && !isApproving && !failure;

  const renderLoad = () => {
    if (problem === 'not-found') {
      return (
        <RecoveryNotice tone="destructive" title="This request doesn’t exist or is no longer available">
          Check the link you were sent. Nothing was approved.
        </RecoveryNotice>
      );
    }
    if (problem === 'unverified') {
      return (
        <RecoveryNotice tone="destructive" title="This request couldn’t be verified">
          What came back for it isn’t the request its link names. Don’t approve it.
        </RecoveryNotice>
      );
    }
    // The reads stopped for good: why, in place of a promise to try again.
    if (readFailure) return <RecoveryErrorNotice failure={readFailure} />;
    if (failed) {
      return (
        <RecoveryNotice tone="destructive" title="This request couldn’t be loaded">
          Check your connection. This screen tries again on its own.
        </RecoveryNotice>
      );
    }
    return (
      <div className="flex min-h-[200px] items-center justify-center">
        <Spinner className="size-5" />
      </div>
    );
  };

  const renderReview = () => (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-none px-6 pt-6">
        <DialogAppHeader appName={appName} appLogoUrl={appLogoUrl} origin={origin} />
        {shown && <h2 className="text-foreground text-title-xl mt-4">{`Approve a new passkey for ${owner}`}</h2>}
      </div>

      <RecoveryScreen
        className="pt-4"
        footer={
          block || problem ? (
            <Button
              onClick={onCancel}
              className="rounded-box text-button h-11 w-full font-semibold focus-visible:ring-1"
            >
              Close
            </Button>
          ) : (
            <div className="flex flex-col gap-2">
              {/* The boxes can sit below the fold, so say why Approve is off. */}
              {shown && !(contacted && calm) && (
                <p className="text-muted-foreground text-body-sm text-center">Tick both boxes above to approve.</p>
              )}
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  onClick={onCancel}
                  disabled={isApproving}
                  className="rounded-box text-button h-11 flex-[44] font-semibold focus-visible:ring-1"
                >
                  Cancel
                </Button>
                <Button
                  onClick={() => shown && onApprove(shown)}
                  disabled={!canApprove}
                  className="rounded-box text-button h-11 flex-[56] font-semibold focus-visible:ring-1"
                >
                  Approve
                </Button>
              </div>
            </div>
          )
        }
      >
        {!shown ? (
          renderLoad()
        ) : (
          <>
            <p className="text-muted-foreground text-body">
              Someone asked to add a new passkey to {owner}. As their guardian, you can approve it.
            </p>

            {/* First, before the facts: approving the wrong one of two open requests is the mistake to stop. */}
            {!block && openRequests && (
              <OpenRequestsNotice requests={openRequests} requestId={shown.requestId} owner={owner} />
            )}

            <GuardianRequestFacts ceremony={shown} guardian={guardian} mainnetRpcUrl={mainnetRpcUrl} />

            {block ? (
              <GuardianBlockNotice block={block} ceremony={shown} owner={owner} />
            ) : (
              <>
                <GuardianHeldNotice ceremony={shown} />
                <GuardianRequestCode requestId={shown.requestId} owner={owner} />
                <RecoveryNotice tone="warning" title="This app can’t vouch for the request">
                  Only {owner} can. Contact them yourself before you approve.
                </RecoveryNotice>
                <GuardianChecks
                  owner={owner}
                  contacted={contacted}
                  calm={calm}
                  onContactedChange={setContacted}
                  onCalmChange={setCalm}
                  disabled={isApproving}
                />
              </>
            )}

            {failure && <RecoveryErrorNotice failure={failure} />}
            {error && !failure && (
              <div className="bg-destructive/10 rounded-box p-3">
                <p className="text-destructive dark:text-negative text-body">{error}</p>
              </div>
            )}
          </>
        )}
      </RecoveryScreen>
    </div>
  );

  return (
    <ShellDialog
      open={open}
      onOpenChange={onOpenChange}
      dismissable={!isApproving}
      onClose={approval ? onDone : onCancel}
      contentClassName="min-h-[510px]"
    >
      {isApproving ? (
        <ProcessingScreen
          seedAddress={guardian}
          avatarUrl={guardianIdentity.avatar}
          appAvatar={<AppAvatar appName={appName} appLogoUrl={appLogoUrl} />}
          title="Approving recovery"
          subtitle="Confirm with your passkey"
        />
      ) : approval && ceremony ? (
        <GuardianApproved
          ceremony={ceremony}
          approval={approval}
          guardian={guardian}
          mainnetRpcUrl={mainnetRpcUrl}
          onDone={onDone}
        />
      ) : (
        renderReview()
      )}
    </ShellDialog>
  );
};

export * from './GuardianApproval';
export * from './types';
