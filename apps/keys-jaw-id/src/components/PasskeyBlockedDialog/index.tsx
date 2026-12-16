'use client';

import { ShellDialog } from '@jaw.id/ui';

export interface PasskeyBlockedDialogProps {
  /** Continue the request in a popup. This click is the user activation the popup needs to open. */
  onContinue: () => void;
  /** Give up on the request. */
  onCancel: () => void;
}

const action =
  'rounded-box text-button inline-flex h-11 w-full cursor-pointer items-center justify-center font-semibold shadow-sm transition-colors';

/**
 * The passkey prompt was refused in the embedded iframe, and the request did
 * not move to a popup on its own (see EmbeddedShell). Offers the popup.
 */
export function PasskeyBlockedDialog({ onContinue, onCancel }: PasskeyBlockedDialogProps) {
  return (
    <ShellDialog open onOpenChange={(open) => !open && onCancel()} onClose={onCancel}>
      <div data-jaw-passkey-blocked className="flex flex-col p-6">
        <h2 className="text-foreground text-title-xl leading-none">Continue in a new window.</h2>
        <p className="text-muted-foreground text-body mt-2">
          Your passkey cannot be used in this window. A password manager extension is the usual cause.
        </p>
        <button
          type="button"
          onClick={onContinue}
          className={`${action} bg-primary text-primary-foreground hover:bg-primary/90 mt-6`}
        >
          Continue in new window
        </button>
        <button
          type="button"
          onClick={onCancel}
          className={`${action} bg-secondary text-secondary-foreground hover:bg-secondary/80 mt-3`}
        >
          Cancel
        </button>
      </div>
    </ShellDialog>
  );
}
