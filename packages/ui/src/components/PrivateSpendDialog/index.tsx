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

/**
 * - `loading`: reading the token and the recipient, before anything is shown.
 * - `review`: the request as the app sent it; the fee isn't known yet.
 * - `preparing`: after the passkey, finding the notes and asking the relayer.
 * - `confirm`: the fee is shown; nothing is proven or sent before this is confirmed.
 * - `sending`: proving and relaying.
 */
export type PrivateSpendStage = 'loading' | 'review' | 'preparing' | 'confirm' | 'sending';

export interface PrivateSpendDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  kind: 'transfer' | 'withdraw';
  /** The requesting origin: the private account spent from is this site's own. */
  origin: string;
  appName?: string;
  appLogoUrl?: string;
  accountAddress?: string;
  /** Mainnet RPC for the account's name and avatar. */
  mainnetRpcUrl: string;
  networkName: string;
  /** The exact amount, already formatted in the token's units, and its symbol. */
  amount?: string;
  symbol?: string;
  /** The recipient's address, shown in full. */
  recipient?: string;
  /** A line about the recipient, e.g. that it isn't registered yet. */
  recipientNote?: string;
  /** The most the relayer may take, formatted. Known from the `confirm` stage on. */
  maxFee?: string;
  /** Amount plus the most the relayer may take, formatted. */
  maxTotal?: string;
  stage: PrivateSpendStage;
  /** The line under the title while preparing or sending. */
  progress?: string;
  onContinue: () => void;
  onConfirm: () => void;
  onCancel: () => void;
  isSuccess?: boolean;
  errorMessage?: string;
  canContinue: boolean;
}

/**
 * Approval for wallet_privateTransfer and wallet_privateWithdraw. The user sees
 * what the app asked for, unlocks the private account with the passkey, then sees
 * the relayer's fee and confirms. Only then is anything proven or sent.
 */
export const PrivateSpendDialog = ({
  open,
  onOpenChange,
  kind,
  origin,
  appName,
  appLogoUrl,
  accountAddress,
  mainnetRpcUrl,
  networkName,
  amount,
  symbol,
  recipient,
  recipientNote,
  maxFee,
  maxTotal,
  stage,
  progress,
  onContinue,
  onConfirm,
  onCancel,
  isSuccess,
  errorMessage,
  canContinue,
}: PrivateSpendDialogProps) => {
  const address = accountAddress ?? '';
  const { name: resolvedName, avatar: avatarUrl } = useReverseIdentity(accountAddress, 1, mainnetRpcUrl);
  const displayName = resolvedName || formatAddress(address);
  const appAvatar = <AppAvatar appName={appName} appLogoUrl={appLogoUrl} />;
  const busy = stage === 'preparing' || stage === 'sending';
  const transfer = kind === 'transfer';
  const title = transfer ? 'Send privately' : 'Withdraw';

  return (
    <ShellDialog
      open={open}
      onOpenChange={onOpenChange}
      dismissable={!busy}
      onClose={isSuccess ? undefined : onCancel}
      contentClassName="min-h-[447px]"
    >
      {isSuccess ? (
        <SuccessScreen seedAddress={address} avatarUrl={avatarUrl} />
      ) : busy ? (
        <ProcessingScreen
          seedAddress={address}
          avatarUrl={avatarUrl}
          appAvatar={appAvatar}
          title={stage === 'preparing' ? 'Opening private account...' : transfer ? 'Sending...' : 'Withdrawing...'}
          subtitle={progress}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col p-6 pt-7">
          <DialogAppHeader appName={appName} appLogoUrl={appLogoUrl} origin={origin} />

          <AccountHeaderRow
            label="Private account of"
            seedAddress={address}
            displayName={displayName}
            avatarUrl={avatarUrl}
          />

          <div className="border-border rounded-box mt-4 flex flex-col gap-2 border p-3">
            <span className="text-muted-foreground text-label font-mono uppercase">{title}</span>
            {stage === 'loading' ? (
              <p className="text-muted-foreground text-body-xs">Reading the request...</p>
            ) : (
              <>
                <Row label="Amount" value={amount && symbol ? `${amount} ${symbol}` : '-'} />
                <Row label="To" value={recipient ?? '-'} mono />
                {recipientNote && <p className="text-muted-foreground text-body-xs">{recipientNote}</p>}
                <Row label="Network" value={networkName} />
                <Row
                  label="Relayer fee"
                  value={maxFee && symbol ? `Up to ${maxFee} ${symbol}` : 'Shown after your passkey'}
                />
                {maxTotal && symbol && <Row label="Total" value={`Up to ${maxTotal} ${symbol}`} />}
                <p className="text-muted-foreground text-body-xs mt-1 leading-relaxed">
                  {transfer
                    ? "Paid from your private balance through 0xbow's relayer. The amount and the recipient stay private."
                    : "Paid from your private balance through 0xbow's relayer. The amount and the address are public; your private account isn't."}
                </p>
              </>
            )}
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
              className="rounded-box text-button h-11 flex-1 font-semibold focus-visible:ring-1"
            >
              Cancel
            </Button>
            <Button
              onClick={stage === 'confirm' ? onConfirm : onContinue}
              disabled={!canContinue}
              className="rounded-box text-button h-11 flex-1 font-semibold focus-visible:ring-1"
            >
              {stage === 'confirm' ? (transfer ? 'Send' : 'Withdraw') : 'Continue'}
            </Button>
          </div>
        </div>
      )}
    </ShellDialog>
  );
};

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="text-muted-foreground text-body-xs flex justify-between gap-3 font-mono">
      <span className="shrink-0">{label}</span>
      <span className={`text-foreground break-all text-right ${mono ? 'font-mono' : ''}`}>{value}</span>
    </div>
  );
}
