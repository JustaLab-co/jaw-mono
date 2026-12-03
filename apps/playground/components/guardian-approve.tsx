'use client';

import { useState } from 'react';
import { Button } from './ui/button';
import {
  approveRecoveryRequest,
  parseRecoveryRequestId,
  type GuardianApproveOutcome,
  type GuardianApproveProvider,
} from '../lib/recovery-approve';

/**
 * What a guardian sees on the playground's approve page: the request the link names, a button
 * that asks the wallet to approve it, and the wallet's answer. A link whose last segment is not a
 * request id gets no button, only a message saying so.
 */
export function GuardianApprove({ segment, provider }: { segment: unknown; provider: GuardianApproveProvider }) {
  const requestId = parseRecoveryRequestId(segment);
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<GuardianApproveOutcome | null>(null);

  const approve = async (id: `0x${string}`) => {
    setRunning(true);
    setOutcome(null);
    setOutcome(await approveRecoveryRequest(provider, id));
    setRunning(false);
  };

  return (
    <main className="bg-shell-canvas text-shell-ink flex min-h-dvh flex-col items-center justify-center gap-5 p-8">
      <h1 className="text-xl font-semibold">Approve a recovery</h1>
      <p className="text-shell-ink-3 max-w-md text-center text-sm">
        A recovery started in the playground’s App-Specific mode sends its guardians here. Sign in with the guardian’s
        passkey to review the request and approve it.
      </p>
      {requestId ? (
        <>
          <code className="bg-shell-code text-shell-code-ink max-w-full break-all rounded-md px-3 py-2 text-xs">
            {requestId}
          </code>
          <Button onClick={() => void approve(requestId)} disabled={running}>
            {running ? 'Waiting for the wallet…' : 'Review and approve'}
          </Button>
        </>
      ) : (
        <p role="alert" className="text-shell-err max-w-md text-center text-sm">
          This link does not name a recovery request: its last part must be the request id, 0x and 64 hex characters.
          Ask for the link again.
        </p>
      )}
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
