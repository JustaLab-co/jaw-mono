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
  /**
   * The key a recovery added to the account, when the screen knows it (after a sign-in with a
   * recovered passkey): a candidate with this key is marked as the passkey added by the recovery.
   */
  recoveredKey?: Hex;
  /**
   * How the offer reads: after a recovery, the sentence that the old passkey still works; on the
   * setup screen, a quiet "Manage passkeys" link.
   */
  variant?: 'after-recovery' | 'setup';
}

type Step =
  | { kind: 'offer' }
  /** `ownerBytes` is null until the user picks one: nothing is chosen for them among several. */
  | { kind: 'confirm'; ownerBytes: Hex | null; note?: string }
  | { kind: 'removing'; ownerBytes: Hex }
  /** `txHash` is null when the passkey was found already gone: no transaction of this screen removed it. */
  | { kind: 'removed'; ownerBytes: Hex; txHash: Hex | null }
  | { kind: 'failed'; ownerBytes: Hex }
  /** The removal was sent and succeeded, but no read afterwards answered. `checking` while it is read again. */
  | { kind: 'unconfirmed'; ownerBytes: Hex; txHash: Hex | null; checking: boolean };

/** The name core gives an error, from this copy of core or another, on the error or in its `data`. */
function coreErrorName(error: unknown): unknown {
  const fields = error as { name?: unknown; data?: { name?: unknown } } | null;
  return fields?.data?.name ?? fields?.name;
}

/** The transaction core's `OwnerRemovalUnconfirmedError` carries, when it carries one. */
function sentTransaction(error: unknown): Hex | null {
  const fields = error as { transactionHash?: unknown; data?: { transactionHash?: unknown } } | null;
  const hash = fields?.transactionHash ?? fields?.data?.transactionHash;
  return typeof hash === 'string' && hash.startsWith('0x') ? (hash as Hex) : null;
}

/**
 * After a recovery, the lost passkey is still an owner of the account. This offers to remove it,
 * and nothing more: it reads the account's owners on the network, offers the other passkeys, and
 * removes one only after a confirm step that names it by fingerprint and says what the removal
 * is. Nothing is ever removed without that confirm. The removal reads as done once core says the
 * owner is gone (`removeOwner` resolves only then), or that it is no longer an owner
 * (`OwnerNotListedError`).
 *
 * A removal that ends any other way has one of two outcomes. Core says it was sent but couldn't
 * confirm it (`OwnerRemovalUnconfirmedError`): the screen says so, and "Check again" reads the
 * owners again and never sends anything; once the passkey is gone it reads as done. Any other
 * failure says the old passkey still works, and "Try again" goes back to the confirm step, since
 * it sends a new transaction. Each of these has a way to close it.
 *
 * Renders nothing while the owners are read, or when the account has no passkey but the one in
 * use. When the owners could not be read it says so, with a retry.
 */
