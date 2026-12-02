'use client';

import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, KeyRound } from 'lucide-react';
import { size, type Hex } from 'viem';
import type { Account, AccountOwner } from '@jaw.id/core';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { RecoveryNotice, explorerTxUrl, passkeyFingerprint } from '../RecoveryDialog/Sections';
import { cn } from '../../lib/utils';
import { isPasskeyCancel } from '../../utils/passkeyCancel';

/** The offer, as the completion and setup screens say it. */
export const REMOVE_OLD_PASSKEY_TEXT = 'Your old passkey still works. If someone else may have it, remove it.';

/**
 * The passkeys that can be offered for removal: owners of kind `other` with a 64-byte key. The
 * passkey this account signs with is its `signer` and is never one of them, nor are the
 * permissions manager, the recovery manager or an address owner.
 */
export function removablePasskeys(owners: readonly AccountOwner[]): AccountOwner[] {
  return owners.filter((owner) => owner.kind === 'other' && size(owner.ownerBytes) === 64);
}

export interface RemoveOldPasskeyProps {
  /** The account signed in on this device: its owners are read, and the removal is sent from it. */
  account: Pick<Account, 'listOwners' | 'removeOwner'>;
  /** The network the owners are read on and the removal is sent to. */
  chainId: number;
  networkName: string;
  /** The app's paymaster pays the removal's network fee. */
  sponsored?: boolean;
  /** A removal is being signed or sent, or its confirm step is open: the host keeps the screen up meanwhile. */
  onBusyChange?: (busy: boolean) => void;
}

type Step =
  | { kind: 'offer' }
  | { kind: 'confirm'; ownerBytes: Hex; note?: string }
  | { kind: 'removing'; ownerBytes: Hex }
  | { kind: 'removed'; ownerBytes: Hex; txHash: Hex }
  | { kind: 'failed'; ownerBytes: Hex; message: string };

/**
 * After a recovery, the lost passkey is still an owner of the account. This offers to remove it,
 * and nothing more: it reads the account's owners on the network, offers the other passkeys, and
 * removes one only after a confirm step that names it by fingerprint and says what the removal
 * is. Nothing is ever removed without that confirm.
 *
 * Renders nothing while the owners are read, or when the account has no passkey but the one in
 * use. When the owners could not be read it says so, with a retry.
 */
