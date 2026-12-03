'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { JAW, Mode } from '@jaw.id/core';
import { ReactUIHandler } from '@jaw.id/ui';
import { Button } from '../../../../components/ui/button';
import { playgroundRecoveryApproveUrl } from '../../../../lib/recovery-approve';

const DEFAULT_CHAIN_ID_NUM = process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID
  ? Number(process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID)
  : 84532;

/** What a failed request says, whether the provider threw an Error or a plain RPC error object. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message: unknown }).message);
  }
  return JSON.stringify(error);
}

/**
 * The page a guardian opens from the link of a recovery started in App-Specific mode:
 * `<recoveryApproveUrl>/<requestId>`. The guardian's passkey belongs to the playground's domain, so
 * the approval runs here: wallet_approveRecovery through an App-Specific provider, which signs the
 * guardian in and shows the SDK's approve screen.
 */
export default function GuardianApprovePage() {
  const { requestId } = useParams<{ requestId: string }>();
  const [sdk] = useState(() =>
    JAW.create({
      appName: 'JAW Playground',
      appLogoUrl: 'https://avatars.githubusercontent.com/u/159771991?s=200&v=4',
      defaultChainId: DEFAULT_CHAIN_ID_NUM,
      preference: {
        showTestnets: true,
        mode: Mode.AppSpecific,
        uiHandler: new ReactUIHandler(),
        recoveryApproveUrl: playgroundRecoveryApproveUrl(),
      },
      apiKey: process.env.NEXT_PUBLIC_API_KEY || '',
    })
  );
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  const approve = async () => {
    setRunning(true);
    setOutcome(null);
    try {
      const approval = await sdk.provider.request({ method: 'wallet_approveRecovery', params: [{ requestId }] });
      setOutcome({ ok: true, text: JSON.stringify(approval, null, 2) });
    } catch (error) {
      setOutcome({ ok: false, text: messageOf(error) });
    } finally {
      setRunning(false);
    }
  };

  return (
    <main className="bg-shell-canvas text-shell-ink flex min-h-dvh flex-col items-center justify-center gap-5 p-8">
      <h1 className="text-xl font-semibold">Approve a recovery</h1>
      <p className="text-shell-ink-3 max-w-md text-center text-sm">
        A recovery started in the playground’s App-Specific mode sends its guardians here. Sign in with the guardian’s
        passkey to review the request and approve it.
      </p>
      <code className="bg-shell-code text-shell-code-ink max-w-full break-all rounded-md px-3 py-2 text-xs">
        {requestId}
      </code>
      <Button onClick={() => void approve()} disabled={running}>
        {running ? 'Waiting for the wallet…' : 'Review and approve'}
      </Button>
      {outcome && (
        <pre
          className={`max-w-full whitespace-pre-wrap break-all text-xs ${outcome.ok ? 'text-shell-ok-ink' : 'text-shell-err'}`}
        >
          {outcome.ok ? `OK\n${outcome.text}` : `Error: ${outcome.text}`}
        </pre>
      )}
    </main>
  );
}
