'use client';

import { TriangleAlert } from 'lucide-react';
import { ShellDialog } from '../ShellDialog';
import { DialogAppHeader } from '../DialogAppHeader';
import { AccountHeaderRow } from '../AccountHeaderRow';
import { SuccessScreen } from '../SuccessScreen';
import { ProcessingScreen } from '../ProcessingScreen';
import { Button } from '../ui/button';
import { useReverseIdentity } from '../../hooks/useReverseIdentity';
import { AppAvatar } from '../AppAvatar';
import { formatAddress } from '../../utils/formatAddress';

export interface PrivacyAccountDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The requesting origin: the private account shown to it is this site's own. */
  origin: string;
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
 * Consent for wallet_getPrivacyAccount: the app gets read access to the user's
 * private account on this site (its viewing and nullifying keys: balance,
 * history, and when funds are spent). It cannot move funds; the screen says so,
 * and that private payments are approved in keys.jaw.id one by one.
 */
export const PrivacyAccountDialog = ({
  open,
  onOpenChange,
  origin,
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
}: PrivacyAccountDialogProps) => {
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
        <SuccessScreen seedAddress={address} avatarUrl={avatarUrl} />
      ) : isProcessing ? (
        <ProcessingScreen
          seedAddress={address}
          avatarUrl={avatarUrl}
          appAvatar={appAvatar}
          title="Opening private account..."
          subtitle="Confirm with your passkey"
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col p-6 pt-7">
          <DialogAppHeader appName={appName} appLogoUrl={appLogoUrl} origin={origin} />

          <AccountHeaderRow label="Passkey of" seedAddress={address} displayName={displayName} avatarUrl={avatarUrl} />

          <div className="border-border rounded-box mt-4 flex flex-col gap-2 border p-3">
            <span className="text-muted-foreground text-label font-mono uppercase">View private account</span>
            <p className="text-foreground text-body-xs leading-relaxed">
              This app asks to see your private account on this site: its balance, its history, and when you spend from
              it.
            </p>
            <p className="text-muted-foreground text-body-xs leading-relaxed">
              It can&apos;t move your funds. Every private payment is approved here, with your passkey. Allow it only
              for an app you trust to see your activity.
            </p>
            <div className="text-muted-foreground text-body-xs flex justify-between gap-3 font-mono">
              <span>Access</span>
              <span className="text-foreground text-right">View only</span>
            </div>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="bg-destructive/10 border-destructive/20 rounded-box mt-3 flex items-start gap-2 border px-3 py-2"
            >
              <TriangleAlert className="text-destructive mt-px size-3.5 flex-none" strokeWidth={2} aria-hidden />
              <span className="text-destructive min-w-0 break-words text-xs">{errorMessage}</span>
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