export function RemoveOldPasskey({ account, chainId, networkName, sponsored, onBusyChange }: RemoveOldPasskeyProps) {
  const [candidates, setCandidates] = useState<AccountOwner[] | null>(null);
  // The owners could not be read: whether an old passkey is left is not known, and the screen
  // says so with a retry rather than offering nothing.
  const [unread, setUnread] = useState(false);
  const [step, setStep] = useState<Step>({ kind: 'offer' });
  const [round, setRound] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setCandidates(null);
    setUnread(false);
    account
      .listOwners()
      .then((owners) => {
        if (!cancelled) setCandidates(removablePasskeys(owners));
      })
      .catch((error) => {
        console.error('Could not read the account’s owners:', error);
        if (!cancelled) setUnread(true);
      });
    return () => {
      cancelled = true;
    };
  }, [account, round]);

  const busy = step.kind === 'confirm' || step.kind === 'removing';
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  const remove = useCallback(
    async (ownerBytes: Hex) => {
      setStep({ kind: 'removing', ownerBytes });
      try {
        const txHash = await account.removeOwner(ownerBytes);
        setStep({ kind: 'removed', ownerBytes, txHash });
      } catch (error) {
        if (isPasskeyCancel(error)) {
          setStep({ kind: 'confirm', ownerBytes, note: 'Nothing was removed.' });
          return;
        }
        console.error('Removing the old passkey failed:', error);
        setStep({ kind: 'failed', ownerBytes, message: `It couldn’t be removed on ${networkName}. Try again.` });
      }
    },
    [account, networkName]
  );

  if (unread) {
    return (
      <RecoveryNotice
        tone="warning"
        title="Your other passkeys couldn’t be checked"
        action={
          <Button
            variant="secondary"
            onClick={() => setRound((value) => value + 1)}
            className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
          >
            Try again
          </Button>
        }
      >
        {`${networkName} didn’t answer, so it isn’t known whether an old passkey still works there. Nothing was changed.`}
      </RecoveryNotice>
    );
  }

  if (!candidates || (candidates.length === 0 && step.kind === 'offer')) return null;

  if (step.kind === 'offer') {
    return (
      <RecoveryNotice
        tone="info"
        icon={KeyRound}
        action={
          <Button
            variant="secondary"
            onClick={() => setStep({ kind: 'confirm', ownerBytes: candidates[0].ownerBytes })}
            className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
          >
            Remove old passkey
          </Button>
        }
      >
        {REMOVE_OLD_PASSKEY_TEXT}
      </RecoveryNotice>
    );
  }

  if (step.kind === 'removed') {
    const txUrl = explorerTxUrl(chainId, step.txHash);
    return (
      <RecoveryNotice
        tone="info"
        title={`Old passkey removed on ${networkName}`}
        action={
          <Button
            variant="secondary"
            onClick={() => {
              setStep({ kind: 'offer' });
              setRound((value) => value + 1);
            }}
            className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
          >
            Done
          </Button>
        }
      >
        {`${passkeyFingerprint(step.ownerBytes)} can no longer sign for this account on ${networkName}.`}
        {txUrl && (
          <a
            href={txUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="text-foreground ml-1 inline-flex items-center gap-1 underline underline-offset-2"
          >
            View transaction
            <ExternalLink aria-hidden className="size-3" />
          </a>
        )}
      </RecoveryNotice>
    );
  }

  if (step.kind === 'failed') {
    return (
      <RecoveryNotice
        tone="destructive"
        title="The passkey wasn’t removed"
        action={
          <Button
            variant="secondary"
            onClick={() => setStep({ kind: 'confirm', ownerBytes: step.ownerBytes })}
            className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
          >
            Back
          </Button>
        }
      >
        {step.message}
      </RecoveryNotice>
    );
  }

  const removing = step.kind === 'removing';
  return (
    <div className="border-destructive/40 rounded-box flex flex-col gap-3 border p-3" role="group">
      <p className="text-foreground text-body-sm font-semibold">Remove an old passkey?</p>
      <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Passkey to remove">
        {candidates.map((owner) => {
          const chosen = owner.ownerBytes.toLowerCase() === step.ownerBytes.toLowerCase();
          return (
            <button
              key={owner.ownerBytes}
              type="button"
              role="radio"
              aria-checked={chosen}
              disabled={removing}
              onClick={() => setStep({ kind: 'confirm', ownerBytes: owner.ownerBytes })}
              className={cn(
                'rounded-box border-border text-body-sm flex min-h-11 items-center gap-2 border px-3 py-2 text-left',
                chosen && 'border-foreground'
              )}
            >
              <KeyRound aria-hidden className="text-muted-foreground size-4 flex-none" />
              <span className="text-foreground font-medium">Passkey</span>
              <span className="text-muted-foreground font-mono">{passkeyFingerprint(owner.ownerBytes)}</span>
            </button>
          );
        })}
      </div>
      <ul className="text-muted-foreground text-body-sm flex list-disc flex-col gap-1 pl-5">
        <li>
          {sponsored
            ? `This is a transaction on ${networkName}. Its network fee is paid by this app.`
            : `This is a transaction on ${networkName} with a network fee.`}
        </li>
        <li>{`It only applies on ${networkName}. Repeat it on each network the account uses.`}</li>
        <li>It can’t be undone.</li>
      </ul>
      {step.kind === 'confirm' && step.note && <p className="text-muted-foreground text-body-sm">{step.note}</p>}
      <div className="flex gap-2">
        <Button
          variant="secondary"
          onClick={() => setStep({ kind: 'offer' })}
          disabled={removing}
          className="rounded-box text-button h-11 flex-[44] font-semibold focus-visible:ring-1"
        >
          Back
        </Button>
        <Button
          variant="destructive"
          onClick={() => void remove(step.ownerBytes)}
          disabled={removing}
          className="rounded-box text-button h-11 flex-[56] font-semibold focus-visible:ring-1"
        >
          {removing && <Spinner className="size-4" />}
          {removing ? 'Removing…' : 'Remove passkey'}
        </Button>
      </div>
    </div>
  );
}