export function RemoveOldPasskey({
  account,
  chainId,
  networkName,
  sponsored,
  onBusyChange,
  recoveredKey,
  variant = 'after-recovery',
}: RemoveOldPasskeyProps) {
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
        const name = coreErrorName(error);
        if (name === 'OwnerNotListedError') {
          setStep({ kind: 'removed', ownerBytes, txHash: null });
          return;
        }
        if (name === 'OwnerRemovalUnconfirmedError') {
          console.error('The old passkey’s removal was sent but could not be confirmed:', error);
          setStep({ kind: 'unconfirmed', ownerBytes, txHash: sentTransaction(error), checking: false });
          return;
        }
        console.error('Removing the old passkey failed:', error);
        setStep({ kind: 'failed', ownerBytes });
      }
    },
    [account]
  );

  // Reads the owners again, and nothing else: the removal is already on the network.
  const checkAgain = useCallback(
    async (unconfirmed: Extract<Step, { kind: 'unconfirmed' }>) => {
      setStep({ ...unconfirmed, checking: true });
      let gone = false;
      try {
        const owners = await account.listOwners();
        gone = !owners.some((owner) => owner.ownerBytes.toLowerCase() === unconfirmed.ownerBytes.toLowerCase());
      } catch (error) {
        console.error('Could not read the account’s owners:', error);
      }
      setStep(
        gone
          ? { kind: 'removed', ownerBytes: unconfirmed.ownerBytes, txHash: unconfirmed.txHash }
          : { ...unconfirmed, checking: false }
      );
    },
    [account]
  );

  // Back to the offer, with the owners read again: what it offers is what the network holds now.
  const close = useCallback(() => {
    setStep({ kind: 'offer' });
    setRound((value) => value + 1);
  }, []);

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
    // One candidate is the only one there is to remove; among several, the user picks.
    const choose = () =>
      setStep({ kind: 'confirm', ownerBytes: candidates.length === 1 ? candidates[0].ownerBytes : null });
    if (variant === 'setup') {
      return (
        <button
          type="button"
          onClick={choose}
          className="text-muted-foreground text-body-sm self-start underline underline-offset-2"
        >
          Manage passkeys
        </button>
      );
    }
    return (
      <RecoveryNotice
        tone="info"
        icon={KeyRound}
        action={
          <Button
            variant="secondary"
            onClick={choose}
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
    const txUrl = step.txHash ? explorerTxUrl(chainId, step.txHash) : null;
    return (
      <RecoveryNotice
        tone="info"
        title={`Old passkey removed on ${networkName}`}
        action={
          <Button
            variant="secondary"
            onClick={close}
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
          <div className="flex gap-2">
            <Button
              variant="secondary"
              // A new removal is a new transaction with its own fee: it goes through the confirm step.
              onClick={() => setStep({ kind: 'confirm', ownerBytes: step.ownerBytes })}
              className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
            >
              Try again
            </Button>
            <Button
              variant="ghost"
              onClick={close}
              className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
            >
              Close
            </Button>
          </div>
        }
      >
        {`The old passkey couldn’t be removed. It still works on ${networkName}. Try again.`}
      </RecoveryNotice>
    );
  }

  if (step.kind === 'unconfirmed') {
    return (
      <RecoveryNotice
        tone="warning"
        title="Removal sent"
        action={
          <div className="flex gap-2">
            <Button
              variant="secondary"
              onClick={() => void checkAgain(step)}
              disabled={step.checking}
              className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
            >
              {step.checking && <Spinner className="size-4" />}
              Check again
            </Button>
            <Button
              variant="ghost"
              onClick={close}
              disabled={step.checking}
              className="rounded-box text-button h-11 px-4 font-semibold focus-visible:ring-1"
            >
              Close
            </Button>
          </div>
        }
      >
        The removal was sent, but we couldn’t confirm it yet. Check again.
      </RecoveryNotice>
    );
  }

  const removing = step.kind === 'removing';
  const picked = step.ownerBytes;
  return (
    <div className="border-destructive/40 rounded-box flex flex-col gap-3 border p-3" role="group">
      <p className="text-foreground text-body-sm font-semibold">Remove an old passkey?</p>
      {candidates.length > 1 && picked === null && (
        <p className="text-muted-foreground text-body-sm">Pick the passkey you no longer have.</p>
      )}
      <div className="flex flex-col gap-1.5" role="radiogroup" aria-label="Passkey to remove">
        {candidates.map((owner) => {
          const chosen = picked !== null && owner.ownerBytes.toLowerCase() === picked.toLowerCase();
          const addedByRecovery = !!recoveredKey && owner.ownerBytes.toLowerCase() === recoveredKey.toLowerCase();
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
              <span className="flex min-w-0 flex-col">
                <span className="flex items-center gap-2">
                  <span className="text-foreground font-medium">Passkey</span>
                  <span className="text-muted-foreground font-mono">{passkeyFingerprint(owner.ownerBytes)}</span>
                </span>
                {addedByRecovery && (
                  <span className="text-muted-foreground text-body-xs">The passkey added by the recovery</span>
                )}
              </span>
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
          onClick={() => picked !== null && void remove(picked)}
          disabled={removing || picked === null}
          className="rounded-box text-button h-11 flex-[56] font-semibold focus-visible:ring-1"
        >
          {removing && <Spinner className="size-4" />}
          {removing ? 'Removing…' : 'Remove passkey'}
        </Button>
      </div>
    </div>
  );
}
