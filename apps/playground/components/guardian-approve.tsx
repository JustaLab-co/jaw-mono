'use client';

import { useState } from 'react';
import { Button } from './ui/button';
import {
  approvalSummary,
  approveRecoveryRequest,
  parseRecoveryRequestId,
  type GuardianApproveOutcome,
  type GuardianApproveProvider,
} from '../lib/recovery-approve';
import {
  approveWithWallet,
  injectedWallet,
  reviewWalletApproval,
  shortHex,
  type BrowserWallet,
  type RecoveryBackend,
  type WalletApprovalReview,
} from '../lib/wallet-approve';

/** What the page waits on: the passkey way, the wallet sharing its account, or the wallet signing. */
type Busy = 'passkey' | 'connecting' | 'signing';

/**
 * What a guardian sees on the playground's approve page: the request the link names and two ways
 * to approve it. A guardian that is a passkey asks the wallet (the SDK's approve screen, which
 * signs in with the passkey). A guardian that is a wallet address connects the browser wallet,
 * sees the request and the address that will sign, then approves: what it signs is the request
 * it was shown. A link whose last segment is not a request id gets no button, only a message
 * saying so.
 */
export function GuardianApprove({
  segment,
  provider,
  apiKey,
  findWallet = () => injectedWallet(),
  backend,
}: {
  segment: unknown;
  provider: GuardianApproveProvider;
  /** The key the wallet way reads the request and posts the approval with */
  apiKey?: string;
  /** The browser wallet to approve with: the one the page's window injects */
  findWallet?: () => BrowserWallet | undefined;
  /** The recovery service the wallet way reaches: core's */
  backend?: RecoveryBackend;
}) {
  const requestId = parseRecoveryRequestId(segment);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [outcome, setOutcome] = useState<GuardianApproveOutcome | null>(null);
  const [review, setReview] = useState<WalletApprovalReview | null>(null);

  const approveWithPasskey = async (id: `0x${string}`) => {
    setBusy('passkey');
    setOutcome(null);
    setReview(null);
    setOutcome(await approveRecoveryRequest(provider, id));
    setBusy(null);
  };

  const connectWallet = async (id: `0x${string}`) => {
    setBusy('connecting');
    setOutcome(null);
    setReview(null);
    const result = await reviewWalletApproval(findWallet(), id, apiKey, backend);
    if (result.ok) setReview(result.review);
    else setOutcome(result);
    setBusy(null);
  };

  // `shown` is the request on screen when Approve is pressed: it is what gets signed.
  const approveShown = async (shown: WalletApprovalReview) => {
    setBusy('signing');
    setOutcome(null);
    const result = await approveWithWallet(shown, apiKey, backend);
    setOutcome(result);
    if (result.ok) setReview(null);
    setBusy(null);
  };

  const summary = outcome?.ok ? approvalSummary(outcome.approval) : null;

  return (
    <main className="bg-shell-canvas text-shell-ink flex min-h-dvh flex-col items-center justify-center gap-5 p-8">
      <h1 className="text-xl font-semibold">Approve a recovery</h1>
      <p className="text-shell-ink-3 max-w-md text-center text-sm">
        A recovery started in the playground’s App-Specific mode sends its guardians here. A guardian that is a passkey
        signs in with it to review the request and approve it. A guardian that is a wallet address approves with the
        browser wallet that holds it.
      </p>
      {requestId ? (
        <>
          <code className="bg-shell-code text-shell-code-ink max-w-full break-all rounded-md px-3 py-2 text-xs">
            {requestId}
          </code>
          <div className="flex flex-wrap justify-center gap-3">
            <Button onClick={() => void approveWithPasskey(requestId)} disabled={!!busy}>
              {busy === 'passkey' ? 'Waiting for the passkey…' : 'Approve with a passkey'}
            </Button>
            <Button variant="outline" onClick={() => void connectWallet(requestId)} disabled={!!busy}>
              {busy === 'connecting' ? 'Waiting for your wallet…' : 'Approve with a browser wallet'}
            </Button>
          </div>
          {review && (
            <section
              aria-label="The request"
              className="border-shell-line bg-shell-panel flex w-full max-w-md flex-col gap-3 rounded-md border p-4 text-sm"
            >
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
                <dt className="text-shell-ink-3">Account</dt>
                <dd className="break-all font-mono text-xs">{review.account}</dd>
                <dt className="text-shell-ink-3">Request code</dt>
                <dd className="font-mono text-xs">{review.code}</dd>
                <dt className="text-shell-ink-3">New passkey</dt>
                <dd className="break-all font-mono text-xs">{shortHex(review.ceremony.subject)}</dd>
                <dt className="text-shell-ink-3">Signs as</dt>
                <dd className="break-all font-mono text-xs">{review.signer}</dd>
              </dl>
              <p className="text-shell-ink-3 text-xs">
                Approve only if the account’s owner reads you the same request code.
              </p>
              <Button onClick={() => void approveShown(review)} disabled={!!busy}>
                {busy === 'signing' ? 'Waiting for your wallet…' : 'Approve with this wallet'}
              </Button>
            </section>
          )}
        </>
      ) : (
        <p role="alert" className="text-shell-err max-w-md text-center text-sm">
          This link does not name a recovery request: its last part must be the request id, 0x and 64 hex characters.
          Ask for the link again.
        </p>
      )}
      {summary && <p className="text-shell-ok-ink text-sm">{summary}</p>}
      {outcome && (
        <pre
          className={`max-w-full whitespace-pre-wrap break-all text-xs ${outcome.ok ? 'text-shell-ok-ink' : 'text-shell-err'}`}
        >
          {outcome.ok ? `OK\n${JSON.stringify(outcome.approval, null, 2)}` : `Error: ${outcome.message}`}
        </pre>
      )}
    </main>
  );
}
