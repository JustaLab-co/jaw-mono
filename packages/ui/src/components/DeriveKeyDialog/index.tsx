'use client';

import { ShellDialog } from '../ShellDialog';
import { DialogAppHeader } from '../DialogAppHeader';
import { AccountHeaderRow } from '../AccountHeaderRow';
import { SuccessScreen } from '../SuccessScreen';
import { ProcessingScreen } from '../ProcessingScreen';
import { Button } from '../ui/button';
import { useReverseIdentity } from '../../hooks/useReverseIdentity';
import { AppAvatar } from '../AppAvatar';
import { formatAddress } from '../../utils/formatAddress';

export interface DeriveKeyDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The requesting origin, which the key is bound to. */
  origin: string;
  /** What the app says the key is for, e.g. `privacy-pools/v1`. */
  purpose: string;
  appName?: string;
  appLogoUrl?: string;
  accountAddress?: string;
  chainId?: number;
  /** Mainnet RPC for the account's name and avatar. */
  mainnetRpcUrl: string;
  onApprove: () => void;
  onCancel: () => void;
  isProcessing: boolean;
  isSuccess?: boolean;
  /** An error to show above the actions, or empty. */
  errorMessage?: string;
  canApprove: boolean;
}

/**
 * Consent for wallet_derivePrivacyKeys: the app gets a key made from the user's
 * passkey, bound to its own origin. Nothing moves when the user allows it, but the
 * app keeps the key and can spend what it guards (a private account) without asking
 * again, and the grant cannot be taken back, so the screen says so.
 */
export const DeriveKeyDialog = ({
  open,
  onOpenChange,
  origin,
  purpose,
  appName,
  appLogoUrl,
  accountAddress,
  chainId,
  mainnetRpcUrl,
  onApprove,
  onCancel,
  isProcessing,
  isSuccess,
  errorMessage,
  canApprove,
}: DeriveKeyDialogProps) => {
  const address = accountAddress ?? '';
  const { name: resolvedName, avatar: avatarUrl } = useReverseIdentity(accountAddress, chainId ?? 1, mainnetRpcUrl);
  const displayName = resolvedName || formatAddress(address);
  const appAvatar = <AppAvatar appName={appName} appLogoUrl={appLogoUrl} />;

  return (
    <ShellDialog
      open={open}
      onOpenChange={onOpenChange}
      dismissable={!isProcessing}
      onClose={isSuccess ? undefined : onCancel}
      contentClassName="min-h-[447px]"
    >
      {isSuccess ? (
        // Nothing was signed: say what happened.
        <SuccessScreen seedAddress={address} avatarUrl={avatarUrl} label="Key sent" />
      ) : isProcessing ? (
        <ProcessingScreen
          seedAddress={address}
          avatarUrl={avatarUrl}
          appAvatar={appAvatar}
          title="Creating key..."
          subtitle="Confirm with your passkey"
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col p-6 pt-7">
          <DialogAppHeader appName={appName} appLogoUrl={appLogoUrl} origin={origin} />

          <AccountHeaderRow label="Passkey of" seedAddress={address} displayName={displayName} avatarUrl={avatarUrl} />

          <div className="border-border rounded-box mt-4 flex flex-col gap-2 border p-3">
            <span className="text-muted-foreground text-label font-mono uppercase">Key request</span>
            <p className="text-foreground text-body-xs leading-relaxed">
              This site asks for a private key made from your passkey. Only this site can get this key, and it gets the
              same one on every device your passkey syncs to.
            </p>
            <p className="text-foreground text-body-xs leading-relaxed">
              The site can use it to hold and spend funds for you, such as a private account, without asking you again.
              It keeps the key: you cannot take it back later. Allow it only for a site you trust.
            </p>
            <div className="text-muted-foreground text-body-xs flex justify-between gap-3 font-mono">
              <span>Purpose</span>
              <span className="text-foreground break-all text-right">{purpose}</span>
            </div>
          </div>

          {errorMessage && (
            <div className="bg-destructive/10 border-destructive/20 rounded-box mt-3 border px-3 py-2">
              <span className="text-destructive break-words text-xs">{errorMessage}</span>
            </div>
          )}

          <div className="mt-auto flex gap-2 pt-4">
            <Button
              variant="secondary"
              onClick={onCancel}
              disabled={isProcessing}
              className="rounded-box text-button h-11 flex-1 font-semibold focus-visible:ring-1"
            >
              Cancel
            </Button>
            <Button
              onClick={onApprove}
              disabled={!canApprove}
              className="rounded-box text-button h-11 flex-1 font-semibold focus-visible:ring-1"
            >
              Allow
            </Button>
          </div>
        </div>
      )}
    </ShellDialog>
  );
};
