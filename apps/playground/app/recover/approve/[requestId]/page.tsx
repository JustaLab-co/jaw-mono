'use client';

import { useState } from 'react';
import { useParams } from 'next/navigation';
import { JAW, Mode } from '@jaw.id/core';
import { ReactUIHandler } from '@jaw.id/ui';
import { GuardianApprove } from '../../../../components/guardian-approve';
import { playgroundRecoveryApproveUrl } from '../../../../lib/recovery-approve';

const DEFAULT_CHAIN_ID_NUM = process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID
  ? Number(process.env.NEXT_PUBLIC_DEFAULT_CHAIN_ID)
  : 84532;

/**
 * The page a guardian opens from the link of a recovery started in App-Specific mode:
 * `<recoveryApproveUrl>/<requestId>`. The guardian's passkey belongs to the playground's domain, so
 * the approval runs here: wallet_approveRecovery through an App-Specific provider, which signs the
 * guardian in and shows the SDK's approve screen. A guardian that is a wallet address approves
 * with the browser wallet holding it instead, through core's `approveRecovery` under the
 * playground's API key.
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

  return (
    <GuardianApprove
      segment={requestId}
      provider={sdk.provider}
      apiKey={process.env.NEXT_PUBLIC_API_KEY || undefined}
    />
  );
}
